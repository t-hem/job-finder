import type { DatabaseSync } from "node:sqlite";

/**
 * Problems written to the service's journal, where Log Monitor reads them. Everything job-finder
 * does is recorded in its own database; this is only the part someone should hear about: sends
 * that failed, Switchboard refusing or unreachable, agents that had to be replaced, background
 * jobs that threw. Each is one line with a `<3>` (error) or `<4>` (warning) prefix, so journald
 * files it at that priority, then a short sentence and the details as JSON.
 *
 * The same problem repeating (a background job failing every tick) is written once per
 * REPEAT_MS, and the next line says how many were held back, so a loop is visible without
 * flooding the journal.
 */
export type Level = "error" | "warning";
const PREFIX: Record<Level, string> = { error: "<3>ERROR", warning: "<4>WARNING" };
export const REPEAT_MS = 10 * 60_000;

type Sink = (line: string) => void;
let sink: Sink = line => process.stderr.write(line + "\n");
const recent = new Map<string, { at: number; held: number }>();

/** Tests only: capture lines instead of writing them, and forget what was held back. */
export function captureJournal(next: Sink | null): void {
  sink = next ?? (line => process.stderr.write(line + "\n"));
  recent.clear();
}

/** Bridge tokens and anything that looks like a key never reach the journal. */
export function redact(text: string): string {
  return text.replace(/jrt_[A-Za-z0-9_-]+/g, "jrt_[redacted]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/g, "[redacted]")
    .replace(/(\\?"(?:token|password|apiKey|key|secret|authorization|spawnerToken|openRouterKey)\\?"\s*:\s*)\\?"(?:[^"\\]|\\[^"])*\\?"/gi, '$1"[redacted]"');
}

/**
 * Writes one problem. `key` groups repeats (defaults to area + message); `detail` is added as
 * JSON after the sentence.
 */
export function logProblem(level: Level, area: string, message: string, detail: Record<string, unknown> = {}, key = `${area}:${message}`, now = Date.now()): void {
  const seen = recent.get(key);
  if (seen && now - seen.at < REPEAT_MS) { seen.held++; return; }
  recent.set(key, { at: now, held: 0 });
  if (recent.size > 500) for (const [k, v] of recent) if (now - v.at >= REPEAT_MS) recent.delete(k);
  const held = seen?.held ? { repeatedSinceLastLine: seen.held } : {};
  let json: string;
  try { json = JSON.stringify({ level, area, ...detail, ...held }); } catch { json = JSON.stringify({ level, area }); }
  const text = `${PREFIX[level]} job-finder [${area}] ${message.replace(/\s+/g, " ").trim()} ${json}`;
  sink(redact(text).slice(0, 8000));
}

/** A thrown value as one readable string, with the stack's first frames for errors. */
export function describe(error: unknown): string {
  if (error instanceof Error) {
    const frames = (error.stack ?? "").split("\n").slice(1, 4).map(f => f.trim()).join(" | ");
    return frames ? `${error.message} (${frames})` : error.message;
  }
  return String(error);
}

/** For catch blocks around background work: `catch (e) { logFailure("worker", "Tick failed", e) }`. */
export function logFailure(area: string, message: string, error: unknown, detail: Record<string, unknown> = {}): void {
  const text = describe(error);
  logProblem("error", area, `${message}: ${text.split(" (")[0]}`, { error: text, ...detail }, `${area}:${message}:${text.split(" (")[0]}`);
}

/**
 * Event kinds that are problems, and how loud. Recorded through `event()`, so every place that
 * records one of these also writes it to the journal. Kinds already logged elsewhere (a case
 * entering its error state logs itself in cases.ts) are left out to avoid two lines.
 */
export const PROBLEM_EVENTS: Record<string, { level: Level; say: string }> = {
  "application.send_failed": { level: "error", say: "A send failed before anything reached the employer" },
  "application.send_refused": { level: "warning", say: "A send was refused by job-finder's own checks" },
  "application.prepare_failed": { level: "error", say: "Preparing an application failed" },
  "application.start_failed": { level: "error", say: "Starting an application failed" },
  "application.continue_failed": { level: "error", say: "Continuing an application after new answers failed" },
  "application.blocked": { level: "warning", say: "An application is blocked and waiting on you" },
  "stage.session_failed": { level: "error", say: "An agent session could not be started or was refused" },
  "discovery.failed": { level: "warning", say: "Reading a job source failed" },
  "application.outcome_not_recorded": { level: "error", say: "A send finished after its attempt was already closed; its outcome was not recorded" },
};

/** Failure codes that only mean "you decide this one" (e.g. no adapter handles the site): a warning, not an error. */
const NEEDS_YOU_CODES = new Set(["adapter_unknown"]);

/**
 * Journal lines for events recorded inside a transaction wait for it: written when it commits,
 * dropped when it rolls back, so the journal (and Log Monitor) never reports an event the
 * database does not hold. Only transaction() in database.ts commits them; events are recorded
 * through it, never inside a hand-written BEGIN.
 */
const pendingLines = new WeakMap<DatabaseSync, (() => void)[]>();
export function afterCommit(db: DatabaseSync, write: () => void): void {
  if (!db.isTransaction) { write(); return; }
  const queue = pendingLines.get(db) ?? [];
  queue.push(write);
  pendingLines.set(db, queue);
}
export function committed(db: DatabaseSync): void {
  const queue = pendingLines.get(db);
  pendingLines.delete(db);
  for (const write of queue ?? []) { try { write(); } catch { /* logging never breaks the work */ } }
}
export function rolledBack(db: DatabaseSync): void { pendingLines.delete(db); }

/** Called by `event()`: writes the journal line for a problem event, naming the job when there is one. */
export function journalEvent(db: DatabaseSync, kind: string, subjectType: string, subjectId: string, payload: unknown): void {
  const problem = PROBLEM_EVENTS[kind];
  if (!problem) return;
  let job = "";
  if (subjectType === "application") {
    try {
      const row = db.prepare("SELECT j.company,j.title FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?").get(subjectId) as { company?: string; title?: string } | undefined;
      if (row) job = ` — ${row.company ?? ""}, ${row.title ?? ""}`;
    } catch { /* the line is still worth writing without the job */ }
  } else if (subjectType === "source") {
    try {
      const row = db.prepare("SELECT adapter_id||':'||source_key AS name FROM sources WHERE id=?").get(subjectId) as { name?: string } | undefined;
      if (row?.name) job = ` — ${row.name}`;
    } catch { /* as above */ }
  }
  const p = (payload && typeof payload === "object" ? payload : { payload }) as Record<string, unknown>;
  const why = p["detail"] ?? p["error"] ?? p["message"] ?? p["code"];
  const level: Level = problem.level === "error" && NEEDS_YOU_CODES.has(String(p["code"] ?? "")) ? "warning" : problem.level;
  afterCommit(db, () => logProblem(level, kind, `${problem.say}${job}${why ? `: ${String(why).slice(0, 400)}` : ""}`,
    { event: kind, subjectType, subjectId, ...p },
    // A warning repeats per reason, across applications: a backlog of 100 stale captures is one
    // line every 10 minutes with a count, not 100 lines. Errors stay one line per application.
    level === "warning" ? `${kind}:${String(why ?? "")}` : `${kind}:${subjectId}:${String(why ?? "")}`));
}
