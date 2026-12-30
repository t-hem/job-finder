import { ENDED_STATES } from "./case-states.js";
import type { FastifyInstance } from "fastify";
import { AppError } from "./errors.js";
import { event } from "./events.js";
import { createApplicationAdapter, applicationAdapterIds, applicationAdapterForUrl } from "./adapters/application.js";
import type { Services } from "./services.js";
import { greenhouseEmbed } from "./start.js";

/**
 * Preparation, review package, approval and manual reconciliation. Preparation is the only
 * route that touches a website, and it never submits: approval records a human decision
 * against one attempt's manifest hash, and a later prepare with different evidence or
 * answers cancels that approval.
 */
/**
 * Continues an application that was waiting on you: closes its handoff and prepares it again
 * from what the handoff recorded (URL, adapter, answers), plus anything given now.
 */
export async function continueHandoff(services: Services, applicationId: string,
  input: { code?: string; note: string; answers?: Record<string, string>; adapterOptions?: Record<string, unknown> }) {
  const { applications, preparation, store, config } = services;
  const handoff = applications.openHandoff(applicationId, input.code);
  if (!handoff) throw new AppError("handoff_missing", "There is no open handoff matching that code", 404);
  if (!handoff.adapterId) throw new AppError("handoff_missing", "The handoff does not record an adapter; prepare directly instead", 409);
  applications.resolveHandoff(applicationId, { code: input.code, note: input.note });
  // Continue the same application: the answers are merged and a new attempt is prepared.
  const outcome = await preparation.prepare({ applicationId, adapterId: handoff.adapterId, formUrl: handoff.formUrl,
    answers: { ...handoff.answers, ...(input.answers ?? {}) }, adapterOptions: input.adapterOptions ?? handoff.adapterOptions ?? undefined,
    settingsRevision: store.current().revision, allowPrivate: config.allowPrivateImport === true });
  return { resolved: true, handoff, outcome };
}

/**
 * Where an application's form is and which adapter fills it: the form URL given, else the
 * posting's; the adapter named, else the one registered for that URL's site, else the adapter of
 * a source the job came from when that source also applies (a Recruitee or Teamtailor career
 * site on the employer's own domain).
 */
export function preparationTarget(db: Services["store"]["db"], applicationId: string, given: { adapterId?: string; formUrl?: string }): { adapterId: string; formUrl: string } {
  const job = db.prepare("SELECT j.id,j.canonical_url FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?").get(applicationId) as { id: string; canonical_url: string } | undefined;
  if (!job) throw new AppError("application_missing", "Application not found", 404);
  // The posting's own page, sent back by "Prepare again", counts as no form URL given.
  const asked = given.formUrl && given.formUrl !== job.canonical_url ? given.formUrl : undefined;
  let formUrl = asked ?? job.canonical_url;
  // A Greenhouse posting the company shows on its own careers page (Talkspace's
  // `/careers/job?gh_jid=`) has the form in a frame there, behind the site's cookie banner: the
  // board's embed page is that form itself.
  if (!asked && (!given.adapterId || given.adapterId === "greenhouse") && !applicationAdapterForUrl(formUrl)) formUrl = greenhouseEmbed(db, job.id) ?? formUrl;
  const fromSource = () => {
    const ids = new Set(applicationAdapterIds());
    const rows = db.prepare("SELECT DISTINCT s.adapter_id FROM applications a JOIN job_aliases j ON j.job_id=a.job_id JOIN sources s ON s.id=j.source_id WHERE a.id=?")
      .all(applicationId) as { adapter_id: string }[];
    return rows.map(row => row.adapter_id).find(id => ids.has(id) && id !== "fixture") ?? null;
  };
  const adapterId = given.adapterId ?? applicationAdapterForUrl(formUrl) ?? fromSource();
  if (!adapterId) {
    if (!URL.canParse(formUrl)) throw new AppError("invalid_url", `The form URL is not a full web address: ${formUrl}`, 400);
    throw new AppError("adapter_unknown", `No application adapter handles ${new URL(formUrl).hostname}; name one (manual hands it to you)`, 400);
  }
  return { adapterId, formUrl };
}

/** Applications that are no longer worked on. */
const CLOSED = [...ENDED_STATES, "error"];

/**
 * Prepares every application whose résumé was just selected (approved by you or by policy): the
 * form is filled with it and stops for application review, as preparing by hand would. Runs
 * only while jobs are enabled and not paused, a few at a time. A failure is not retried by
 * itself, nor is a preparation that stopped waiting on you (needs_input: a question, say): the
 * application shows why, and preparing by hand (or selecting a résumé) tries again. A stale
 * capture is not waiting on you: preparing takes the posting again (and a posting that is gone
 * cancels the case), so one blocked by an older version is picked up again.
 */
export async function prepareSelected(services: Pick<Services, "store" | "preparation" | "config">, now: () => number = Date.now): Promise<string[]> {
  const { store, preparation, config } = services, db = store.db;
  const settings = store.current().value;
  if (!settings.enabled || settings.paused) return [];
  const ready = db.prepare(`SELECT a.id FROM applications a WHERE a.current_stage='ready_to_prepare' AND a.selected_resume_id IS NOT NULL
      AND a.state NOT IN(${CLOSED.map(() => "?").join(",")}) AND coalesce(a.block_reason,'') NOT LIKE 'prepare_failed:%'
      AND (a.state<>'needs_input' OR a.block_reason LIKE 'stale_capture:%')
      AND NOT EXISTS (SELECT 1 FROM stage_runs o WHERE o.application_id=a.id AND o.state IN('pending','dispatched'))
    ORDER BY a.updated_at LIMIT 3`).all(...CLOSED) as { id: string }[];
  const prepared: string[] = [];
  for (const { id } of ready) {
    try {
      await preparation.prepare({ applicationId: id, ...preparationTarget(db, id, {}), answers: {}, settingsRevision: store.current().revision, allowPrivate: config.allowPrivateImport === true });
      prepared.push(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      db.prepare("UPDATE applications SET block_reason=?,updated_at=? WHERE id=?").run(`prepare_failed: ${message}`.slice(0, 500), new Date(now()).toISOString(), id);
      event(db, "application.prepare_failed", "application", id, { error: message, ...(error instanceof AppError ? { code: error.code } : {}) }, now());
    }
  }
  return prepared;
}

export function applicationsRoutes(app: FastifyInstance, services: Services): void {
  const { applications, preparation, store, config, createSession } = services;
  app.get("/api/application-adapters", async () => ({
    adapters: applicationAdapterIds().map(id => { const adapter = createApplicationAdapter(id); return { id, version: adapter.version, capabilities: adapter.capabilities }; }),
    browser: { available: config.browserExecutablePath !== undefined, supervised: createSession !== undefined },
  }));

  // Without a form URL the posting's own URL is used; without an adapter, the one registered
  // for that URL's site (a Lever posting picks `lever`).
  app.post<{ Params: { id: string }; Body: { adapterId?: string; formUrl?: string; answers?: Record<string, string>; adapterOptions?: Record<string, unknown> } }>("/api/applications/:id/prepare", {
    schema: { body: { type: "object", additionalProperties: false,
      properties: { adapterId: { type: "string", minLength: 1, maxLength: 64 }, formUrl: { type: "string", minLength: 8, maxLength: 2048 },
        answers: { type: "object", additionalProperties: { type: "string", maxLength: 5000 } }, adapterOptions: { type: "object" } } } },
  }, async req => {
    const { adapterId, formUrl } = preparationTarget(store.db, req.params.id, req.body);
    return preparation.prepare({
    applicationId: req.params.id, adapterId, formUrl,
    answers: req.body.answers ?? {}, adapterOptions: req.body.adapterOptions,
    settingsRevision: store.current().revision, allowPrivate: config.allowPrivateImport === true,
  }); });

  app.get<{ Params: { id: string } }>("/api/applications/:id/package", async req => applications.packageOf(req.params.id));

  app.post<{ Params: { id: string }; Body: { resumeVersionId: string } }>("/api/applications/:id/resume", {
    schema: { body: { type: "object", additionalProperties: false, required: ["resumeVersionId"],
      properties: { resumeVersionId: { type: "string", minLength: 1, maxLength: 64 } } } },
  }, async req => applications.selectResume(req.params.id, req.body.resumeVersionId));

  app.post<{ Params: { id: string }; Body: { code?: string; note: string; answers?: Record<string, string>; adapterOptions?: Record<string, unknown> } }>("/api/applications/:id/resolve", {
    schema: { body: { type: "object", additionalProperties: false, required: ["note"],
      properties: { code: { type: "string", maxLength: 64 }, note: { type: "string", minLength: 1, maxLength: 2000 },
        answers: { type: "object", additionalProperties: { type: "string", maxLength: 5000 } }, adapterOptions: { type: "object" } } } },
  }, async req => continueHandoff(services, req.params.id, { code: req.body.code, note: req.body.note, answers: req.body.answers, adapterOptions: req.body.adapterOptions }));

  app.post<{ Params: { id: string }; Body: { detail: string; receiptText?: string } }>("/api/applications/:id/manual-completion", {
    schema: { body: { type: "object", additionalProperties: false, required: ["detail"],
      properties: { detail: { type: "string", minLength: 1, maxLength: 2000 }, receiptText: { type: "string", maxLength: 200_000 } } } },
  }, async req => applications.manualCompletion(req.params.id, { detail: req.body.detail, receiptText: req.body.receiptText, settingsRevision: store.current().revision }));

  app.post<{ Params: { id: string }; Body: { expectedManifestHash: string; reason: string } }>("/api/attempts/:id/approve", {
    schema: { body: { type: "object", additionalProperties: false, required: ["expectedManifestHash", "reason"],
      properties: { expectedManifestHash: { type: "string", minLength: 64, maxLength: 64 }, reason: { type: "string", minLength: 1, maxLength: 2000 } } } },
  }, async req => applications.approve(req.params.id, { expectedManifestHash: req.body.expectedManifestHash, reason: req.body.reason, settingsRevision: store.current().revision }));
}
