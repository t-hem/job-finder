import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { AppError } from "./errors.js";
import { event } from "./events.js";
import { enterStage } from "./history.js";
import { logFailure } from "./journal.js";

/**
 * Sends asked for in bulk (a Lazy pass, or Approve on approved applications) wait in this stage
 * for the background send job, which sends them one at a time, oldest first. Nothing about the
 * send itself changes: each is the same send, with every gate checked when it goes.
 */
export const WAITING_ON_SEND = "waiting_on_send";

type Row = Record<string, unknown>;

/** Puts an approved attempt in the send queue. Queuing one already waiting does nothing. */
export function queueSend(db: DatabaseSync, attemptId: string, by: string, at: number): { attemptId: string; queued: true } {
  return transaction(db, () => {
    const attempt = db.prepare("SELECT application_id,state FROM application_attempts WHERE id=?").get(attemptId) as Row | undefined;
    if (!attempt) throw new AppError("attempt_missing", "Application attempt not found", 404);
    if (attempt["state"] !== "approved") throw new AppError("attempt_not_approved", `Attempt is ${String(attempt["state"])}; only an approved one can be sent`, 409);
    const applicationId = String(attempt["application_id"]);
    const application = db.prepare("SELECT current_stage FROM applications WHERE id=?").get(applicationId) as Row;
    if (application["current_stage"] === WAITING_ON_SEND) return { attemptId, queued: true as const };
    // An earlier failed send's reason no longer applies: it is being tried again.
    db.prepare("UPDATE applications SET block_reason=NULL WHERE id=?").run(applicationId);
    enterStage(db, { applicationId, stage: WAITING_ON_SEND, by, at,
      detail: `${by === "lazy pass" ? "Lazy passed" : "Sent"}: waiting on the background send job` });
    event(db, "application.send_queued", "application", applicationId, { attemptId, by }, at);
    return { attemptId, queued: true as const };
  });
}

/** The attempts waiting on the send job, oldest first. */
export function queuedSends(db: DatabaseSync): { attemptId: string; applicationId: string }[] {
  return (db.prepare(`SELECT t.id AS attempt_id, a.id AS application_id FROM applications a JOIN application_attempts t ON t.application_id=a.id
    WHERE a.current_stage=? AND t.state='approved' ORDER BY (SELECT max(h.id) FROM stage_history h WHERE h.application_id=a.id)`).all(WAITING_ON_SEND) as Row[])
    .map(row => ({ attemptId: String(row["attempt_id"]), applicationId: String(row["application_id"]) }));
}

type Sent = { blocked?: { code: string; detail: string } | null };

/**
 * Sends what is queued, one at a time, until the queue is empty or the service stops (a send
 * under way is finished first). One that was not sent and is still approved goes back to you
 * as ready to send, with why; each is tried once per pass.
 */
export async function drainSends(deps: { db: DatabaseSync; now: () => number }, send: (attemptId: string) => Promise<Sent>, signal: AbortSignal): Promise<number> {
  const { db, now } = deps;
  const tried = new Set<string>();
  while (!signal.aborted) {
    const next = queuedSends(db).find(entry => !tried.has(entry.attemptId));
    if (!next) break;
    tried.add(next.attemptId);
    let why = "it was not sent";
    try {
      const result = await send(next.attemptId);
      if (result.blocked) why = `${result.blocked.code}: ${result.blocked.detail}`;
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
      logFailure("send-queue", "A queued send failed", error);
    }
    const after = db.prepare("SELECT t.state, a.current_stage FROM application_attempts t JOIN applications a ON a.id=t.application_id WHERE t.id=?").get(next.attemptId) as Row | undefined;
    if (after?.["state"] === "approved" && after["current_stage"] === WAITING_ON_SEND)
      enterStage(db, { applicationId: next.applicationId, stage: "ready_to_send", by: "send job", detail: `Not sent: ${why}`.slice(0, 500), at: now() });
  }
  return tried.size;
}
