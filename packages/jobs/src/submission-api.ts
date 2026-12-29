import type { FastifyInstance } from "fastify";
import { AppError } from "./errors.js";
import { Policies } from "./policies.js";
import type { Services } from "./services.js";
import { ensureCapture } from "./start.js";
import { enterStage } from "./history.js";
import { event } from "./events.js";

/**
 * Sending, reconciliation and site policy. `POST /api/attempts/:id/submit` is the only route
 * in the service that performs an external write, and it refuses unless every gate, the
 * effective policy and the evidence all pass at that moment.
 */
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

  app.post<{ Params: { id: string } }>("/api/attempts/:id/submit", async req => {
    if (!createSession) throw new AppError("browser_unavailable", "No supervised browser is configured; submissions cannot be sent", 409);
    const clock = now ?? Date.now;
    const result = await submission.submit(req.params.id, { actor: "operator" });
    if (result.blocked?.code !== "stale_capture") return result;
    // The posting was captured too long ago: it is taken again now. A posting that is gone
    // cancels the case; otherwise the application goes back to be prepared from the new capture
    // (its draft is rebuilt and reviewed again) instead of waiting on you.
    const applicationId = String(db.prepare("SELECT application_id FROM application_attempts WHERE id=?").get(req.params.id)!["application_id"]);
    const refreshed = await ensureCapture(services, applicationId, clock);
    if ("cancelled" in refreshed) return { ...result, cancelled: refreshed.cancelled };
    db.prepare("UPDATE applications SET block_reason=NULL, updated_at=? WHERE id=?").run(new Date(clock()).toISOString(), applicationId);
    enterStage(db, { applicationId, stage: "ready_to_prepare", by: "system", detail: "The posting capture was stale: taken again, so the draft is prepared again from it", at: clock() });
    event(db, "application.requeued", "application", applicationId, { reason: "stale_capture", attemptId: req.params.id }, clock());
    return { ...result, requeued: true };
  });

  app.post<{ Params: { id: string }; Body: { outcome: "submitted" | "rejected"; detail: string; externalId?: string | null; receiptText?: string } }>("/api/attempts/:id/reconcile", {
    schema: { body: { type: "object", additionalProperties: false, required: ["outcome", "detail"],
      properties: { outcome: { enum: ["submitted", "rejected"] }, detail: { type: "string", minLength: 1, maxLength: 2000 },
        externalId: { type: ["string", "null"], maxLength: 200 }, receiptText: { type: "string", maxLength: 200_000 } } } },
  }, async req => submission.reconcile(req.params.id, { ...req.body, actor: "operator", settingsRevision: store.current().revision }));
}
