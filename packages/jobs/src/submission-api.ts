import type { FastifyInstance } from "fastify";
import { AppError } from "./errors.js";
import { Policies } from "./policies.js";
import type { Services } from "./services.js";
import { ensureCapture } from "./start.js";
import { enterStage } from "./history.js";
import { event } from "./events.js";
import { queueSend } from "./send-queue.js";
import { LAZY_REASON } from "./reviews.js";

/**
 * Sending, reconciliation and site policy. `POST /api/attempts/:id/submit` is the only route
 * in the service that performs an external write, and it refuses unless every gate, the
 * effective policy and the evidence all pass at that moment.
 */
/**
 * Sends one attempt now, as you or the send job. A posting captured too long ago, or whose form
 * has no submit control any more (a closed posting's form page sends you to the board's error
 * page), is taken again: a posting that is gone cancels the case; otherwise the application goes
 * back to be prepared from the new capture (its draft is rebuilt and reviewed again) instead of
 * waiting on you.
 */
export async function sendAttempt(services: Services, attemptId: string, actor: string) {
  const { db, now, submission, createSession } = services;
  if (!createSession) throw new AppError("browser_unavailable", "No supervised browser is configured; submissions cannot be sent", 409);
  const clock = now ?? Date.now;
  const result = await submission.submit(attemptId, { actor });
  const code = result.blocked?.code;
  if (code !== "stale_capture" && code !== "submit_control_missing") return result;
  const applicationId = String(db.prepare("SELECT application_id FROM application_attempts WHERE id=?").get(attemptId)!["application_id"]);
  const refreshed = await ensureCapture(services, applicationId, clock, code === "submit_control_missing");
  if ("cancelled" in refreshed) return { ...result, cancelled: refreshed.cancelled };
  db.prepare("UPDATE applications SET block_reason=NULL, updated_at=? WHERE id=?").run(new Date(clock()).toISOString(), applicationId);
  // Why, in words: in the case's history and in what the Send button tells you.
  const why = code === "stale_capture"
    ? "The posting capture was stale: taken again, so the draft is prepared again from it"
    : "The form had no submit control, but the posting is still up: taken again, so the draft is prepared again from it";
  enterStage(db, { applicationId, stage: "ready_to_prepare", by: "system", at: clock(), detail: why });
  event(db, "application.requeued", "application", applicationId, { reason: code, attemptId }, clock());
  return { ...result, requeued: true, why };
}

export function submissionRoutes(app: FastifyInstance, services: Services): void {
  const { store, db, now, submission, createSession } = services;
  app.get("/api/policies", async () => ({ policies: new Policies(db, now).list(), scopes: db.prepare("SELECT DISTINCT scope_key FROM source_policies ORDER BY scope_key").all().map(row => String((row as Record<string, unknown>)["scope_key"])) }));

  app.put<{ Body: { adapterId: string; siteUrl: string; capabilities: { prepare: boolean; fill: boolean; upload: boolean; submit: boolean }; restrictions?: { autoSubmit?: boolean; maxPerDay?: number; notes?: string }; termsUrl?: string } }>("/api/policies", {
    schema: { body: { type: "object", additionalProperties: false, required: ["adapterId", "siteUrl", "capabilities"],
      properties: { adapterId: { type: "string", minLength: 1, maxLength: 64 }, siteUrl: { type: "string", minLength: 8, maxLength: 2048 },
        capabilities: { type: "object", additionalProperties: false, required: ["prepare", "fill", "upload", "submit"],
          properties: { prepare: { type: "boolean" }, fill: { type: "boolean" }, upload: { type: "boolean" }, submit: { type: "boolean" } } },
        restrictions: { type: "object", additionalProperties: false, properties: { autoSubmit: { type: "boolean" }, maxPerDay: { type: "integer", minimum: 0, maximum: 1000 }, notes: { type: "string", maxLength: 2000 } } },
        termsUrl: { type: "string", maxLength: 2048 } } } },
  }, async req => new Policies(db, now).put({ ...req.body, reviewedBy: "operator" }));

  app.get("/api/submissions", async () => ({
    submissions: db.prepare(`SELECT a.id,a.application_id,a.adapter_id,a.state,a.send_started_at,a.finished_at,a.outcome_json,lower(hex(a.receipt_hash)) AS receipt_hash,
      j.company,j.title FROM application_attempts a JOIN applications ap ON ap.id=a.application_id JOIN jobs j ON j.id=ap.job_id
      WHERE a.send_started_at IS NOT NULL ORDER BY a.send_started_at DESC LIMIT 100`).all(),
    awaitingReconciliation: db.prepare(`SELECT a.id,a.application_id,a.send_started_at,a.outcome_json,j.company,j.title FROM application_attempts a
      JOIN applications ap ON ap.id=a.application_id JOIN jobs j ON j.id=ap.job_id WHERE a.state='unknown' ORDER BY a.send_started_at DESC LIMIT 100`).all(),
  }));

  // Sends waiting right now for you: a CAPTCHA puzzle in the browser window, or a code the site emailed you.
  app.get("/api/challenges", async () => ({ challenges: submission.liveChallenges(), codes: submission.liveCodes() }));
  /** The code the site emailed you, for a send waiting on it. Typed into the page, never stored. */
  app.post<{ Params: { id: string }; Body: { code: string } }>("/api/applications/:id/email-code", {
    schema: { body: { type: "object", additionalProperties: false, required: ["code"], properties: { code: { type: "string", minLength: 1, maxLength: 40 } } } },
  }, async req => submission.enterCode(req.params.id, req.body.code));

  /** You say a send waiting on a puzzle was not sent, and why: it ends now, and you apply yourself. */
  app.post<{ Params: { id: string }; Body: { reason: string } }>("/api/applications/:id/not-sent", {
    schema: { body: { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", maxLength: 500 } } } },
  }, async req => submission.notSent(req.params.id, req.body.reason));

  app.post<{ Params: { id: string } }>("/api/attempts/:id/submit", async req => sendAttempt(services, req.params.id, "operator"));
  /** Queues an approved application for the background send job (a bulk send, or a lazy pass). */
  app.post<{ Params: { id: string }; Body: { reason?: string } }>("/api/attempts/:id/queue-send", {
    schema: { body: { type: "object", additionalProperties: false, properties: { reason: { type: "string", maxLength: 500 } } } },
  }, async req => {
    if (!createSession) throw new AppError("browser_unavailable", "No supervised browser is configured; submissions cannot be sent", 409);
    return queueSend(db, req.params.id, req.body?.reason === LAZY_REASON ? "lazy pass" : "you", (now ?? Date.now)());
  });

  app.post<{ Params: { id: string }; Body: { outcome: "submitted" | "rejected"; detail: string; externalId?: string | null; receiptText?: string } }>("/api/attempts/:id/reconcile", {
    schema: { body: { type: "object", additionalProperties: false, required: ["outcome", "detail"],
      properties: { outcome: { enum: ["submitted", "rejected"] }, detail: { type: "string", minLength: 1, maxLength: 2000 },
        externalId: { type: ["string", "null"], maxLength: 200 }, receiptText: { type: "string", maxLength: 200_000 } } } },
  }, async req => submission.reconcile(req.params.id, { ...req.body, actor: "operator", settingsRevision: store.current().revision }));
}
