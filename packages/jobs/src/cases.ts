import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";
import { event } from "./events.js";
import type { Services } from "./services.js";
import { rebalanceNow } from "./priority.js";
import { CANCEL_REASON_CODES, type CancelCode, type ErrorCode } from "./case-states.js";
export * from "./case-states.js";

type Row = Record<string, unknown>;

/** An application with a send recorded or in doubt: it can no longer be cancelled or redone. */
export function hasSend(db: DatabaseSync, id: string): boolean {
  return db.prepare("SELECT 1 FROM application_attempts WHERE application_id=? AND state IN('submitted','submitting','unknown') LIMIT 1").get(id) !== undefined;
}

/**
 * Cancels a case at any point short of a send: agent work stops, a filled but unsent form is
 * cancelled, nothing is left waiting on you, and the decision is recorded so no automatic
 * screening brings it back. A company at its limit then lets its best held job into the queue.
 */
export function cancelCase(services: Pick<Services, "db" | "engine" | "screening" | "reviews" | "store"> & { now?: () => number },
  applicationId: string, input: { code: CancelCode; reason: string; rebalance?: boolean }): { cancelledStages: number; cancelledAttempts: number; reason: string } {
  const { db, engine, screening, reviews, store } = services;
  const application = db.prepare("SELECT id,job_id,state FROM applications WHERE id=?").get(applicationId) as Row | undefined;
  if (!application) throw new AppError("application_missing", "Application not found", 404);
  if (application["state"] === "submitted" || hasSend(db, applicationId))
    throw new AppError("application_sent", "This application was sent (or its send is unconfirmed), so it cannot be cancelled", 409);
  if (application["state"] === "cancelled") return { cancelledStages: 0, cancelledAttempts: 0, reason: input.reason };
  const words = input.code === "by_you" ? `Cancelled by you: ${input.reason.trim() || "no reason given"}` : input.reason;
  const now = engine.now();
  const cancelledStages = engine.cancelForApplication(applicationId, `Cancelled: ${words}`);
  const cancelledAttempts = Number(db.prepare("UPDATE application_attempts SET state='cancelled' WHERE application_id=? AND state IN('draft','approved')").run(applicationId).changes);
  if (cancelledAttempts) event(db, "application.approval_invalidated", "application", applicationId, { reason: "cancelled" }, now);
  for (const item of db.prepare("SELECT id FROM attention_items WHERE application_id=? AND state='open'").all(applicationId) as Row[])
    reviews.resolve(String(item["id"]), `Cancelled: ${words}`);
  screening.record({ jobId: String(application["job_id"]), settingsRevision: store.current().revision,
    actor: input.code === "posting_closed" ? "posting-check" : "operator", decision: "skipped", score: 0, family: null,
    reasons: [{ code: CANCEL_REASON_CODES[input.code], detail: words.slice(0, 2000) }] });
  if (input.rebalance !== false) rebalanceNow(services);
  return { cancelledStages, cancelledAttempts, reason: words };
}

/**
 * Puts a case into the error state, waiting on you, and logs everything about it as an error so
 * the journal (and whatever watches it) shows it plainly. `<3>` makes journald file the line at
 * error priority.
 */
export function enterError(db: DatabaseSync, applicationId: string, code: ErrorCode, reason: string, at: number, extra: Record<string, unknown> = {}): void {
  db.prepare("UPDATE applications SET state='error', state_code=?, state_reason=?, updated_at=? WHERE id=?").run(code, reason.slice(0, 2000), new Date(at).toISOString(), applicationId);
  logCaseError(db, applicationId, code, reason, extra);
}

export function logCaseError(db: DatabaseSync, applicationId: string, code: string, reason: string, extra: Record<string, unknown> = {}): void {
  const app = db.prepare(`SELECT a.id,a.state,a.current_stage,a.selected_resume_id,a.block_reason,a.created_at,a.updated_at,j.id AS job_id,j.company,j.title,j.location,j.canonical_url,
      (SELECT group_concat(external_id) FROM job_aliases WHERE job_id=j.id) AS posting_ids FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?`).get(applicationId) as Row | undefined;
  const attempts = db.prepare("SELECT id,state,adapter_id,created_at,send_started_at,finished_at,outcome_json FROM application_attempts WHERE application_id=? ORDER BY created_at DESC LIMIT 3").all(applicationId);
  const history = db.prepare("SELECT stage,entered_at,entered_by,detail,outcome,result FROM stage_history WHERE application_id=? ORDER BY id DESC LIMIT 5").all(applicationId);
  console.error(`<3>ERROR job-finder case error [${code}] ${String(app?.["company"] ?? "")} — ${String(app?.["title"] ?? "")}: ${reason} ` +
    JSON.stringify({ level: "error", event: "case.error", code, reason, applicationId, case: app ?? null, attempts, recentHistory: history, ...extra }));
}
