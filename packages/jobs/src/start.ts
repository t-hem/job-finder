import { AppError } from "./errors.js";
import { event } from "./events.js";
import { MAX_CAPTURE_AGE_MS } from "./evidence.js";
import { adviseTarget, resolveTarget } from "./targets.js";
import type { Services } from "./services.js";
import { decideKind } from "./jev.js";
import { cancelCase, POSTING_CLOSED } from "./cases.js";

/**
 * Starting an application: what turns a job in the queue into work. The posting is captured
 * (text and screenshot, in the browser) unless a recent capture exists, then tailoring starts
 * with the kind of résumé asked for, else the recommended one. When the recommendation is a
 * close call, nothing is tailored: the application waits for you to choose ("choose_kind").
 *
 * Tailoring only creates the stage; sending it to Switchboard is the dispatcher's, one request
 * a second for everything, so a Start button and the background job queue up the same way.
 */
export type StartDeps = Pick<Services, "db" | "store" | "capture" | "postings" | "library" | "engine" | "config" | "screening" | "reviews"> & { jevFetch?: typeof fetch };
export type StartOutcome =
  | { state: "tailoring"; stageRunId: string; created: boolean; target: string; captured: boolean }
  | { state: "needs_kind"; detail: string; captured: boolean }
  /** The posting is gone: the case was cancelled. */
  | { state: "cancelled"; detail: string; captured: boolean };

const GONE = /\b(no longer (open|available|active|accepting applications)|(was|is|were) not found|job not found|(has|have) been (filled|closed|removed))\b/i;
/** Why a captured page says the posting itself is gone (closed, filled, not found), or null. */
export function postingGone(text: string, finalUrl: string): string | null {
  if (/[?&]error=true\b/.test(finalUrl)) return "The job board sent the posting to its error page: it is probably closed";
  if (GONE.test(text.slice(0, 3000))) return "The page says the job is no longer open or was not found";
  return null;
}
const words = (text: string) => text.toLowerCase().match(/[a-z0-9+#]{3,}/g) ?? [];
/**
 * Why a captured page is not this job's posting, or null if it is: the page says the job is
 * gone, the job board sent it to an error page, or the page does not show the job's title (most
 * of its words), as a careers search page or a site's home page does not.
 */
export function notThePosting(title: string, text: string, finalUrl: string): string | null {
  const gone = postingGone(text, finalUrl);
  if (gone) return gone;
  const wanted = words(title), shown = new Set(words(text));
  if (wanted.length && wanted.filter(word => shown.has(word)).length / wanted.length < 0.7)
    return "The page does not show this job's title: it may be a careers search page, or the posting was taken down";
  return null;
}

/** The Greenhouse embed page (posting and form) for a job discovered on a Greenhouse board, else null. */
export function greenhouseEmbed(db: Pick<StartDeps["db"], "prepare">, jobId: string): string | null {
  const row = db.prepare(`SELECT a.external_id, json_extract(s.config_json,'$.boardId') AS board FROM job_aliases a JOIN sources s ON s.id=a.source_id
    WHERE a.job_id=? AND s.adapter_id='greenhouse' LIMIT 1`).get(jobId) as { external_id: string | null; board: string | null } | undefined;
  return row?.external_id && row.board ? `https://job-boards.greenhouse.io/embed/job_app?for=${encodeURIComponent(row.board)}&token=${encodeURIComponent(row.external_id)}` : null;
}

/** Applications that can be started: in the queue or held, never sent or closed. */
const STARTABLE = ["discovered", "captured", "screened", "held"];

/**
 * A recent, complete capture of this job's posting: the stored one if it is the posting and not
 * too old, else taken now (falling back to the Greenhouse board's own page). A page that says the
 * posting is gone cancels the case.
 */
export async function ensureCapture(deps: StartDeps, applicationId: string, now: () => number = Date.now, force = false): Promise<{ snapshot: Record<string, unknown>; captured: boolean } | { cancelled: string }> {
  const { db } = deps;
  const application = db.prepare(`SELECT a.job_id,j.title,j.canonical_url FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?`).get(applicationId) as Record<string, unknown> | undefined;
  if (!application) throw new AppError("application_missing", "Application not found", 404);
  const jobId = String(application["job_id"]);
  const latest = () => db.prepare(`SELECT id,description_text,captured_at FROM job_snapshots WHERE job_id=? AND completeness='complete' ORDER BY captured_at DESC, rowid DESC LIMIT 1`)
    .get(jobId) as Record<string, unknown> | undefined;
  let snapshot = latest(), captured = false;
  const title = String(application["title"]);
  // A capture of some other page (a careers search, "job not found") is no capture: take it again.
  if (!snapshot || now() - Date.parse(String(snapshot["captured_at"])) > MAX_CAPTURE_AGE_MS || notThePosting(title, String(snapshot["description_text"]), "") || force) {
    if (!deps.capture) throw new AppError("browser_unavailable", "No browser is configured to capture the posting", 409);
    const take = async (url: string) => {
      const outcome = await deps.capture!.capture(url, { allowPrivate: deps.config.allowPrivateImport === true });
      const wrongPage = notThePosting(title, outcome.descriptionText, outcome.finalUrl);
      return wrongPage ? { ...outcome, completeness: "partial" as const, warning: wrongPage } : outcome;
    };
    let outcome = await take(String(application["canonical_url"]));
    const gone = postingGone(outcome.descriptionText, outcome.finalUrl);
    // A company's own careers page can lose a posting its Greenhouse board still has: the board's
    // embed page shows the posting itself.
    const embed = outcome.completeness === "complete" ? null : greenhouseEmbed(db, jobId);
    if (embed) {
      const fromBoard = await take(embed).catch(() => null);
      if (fromBoard?.completeness === "complete") outcome = fromBoard;
    }
    deps.postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: outcome.fetchedUrl, finalUrl: outcome.finalUrl,
      descriptionText: outcome.descriptionText, screenshot: outcome.screenshot, captureVersion: `browser:${outcome.captureJson.captureVersion}`,
      capture: outcome.captureJson, completeness: outcome.completeness, failureDetail: outcome.warning });
    // The posting says it is gone (and its board has no copy): the case is cancelled, not retried.
    if (outcome.completeness !== "complete" && gone) {
      cancelCase(deps, applicationId, { code: "posting_closed", reason: POSTING_CLOSED });
      return { cancelled: `${POSTING_CLOSED}: ${gone}` };
    }
    if (outcome.completeness !== "complete") throw new AppError("capture_incomplete", `The posting could not be captured completely${outcome.warning ? `: ${outcome.warning}` : ""}`, 409);
    snapshot = latest(); captured = true;
  }
  if (!snapshot) throw new AppError("capture_incomplete", "The posting could not be captured", 409);

  return { snapshot, captured };
}

/** Starts in progress, per database and application: a second Start while one runs waits for it. */
const starting = new WeakMap<object, Map<string, Promise<StartOutcome>>>();

/**
 * Starts an application. Only one start of an application runs at a time: a second caller (the
 * background job and your Start together) gets the first one's outcome, rather than capturing the
 * posting and asking the model a second time. A caller that chose a résumé kind is not told to
 * choose one: if the first start ended waiting for a kind, it starts again with the chosen one (the
 * capture is fresh by then). If the first one is already tailoring, that stage stands, as for any
 * Start after it.
 */
export async function startApplication(deps: StartDeps, applicationId: string, input: { target?: string; by: "you" | "automatic" }, now: () => number = Date.now): Promise<StartOutcome> {
  const inFlight = starting.get(deps.db) ?? new Map<string, Promise<StartOutcome>>();
  starting.set(deps.db, inFlight);
  const running = inFlight.get(applicationId);
  if (running) {
    const outcome = await running;
    if (outcome.state === "needs_kind" && input.target) return startApplication(deps, applicationId, input, now);
    return outcome.state === "tailoring" ? { ...outcome, created: false } : outcome;
  }
  const start = startOnce(deps, applicationId, input, now);
  inFlight.set(applicationId, start);
  try { return await start; } finally { if (inFlight.get(applicationId) === start) inFlight.delete(applicationId); }
}

async function startOnce(deps: StartDeps, applicationId: string, input: { target?: string; by: "you" | "automatic" }, now: () => number): Promise<StartOutcome> {
  const { db, library, engine } = deps;
  const application = db.prepare(`SELECT a.id,a.job_id,a.state,j.title,j.company,j.canonical_url FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?`)
    .get(applicationId) as Record<string, unknown> | undefined;
  if (!application) throw new AppError("application_missing", "Application not found", 404);
  const active = db.prepare("SELECT id FROM stage_runs WHERE application_id=? AND state IN('pending','dispatched') ORDER BY created_at DESC LIMIT 1").get(applicationId);
  if (active) return { state: "tailoring", stageRunId: String(active["id"]), created: false, target: "", captured: false };
  if (!STARTABLE.includes(String(application["state"])))
    throw new AppError("not_startable", `This application is ${String(application["state"])}; only one in the queue or held can be started (add it to the queue first)`, 409);
  const profile = library.profiles().at(-1);
  if (!profile || !library.templates().length) throw new AppError("library_missing", "Import a career library first", 409);

  // 1. A recent, complete capture of the posting, made now if there is none.
  const captureResult = await ensureCapture(deps, applicationId, now);
  if ("cancelled" in captureResult) return { state: "cancelled", detail: captureResult.cancelled, captured: true };
  const { snapshot, captured } = captureResult;

  // 2. Which kind of résumé: the one asked for, else the recommendation unless it is a close call.
  const advice = adviseTarget(library, profile, { title: String(application["title"]), descriptionText: String(snapshot["description_text"]) });
  let target = input.target ?? (advice.recommended && !advice.ambiguous ? advice.recommended : null);
  let jev: Awaited<ReturnType<typeof decideKind>> | null = null;
  // A close call goes to Jev; only an answer it is sure of (0.8 or more) is taken, else it is yours.
  if (!target) {
    jev = await decideKind({ db, key: deps.config.openRouterKey, applicationId, kinds: advice.options.map(option => option.target),
      job: { title: String(application["title"]), company: String(application["company"]), descriptionText: String(snapshot["description_text"]) },
      scores: advice.options.map(option => `${option.target}: ${option.matching} of ${option.eligible} bullets match${option.skills.length ? `; names ${option.skills.join(", ")}` : ""}`).join("\n") + `\n${advice.reason}`,
      now, threshold: (deps.store.current().value.jevThresholdPercent ?? 80) / 100, ...(deps.jevFetch ? { send: deps.jevFetch } : {}) });
    if (jev.outcome === "chosen") target = jev.choice;
  }
  const time = new Date(now()).toISOString();
  if (!target) {
    const detail = `Choose a résumé kind: ${advice.reason}${jev ? `. ${jev.detail}` : ""}`;
    db.prepare("UPDATE applications SET block_reason=?,updated_at=? WHERE id=?").run(`choose_kind: ${detail}`.slice(0, 500), time, applicationId);
    event(db, "application.choose_kind", "application", applicationId, { reason: advice.reason, by: input.by }, now());
    return { state: "needs_kind", detail, captured };
  }
  const { template } = resolveTarget(library, { target });
  const who = input.by === "you" ? "You started it" : "Started automatically";
  const targetReason = jev?.outcome === "chosen"
    ? `${who} as a ${target} résumé: a close call (${advice.reason}), settled by Jev (${jev.detail}).`
    : input.target
    ? `${who} as a ${target} résumé${advice.recommended && advice.recommended !== target ? `; ${advice.recommended} was recommended (${advice.reason})` : advice.recommended ? `, the recommended kind: ${advice.reason}` : ""}.`
    : `${who} with the recommended kind, ${target}: ${advice.reason}.`;

  // 3. Out of the queue (or Held) and into tailoring; the stage waits its turn for Switchboard.
  db.prepare("UPDATE applications SET state=CASE WHEN state='held' THEN 'screened' ELSE state END, block_reason=NULL, updated_at=? WHERE id=?").run(time, applicationId);
  const started = engine.tailor({ applicationId, jobSnapshotId: String(snapshot["id"]), profileRevisionId: profile.id, templateRevisionId: template.id, target, targetReason });
  event(db, "application.started", "application", applicationId, { by: input.by, target, captured, stageRunId: started.stageRunId }, now());
  return { state: "tailoring", ...started, target, captured };
}

/**
 * The background job: every `everyMinutes`, the next `perRun` jobs at the top of the queue (by
 * priority) are started, one after another. Runs only while jobs are enabled and not paused.
 * A job that could not be started records why and is not tried again by itself; one waiting
 * for a résumé kind waits for you. The last run is remembered across restarts.
 */
export async function autoStart(deps: StartDeps, now: () => number = Date.now): Promise<string[]> {
  const { db, store } = deps;
  const settings = store.current().value;
  const plan = settings.autoStart;
  if (!settings.enabled || settings.paused || !plan || plan.perRun <= 0) return [];
  const last = db.prepare("SELECT max(occurred_at) AS at FROM events WHERE kind='autostart.ran'").get() as { at: string | null };
  if (last.at && now() - Date.parse(last.at) < plan.everyMinutes * 60_000) return [];
  const due = db.prepare(`SELECT a.id FROM applications a JOIN jobs j ON j.id=a.job_id
    WHERE a.state='screened' AND NOT EXISTS (SELECT 1 FROM stage_runs r WHERE r.application_id=a.id)
      AND coalesce(a.block_reason,'') NOT LIKE 'start_failed:%' AND coalesce(a.block_reason,'') NOT LIKE 'choose_kind:%'
    ORDER BY a.priority DESC, j.discovered_at DESC, a.rowid LIMIT ?`).all(plan.perRun) as { id: string }[];
  // Recorded first, so a restart mid-run does not start another batch at once.
  event(db, "autostart.ran", "system", "autostart", { due: due.map(row => row.id) }, now());
  const started: string[] = [];
  for (const { id } of due) {
    if (!store.current().value.enabled || store.current().value.paused) break;
    try {
      const outcome = await startApplication(deps, id, { by: "automatic" }, now);
      if (outcome.state === "tailoring") started.push(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      db.prepare("UPDATE applications SET block_reason=?,updated_at=? WHERE id=?").run(`start_failed: ${message}`.slice(0, 500), new Date(now()).toISOString(), id);
      event(db, "application.start_failed", "application", id, { error: message }, now());
    }
  }
  return started;
}
