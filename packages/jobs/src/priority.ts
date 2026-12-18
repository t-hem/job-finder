import type { DatabaseSync } from "node:sqlite";
import { htmlToText } from "./html.js";
import { event } from "./events.js";
import { employmentOf, type Employment } from "./employment.js";

/**
 * Which eligible jobs get worked first, and how many per company.
 *
 * Every eligible job gets a priority from what it asks for and how senior it is:
 *   Pega (real experience, the most replies) > Python, Java or databases > anything else,
 *   and within each, junior to senior roles ahead of staff, principal and distinguished ones.
 * Per company only the best `limit` are kept in the queue (`screened`); the rest wait as
 * `held`, and move up when one ahead of them is skipped, rejected or cancelled. Applications
 * already under way, or sent, count against the company's limit. A staffing firm (a company whose
 * jobs come from a staffing source, such as TEKsystems or Apex) posts for many clients at once,
 * so it has its own, higher limit.
 */
export const DEFAULT_PER_COMPANY = 3;
export const DEFAULT_PER_STAFFING_FIRM = 25;
/** Source adapters whose companies are staffing firms. */
const STAFFING_ADAPTERS = ["staffing"];
/** Bumped when the scoring changes, so stored priorities are worked out again. */
export const PRIORITY_VERSION = 3;

export type Priority = { score: number; focus: "pega" | "stack" | "other"; level: "junior" | "mid" | "senior" | "staff" | "principal"; reasons: string[];
  /** Contract or temporary work, shown as a label; it does not change the score. */
  employment: Employment | null };

const has = (text: string, pattern: RegExp) => pattern.test(text);
const PEGA = /\bpega\b|\bprpc\b|\bpega ?systems\b|\bcssa\b|\bclsa\b|\bpega (csa|lsa|ssa)\b/i;
const STACK: [string, RegExp][] = [
  ["Python", /\bpython\b/i],
  ["Java", /\bjava\b(?!\s*script)/i],
  ["SQL", /\b(sql|postgres(ql)?|mysql|oracle|sql server|t-sql|pl\/sql)\b/i],
  ["databases", /\b(database|databases|rdbms|dynamodb|mongodb|cassandra|redis)\b/i],
];
const LEVELS: [Priority["level"], RegExp][] = [
  ["principal", /\b(principal|distinguished|fellow|director)\b/i],
  ["staff", /\b(staff|lead|architect)\b/i],
  ["senior", /\b(senior|sr\.?)\b/i],
  ["junior", /\b(junior|jr\.?|associate|entry[- ]level|new grad|graduate|early career|engineer (i|1|ii|2)|(l|p)[12])\b/i],
];
const LEVEL_POINTS: Record<Priority["level"], number> = { junior: 20, mid: 20, senior: 20, staff: 6, principal: 0 };

/** The priority of one job from its title and posting text. Deterministic and explained. */
export function priorityOf(title: string, descriptionText: string, employmentType: string | null = null): Priority {
  const text = `${title}\n${descriptionText}`;
  const reasons: string[] = [];
  let score = 0;
  let focus: Priority["focus"] = "other";
  // A Pega title is the Pega role; a mention in the description may be one tool among several.
  if (has(title, PEGA)) { focus = "pega"; score += 130; reasons.push("Pega role"); }
  else if (has(text, PEGA)) { focus = "pega"; score += 100; reasons.push("Mentions Pega"); }
  const stack = STACK.filter(([, pattern]) => has(text, pattern)).map(([name]) => name);
  if (stack.length) {
    if (focus === "other") focus = "stack";
    score += (focus === "stack" ? 40 : 0) + 5 * stack.length;
    reasons.push(`Lists ${stack.join(", ")}`);
  }
  // A Pega "Lead System Architect" is the Pega role itself, not a seniority step to avoid.
  // "Member of Technical Staff" is a plain engineer's title, and "Senior / Staff" is open to senior.
  let titleForLevel = title.replace(/\bmember of (the )?technical staff\b/gi, "").replace(/\b(senior|sr\.?)\s*\/\s*staff\b/gi, "Senior");
  if (focus === "pega") titleForLevel = titleForLevel.replace(/\b(lead )?(system|systems|solution|senior system) architect\b/gi, "");
  const level = LEVELS.find(([, pattern]) => has(titleForLevel, pattern))?.[0] ?? "mid";
  score += LEVEL_POINTS[level];
  reasons.push(level === "mid" ? "No seniority in the title" : `${level[0]!.toUpperCase()}${level.slice(1)} level`);
  return { score, focus, level, reasons, employment: employmentOf({ title, descriptionText, employmentType }) };
}

/** States that hold no place in a company's limit: not started, set aside, or ended without sending. */
const OPEN = ["discovered", "captured", "screened", "held"];
const ENDED = ["skipped", "cancelled", "rejected", "terminal_failure"];
/** Work has started on it: a stage was run, or its state moved past screening. */
const STARTED = `(EXISTS (SELECT 1 FROM stage_runs r WHERE r.application_id=a.id) OR a.state NOT IN(${[...OPEN, ...ENDED].map(s => `'${s}'`).join(",")}))`;
const NOT_STARTED = `NOT EXISTS (SELECT 1 FROM stage_runs r WHERE r.application_id=a.id)`;

type Row = Record<string, unknown>;

/** Rebalances under the current settings' limits. */
export function rebalanceNow(services: { db: DatabaseSync; store: { current(): { value: { perCompany?: number; perStaffingFirm?: number } } }; now?: () => number }) {
  const settings = services.store.current().value;
  return rebalance(services.db, settings.perCompany ?? DEFAULT_PER_COMPANY, services.now ?? Date.now, settings.perStaffingFirm ?? DEFAULT_PER_STAFFING_FIRM);
}

/**
 * Ranks every eligible job and keeps at most `limit` per company in the queue. Priorities are
 * computed once per screening verdict (a new verdict clears them) and stored on the
 * application, so a pass over the queue is cheap.
 */
export function rebalance(db: DatabaseSync, limit: number, now: () => number = Date.now, staffingLimit: number = DEFAULT_PER_STAFFING_FIRM): { queued: number; held: number; promoted: number; demoted: number } {
  // Eligible jobs waiting in the queue get a priority; work already under way keeps its place but
  // has its priority (and so its labels) brought up to date when the scoring changes.
  const missing = db.prepare(`SELECT a.id,j.title,j.normalized_json,(SELECT description_text FROM job_snapshots s WHERE s.job_id=j.id ORDER BY captured_at DESC LIMIT 1) AS captured
    FROM applications a JOIN jobs j ON j.id=a.job_id WHERE ((a.state IN('screened','held') AND a.priority IS NULL) OR (a.priority IS NOT NULL AND json_extract(a.priority_json,'$.version') IS NOT ?))`).all(PRIORITY_VERSION) as Row[];
  const store = db.prepare("UPDATE applications SET priority=?, priority_json=? WHERE id=?");
  for (const row of missing) {
    const listed = JSON.parse(String(row["normalized_json"] ?? "{}")) as { descriptionHtml?: string | null; descriptionText?: string | null; employmentType?: string | null };
    const text = row["captured"] ? String(row["captured"]) : listed.descriptionHtml ? htmlToText(listed.descriptionHtml) : listed.descriptionText ?? "";
    const priority = priorityOf(String(row["title"]), text, listed.employmentType ?? null);
    store.run(priority.score, JSON.stringify({ ...priority, version: PRIORITY_VERSION }), String(row["id"]));
  }

  // A job you put back stays in the queue past its company's limit (it still takes a place).
  const rows = db.prepare(`SELECT a.id,a.state,lower(trim(j.company)) AS company,j.company AS name,a.priority,
      (SELECT d.decision FROM screening_decisions d WHERE d.job_id=j.id AND d.actor='operator' ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1)='eligible' AS pinned
    FROM applications a JOIN jobs j ON j.id=a.job_id
    WHERE a.state IN('screened','held') AND ${NOT_STARTED} ORDER BY a.priority DESC, j.discovered_at DESC, a.rowid`).all() as Row[];
  const counted = new Map((db.prepare(`SELECT lower(trim(j.company)) AS company,count(*) AS n FROM applications a JOIN jobs j ON j.id=a.job_id
    WHERE ${STARTED} AND a.state NOT IN('skipped','cancelled','rejected','terminal_failure') GROUP BY 1`).all() as Row[]).map(row => [String(row["company"]), Number(row["n"])]));
  const staffing = new Set((db.prepare(`SELECT DISTINCT lower(trim(j.company)) AS company FROM jobs j JOIN job_aliases al ON al.job_id=j.id
    JOIN sources s ON s.id=al.source_id WHERE s.adapter_id IN(${STAFFING_ADAPTERS.map(() => "?").join(",")})`).all(...STAFFING_ADAPTERS) as Row[]).map(row => String(row["company"])));
  const taken = new Map<string, number>();
  const time = new Date(now()).toISOString();
  const queue = db.prepare("UPDATE applications SET state='screened', block_reason=NULL, updated_at=? WHERE id=? AND state='held'");
  const hold = db.prepare("UPDATE applications SET state='held', block_reason=?, updated_at=? WHERE id=? AND state IN('screened','held') AND coalesce(block_reason,'') IS NOT ?");
  const outcome = { queued: 0, held: 0, promoted: 0, demoted: 0 };
  for (const row of rows) {
    const company = String(row["company"]), id = String(row["id"]);
    const used = (counted.get(company) ?? 0) + (taken.get(company) ?? 0);
    const cap = staffing.has(company) ? staffingLimit : limit;
    if (used < cap || row["pinned"] === 1) {
      taken.set(company, (taken.get(company) ?? 0) + 1);
      outcome.queued++;
      if (row["state"] === "held" && Number(queue.run(time, id).changes)) { outcome.promoted++; event(db, "priority.queued", "application", id, { company: row["name"] }, now()); }
    } else {
      outcome.held++;
      const reason = `Held: ${row["name"]} already has ${cap} ahead of it (the ${staffing.has(company) ? "staffing firm" : "per-company"} limit)`;
      if (Number(hold.run(reason, time, id, reason).changes) && row["state"] === "screened") { outcome.demoted++; event(db, "priority.held", "application", id, { company: row["name"], limit: cap }, now()); }
    }
  }
  return outcome;
}
