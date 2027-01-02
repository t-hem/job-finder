import { Screenshots } from "./screenshots.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { SettingsStore } from "./store.js";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError, SourceError } from "./errors.js";
import { ResumeTexts } from "./texts.js";
import { AUTO_REASON, Reviews } from "./reviews.js";
import { reviewPolicy } from "./applications.js";
import type { HttpClient } from "./net.js";
import { createApplicationAdapter, resumeUnplacedDetail, type ApplicationAdapter, type FormSession } from "./adapters/application.js";
import { MAX_CAPTURE_AGE_MS, jsonDigest as digest, releaseUpload, resumeFileUpload, resumeUpload } from "./evidence.js";
import { RESUME_LAYOUT, type ResumeFile, type ResumeFiles } from "./resume-pdf.js";
import type { AnswerMore, FileUpload, FormField } from "./adapters/application.js";
import { policyScope } from "./policies.js";
import { assertApplicationEditable } from "./applications.js";
import { enterStage, finishStage } from "./history.js";
import { QuestionBank, type Need } from "./questions.js";
import { formLine, type AnswerTask } from "./answering.js";

export { MAX_CAPTURE_AGE_MS } from "./evidence.js";

export type PreparationOutcome = {
  attemptId: string | null;
  created: boolean;
  /** cancelled: a stale capture was taken again and the page says the posting is gone, so the case was cancelled. */
  state: "draft" | "approved" | "needs_input" | "blocked" | "cancelled";
  /** While an agent answers the form's questions: its stage run. */
  stageRunId?: string;
  code?: string;
  detail?: string;
  manifest?: Record<string, unknown>;
};


/**
 * Prepares an application up to (but never past) human review. It refreshes and verifies
 * the evidence, inspects the form, fills what policy and answers permit, and assembles an
 * immutable attempt manifest. Anything missing or ambiguous blocks or asks for input; it
 * never submits.
 */
/** Bumped when preparing does more (2: screenshots and answer sources; 3: questions revealed while filling). */
const MANIFEST_VERSION = 3;

export class PreparationService {
  private readonly now: () => number;
  constructor(private readonly deps: { store: SettingsStore; db: DatabaseSync; dir: string; http: HttpClient; now?: () => number;
    /** Makes the résumé PDF a site receives; without a browser the plain text is uploaded instead. */ resumeFiles?: ResumeFiles; maxCaptureAgeMs?: number; /** Opened only when an adapter needs the supervised browser; always closed. */ createSession?: () => FormSession;
    /** Starts (or finds) the answering stage for questions scoped to a company or application. Without it they wait for you. */
    answerer?: (input: { applicationId: string; jobSnapshotId: string; task: AnswerTask }) => { stageRunId: string; created: boolean };
    /** Takes the posting again when its capture is missing or older than the freshness window; a posting that is gone cancels the case. Without it a stale capture blocks. */
    refreshCapture?: (applicationId: string) => Promise<{ cancelled: string } | null> }) {
    this.now = deps.now ?? Date.now;
    this.captureAge = deps.maxCaptureAgeMs ?? MAX_CAPTURE_AGE_MS;
  }
  private readonly captureAge: number;

  async prepare(input: { applicationId: string; adapterId: string; adapterOptions?: Record<string, unknown>; formUrl: string;
    answers: Record<string, string>; settingsRevision: number; allowPrivate?: boolean;
    /** False after a cancelled answering stage: its questions go to you rather than a new agent. */
    askAgent?: boolean }): Promise<PreparationOutcome> {
    const { db } = this.deps;
    const application = db.prepare("SELECT a.id,a.job_id,a.selected_resume_id,a.state,j.company,j.title FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?").get(input.applicationId) as Record<string, unknown> | undefined;
    if (!application) throw new AppError("application_missing", "Application not found", 404);
    assertApplicationEditable(db, input.applicationId);
    const latestAttempt = () => db.prepare("SELECT id FROM application_attempts WHERE application_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(input.applicationId)?.["id"] ?? null;
    const startingAttempt = latestAttempt();

    const blocked = (code: string, detail: string): PreparationOutcome => this.#block(input, code, detail);

    // 1. Evidence must exist, be complete, be fresh, and verify.
    const latestSnapshot = () => db.prepare(`SELECT id,purpose,completeness,content_hash,lower(hex(screenshot_hash)) AS screenshot_hash,captured_at FROM job_snapshots
      WHERE job_id=? AND completeness='complete' ORDER BY captured_at DESC, rowid DESC LIMIT 1`).get(String(application["job_id"])) as Record<string, unknown> | undefined;
    const fresh = (row: Record<string, unknown> | undefined) => {
      const at = row ? Date.parse(String(row["captured_at"])) : NaN;
      return Number.isFinite(at) && this.now() - at <= this.captureAge;
    };
    let snapshot = latestSnapshot();
    // A missing or stale capture is taken again first (an error there is the caller's to show);
    // a posting that turns out to be gone has cancelled the case.
    if (!fresh(snapshot) && this.deps.refreshCapture) {
      const refreshed = await this.deps.refreshCapture(input.applicationId);
      if (refreshed) return { attemptId: null, created: false, state: "cancelled", code: "posting_closed", detail: refreshed.cancelled };
      snapshot = latestSnapshot();
    }
    if (!snapshot) return blocked("missing_evidence", "No complete posting capture exists for this job");
    if (!fresh(snapshot)) return blocked("stale_capture", "The posting capture is older than the freshness window; recapture before preparing");
    const resumeId = application["selected_resume_id"] === null ? null : String(application["selected_resume_id"]);
    if (!resumeId) return blocked("missing_resume", "Select a resume version before preparing");
    const resume = db.prepare("SELECT id,lower(hex(text_hash)) AS text_hash FROM resume_versions WHERE id=?").get(resumeId) as Record<string, unknown> | undefined;
    if (!resume) return blocked("missing_resume", "The selected resume version no longer exists");
    let resumeBytes: Buffer;
    try { resumeBytes = Buffer.from(new ResumeTexts(db).read(String(resume["text_hash"])), "utf8"); } // verifies the hash
    catch { return blocked("corrupt_resume", "The selected résumé text is missing or corrupt; workflow remains blocked"); }

    const adapter = createApplicationAdapter(input.adapterId, input.adapterOptions);
    if (!adapter.capabilities.prepare) return this.#handoff(input, adapter, "manual_handoff", "This adapter has no form automation; complete the form manually", snapshot, resumeId);

    // Identical inputs reuse the same draft and never touch the browser twice. Answers are
    // part of the key, so changing them invalidates a prior review rather than silently reusing it.
    const idempotencyKey = this.#idempotencyKey(input, snapshot, resume);
    const existingOutcome = (): PreparationOutcome | null => {
      const existing = db.prepare("SELECT id,state,manifest_json FROM application_attempts WHERE idempotency_key=?").get(idempotencyKey);
      if (!existing) return null;
      if (!["draft", "approved"].includes(String(existing["state"])) || latestAttempt() !== existing["id"])
        throw new AppError("attempt_superseded", "These inputs belong to a superseded attempt; review the current preparation", 409);
      return { attemptId: String(existing["id"]), created: false, state: existing["state"] as "draft" | "approved", manifest: JSON.parse(String(existing["manifest_json"])) };
    };
    const existing = existingOutcome();
    if (existing) return existing;

    const session = this.deps.createSession?.() ?? undefined;
    const context = { http: this.deps.http, allowPrivate: input.allowPrivate === true, session };
    let upload: FileUpload | undefined;
    try {
      let inspection;
      try { inspection = await adapter.inspect(input.formUrl, context); }
      catch (error) { return blocked("form_unavailable", error instanceof Error ? error.message : String(error)); }
      if (inspection.captcha) return this.#handoff(input, adapter, "captcha", "The form presents a CAPTCHA; complete it manually", snapshot, resumeId, inspection.formUrl);
      if (inspection.automationForbidden) return this.#handoff(input, adapter, "forbidden_automation", "Automation is not permitted for this target", snapshot, resumeId, inspection.formUrl);
      // A page read before its form drew (or with none) has nothing to fill: an empty draft is never
      // offered for approval, since sending it would fill nothing.
      if (!inspection.fields.some(field => field.type !== "hidden")) return blocked("form_unavailable", "The form showed no questions when it was read; nothing was filled");

      // Every question the form asks is answered from the bank, by its scope (an answer given
      // for this application by field name wins). New questions are added to the bank. A
      // required one without an answer makes the application wait: on the answering agent
      // first when it is scoped to this company or application, else (or once the agent has
      // declined it) on you. It carries on by itself once answered.
      let host = "";
      try { host = new URL(inspection.finalUrl || inspection.formUrl).host; } catch { /* recorded without a host */ }
      const bank = new QuestionBank(db, this.now);
      const target = { applicationId: String(application["id"]), company: String(application["company"] ?? ""), title: String(application["title"] ?? "") };
      const seenIn = { adapterId: adapter.id, host, applicationId: String(application["id"]) };
      const resolved = bank.resolve(inspection.fields, input.answers, seenIn, target);
      /**
       * Makes the application wait for required questions without an answer: on the answering
       * agent for ones scoped to this company or application, else on you (the Answers page).
       * `extra` goes into the handoff (for questions found while filling: what the page showed).
       */
      const waitFor = (unanswered: Need[], fields: FormField[], answers: Record<string, string>, extra: Record<string, unknown> = {}, lead = ""): PreparationOutcome | null => {
        const needed = unanswered.filter(question => question.required);
        const scoped = (need: Need) => need.scope !== "everywhere" && need.scopeKey !== null && need.declined === null;
        if (needed.some(scoped)) {
          let why = "No answering agent is set up";
          if (input.askAgent !== false && this.deps.answerer) {
            // Optional scoped questions ride along (a cover note, say), but never start a stage.
            const asked = unanswered.filter(scoped);
            const askedFields = new Set(asked.map(need => need.field));
            const task: AnswerTask = { target,
              questions: asked.map(need => { const question = bank.get(need.questionId)!; return { questionId: need.questionId, field: need.field, question: need.question,
                answerType: question.answerType, options: question.options, scope: need.scope as "company" | "application", scopeKey: need.scopeKey!, required: need.required }; }),
              form: fields.map(field => formLine(field, answers[field.name], askedFields.has(field.name))),
              prepare: { adapterId: adapter.id, formUrl: input.formUrl, answers: input.answers, ...(input.adapterOptions ? { adapterOptions: input.adapterOptions } : {}) } };
            try {
              const started = this.deps.answerer({ applicationId: String(application["id"]), jobSnapshotId: String(snapshot["id"]), task });
              return this.#waitForAgent(input, started.stageRunId, asked.length);
            } catch (error) { why = `The answering agent could not start: ${error instanceof Error ? error.message : String(error)}`; }
          } else if (input.askAgent === false) why = "The answering stage was cancelled";
          for (const need of needed.filter(scoped)) {
            bank.decline(need.questionId, { scopeKey: need.scopeKey!, reason: why, by: "system" });
            need.declined = why;
          }
        }
        if (!needed.length) return null;
        return this.#recordNeedsInput(input, adapter, "unanswered_questions",
          `${lead}${needed.length} question(s) need an answer in the answer bank: ${needed.map(question => question.question).join("; ")}`.slice(0, 500),
          { snapshotId: snapshot["id"], resumeVersionId: resumeId, formUrl: inspection.formUrl, questionIds: needed.map(question => question.questionId),
            needs: needed.map(need => ({ questionId: need.questionId, scope: need.scope, scopeKey: need.scopeKey })), ...extra });
      };
      const waiting = waitFor(resolved.unanswered, inspection.fields, resolved.answers);
      if (waiting) return waiting;

      let resumeFile: ResumeFile | null = null;
      if (this.deps.resumeFiles?.available) {
        try { resumeFile = await this.deps.resumeFiles.forResume(resumeId); }
        catch (error) { return blocked("resume_render_failed", `The PDF résumé could not be made: ${error instanceof Error ? error.message : String(error)}`); }
      }
      upload = resumeFile ? resumeFileUpload(this.deps.dir, resumeFile) : resumeUpload(db, this.deps.dir, String(application["id"]), String(resume["text_hash"]), resumeBytes);
      // Questions an answer reveals while filling are answered from the bank the same way.
      const fields = [...inspection.fields], answers = { ...resolved.answers }, sources = { ...resolved.sources };
      const revealed: Need[] = [];
      const answerMore: AnswerMore = more => {
        const found = bank.resolve(more, input.answers, seenIn, target);
        fields.push(...more); Object.assign(answers, found.answers); Object.assign(sources, found.sources); revealed.push(...found.unanswered);
        return { answers: found.answers, unanswered: found.unanswered.filter(need => need.required).map(need => need.field) };
      };
      let prepared: Awaited<ReturnType<typeof adapter.prepare>>;
      try { prepared = await adapter.prepare({ inspection, answers: resolved.answers, resume: upload, answerMore }, context); }
      catch (error) {
        // The form refused an answer (no such option, no matching suggestion): it waits on you with
        // why, like any other block, rather than failing where nothing shows it (a continue after
        // new answers had already closed its handoff). A passing failure is still thrown, to retry.
        if (error instanceof SourceError && !error.retryable) return blocked(error.code, error.message);
        throw error;
      }
      if (prepared.resumeUnplaced?.length) return blocked("resume_unplaced", resumeUnplacedDetail(prepared.resumeUnplaced));
      if (prepared.missing.length) return blocked("unsupported_required_fields", `Required fields could not be filled: ${prepared.missing.join(", ")}`);
      if (prepared.unanswered?.length) {
        // Not ready: the page as it was is kept with the handoff, and the form is filled again
        // (with new screenshots) once the new questions are answered.
        const shots = (prepared.screenshots ?? []).map(image => new Screenshots(db, this.now).put(image));
        const labels = (prepared.discovered ?? []).filter(field => prepared.unanswered!.includes(field.name)).map(field => field.label || field.name);
        const waited = waitFor(revealed, fields, answers, { foundWhileFilling: { at: new Date(this.now()).toISOString(), questions: labels, formScreenshots: shots,
          filled: prepared.filled, fields, answerSources: sources, uploads: prepared.uploads.map(({ localPath: _localPath, ...file }) => file) } }, `A new question appeared while filling the form (${labels.join("; ")}). `);
        if (waited) return waited;
        return blocked("unsupported_required_fields", `Required fields could not be filled: ${prepared.unanswered.join(", ")}`);
      }

      const manifest: Record<string, unknown> = {
        applicationId: application["id"], jobId: application["job_id"],
        snapshotId: snapshot["id"], snapshotContentHash: snapshot["content_hash"], snapshotCapturedAt: snapshot["captured_at"],
        snapshotScreenshotHash: snapshot["screenshot_hash"] ?? null,
        resumeVersionId: resumeId, resumeTextHash: resume["text_hash"], resumeBytes: resumeBytes.byteLength,
        // The file uploaded, when it is the PDF made from that text; the send uploads these same bytes.
        resumeFile: resumeFile ? { hash: resumeFile.hash, filename: resumeFile.filename, mimeType: resumeFile.mimeType, bytes: resumeFile.bytes.byteLength } : null,
        settingsRevision: input.settingsRevision, adapterId: adapter.id, adapterVersion: adapter.version,
        formUrl: inspection.formUrl, finalUrl: inspection.finalUrl, fields,
        // Questions an earlier answer revealed while filling.
        revealedQuestions: (prepared.discovered ?? []).map(field => field.name),
        // Everything given for this application, plus the bank's answers for the form's fields.
        filled: prepared.filled, answers: { ...input.answers, ...answers }, answerSources: sources,
        // The filled page as it looked, stored as screenshots and referred to by hash.
        formScreenshots: (prepared.screenshots ?? []).map(image => new Screenshots(db, this.now).put(image)),
        // What was uploaded, not where the temporary copy lived (it is deleted after the session).
        uploads: prepared.uploads.map(({ localPath: _localPath, ...upload }) => upload),
        preparedAt: new Date(this.now()).toISOString(), status: "draft",
      };
      const manifestHash = digest(manifest);

      return transaction(this.deps.db, () => {
        const current = assertApplicationEditable(db, input.applicationId);
        const latestSnapshot = db.prepare("SELECT id FROM job_snapshots WHERE job_id=? AND completeness='complete' ORDER BY captured_at DESC,rowid DESC LIMIT 1").get(String(application["job_id"]));
        if (current["selected_resume_id"] !== resumeId || this.deps.store.current().revision !== input.settingsRevision || latestSnapshot?.["id"] !== snapshot["id"])
          throw new AppError("preparation_changed", "Resume, posting evidence or settings changed while preparing; prepare again", 409);
        const concurrent = existingOutcome();
        if (concurrent) return concurrent;
        if (latestAttempt() !== startingAttempt)
          throw new AppError("preparation_changed", "Another preparation finished first; review that attempt before preparing again", 409);
        const policyId = this.#policy(adapter.id, inspection.formUrl);
        const attemptId = randomUUID();
        const time = new Date(this.now()).toISOString();
        db.prepare(`INSERT INTO application_attempts(id,application_id,idempotency_key,adapter_id,state,snapshot_id,resume_id,settings_revision,policy_id,manifest_json,preflight_at,created_at)
          VALUES(?,?,?,?,'draft',?,?,?,?,?,?,?)`).run(attemptId, String(application["id"]), idempotencyKey, adapter.id, String(snapshot["id"]), resumeId,
          input.settingsRevision, policyId, JSON.stringify({ ...manifest, manifestHash }), time, time);
        // Different evidence or answers supersede a prior approval; it can never carry over to a send.
        // An older draft waiting for approval is replaced too: only the newest fill can be approved.
        db.prepare("UPDATE application_attempts SET state='cancelled' WHERE application_id=? AND state='draft' AND id<>?").run(String(application["id"]), attemptId);
        const superseded = db.prepare("UPDATE application_attempts SET state='cancelled' WHERE application_id=? AND state='approved'").run(String(application["id"]));
        if (Number(superseded.changes) > 0) event(db, "application.approval_invalidated", "application", String(application["id"]), { byAttemptId: attemptId, manifestHash }, this.now());
        db.prepare("UPDATE applications SET state='review_required',block_reason=NULL,updated_at=? WHERE id=? AND state IN('discovered','captured','screened','preparing','needs_input','review_required','approved')")
          .run(time, String(application["id"]));
        event(db, "application.prepared", "application", String(application["id"]), { attemptId, manifestHash, adapterId: adapter.id }, this.now());
        finishStage(db, { applicationId: String(application["id"]), producedBy: `${adapter.id} adapter`, outcome: "done", result: `Form filled (${prepared.filled.length} field(s))`,
          resultData: { attemptId, manifestHash, formUrl: inspection.formUrl }, at: this.now() });
        enterStage(db, { applicationId: String(application["id"]), stage: "approve", by: `${adapter.id} adapter`, at: this.now() });
        // With this application's review set to auto, the prepared attempt is approved now and
        // the approval recorded as automatic; sending still checks the site's own policy.
        const settings = this.deps.store.current().value;
        if (settings.mode !== "review" && reviewPolicy(db, settings, String(application["id"]), "application") === "auto") {
          db.prepare("UPDATE application_attempts SET state='approved' WHERE id=?").run(attemptId);
          db.prepare("UPDATE applications SET state='approved',updated_at=? WHERE id=?").run(time, String(application["id"]));
          db.prepare(`INSERT INTO review_decisions(id,subject_type,subject_id,subject_version,decision,reason,before_json,after_json,settings_revision,created_at)
            VALUES(?,?,?,?,'approve',?,?,?,?,?)`).run(randomUUID(), "application-attempt", attemptId, manifestHash, AUTO_REASON,
            JSON.stringify({ state: "draft" }), JSON.stringify({ state: "approved" }), input.settingsRevision, time);
          event(db, "review.auto_approved", "application", String(application["id"]), { subjectType: "application-attempt", subjectId: attemptId }, this.now());
          finishStage(db, { applicationId: String(application["id"]), stage: "approve", producedBy: "auto", outcome: "approved", result: AUTO_REASON, resultData: { attemptId, manifestHash }, at: this.now() });
          enterStage(db, { applicationId: String(application["id"]), stage: "ready_to_send", by: "auto", at: this.now() });
          return { attemptId, created: true, state: "approved", manifest: { ...manifest, manifestHash } };
        }
        return { attemptId, created: true, state: "draft", manifest: { ...manifest, manifestHash } };
      });
    } finally {
      // The supervised browser session never outlives one preparation.
      await session?.close().catch(() => undefined);
      releaseUpload(upload);
    }
  }

  #idempotencyKey(input: { applicationId: string; adapterId: string; formUrl: string; answers: Record<string, string>; settingsRevision: number; adapterOptions?: Record<string, unknown> },
    snapshot: Record<string, unknown>, resume: Record<string, unknown>): string {
    const answersHash = digest(Object.keys(input.answers).sort().map(key => [key, input.answers[key]]));
    // Adapter options change what the adapter does, so they are part of the inputs too.
    return digest({ applicationId: input.applicationId, snapshotId: snapshot["id"], resumeId: resume["id"], snapshot: snapshot["content_hash"], resume: resume["text_hash"],
      settingsRevision: input.settingsRevision, adapterId: input.adapterId, formUrl: input.formUrl, answersHash,
      // A changed answer in the bank must not reuse a draft filled from the old one.
      answerBank: new QuestionBank(this.deps.db).revision(),
      adapterOptionsHash: digest(input.adapterOptions ?? null),
      // A new résumé layout (or PDF output being switched on) is a new file, so a new draft.
      resumeLayout: this.deps.resumeFiles?.available ? RESUME_LAYOUT : "text",
      // What a draft records: a draft made before it kept screenshots and answer sources is redone.
      manifestVersion: MANIFEST_VERSION });
  }

  /** A handoff is a durable inbox item, not an alert: resume, answers and URL included. */
  #handoff(input: { applicationId: string; formUrl: string; answers: Record<string, string>; settingsRevision: number; adapterOptions?: Record<string, unknown> },
    adapter: ApplicationAdapter, code: string, detail: string, snapshot: Record<string, unknown>, resumeId: string, formUrl = input.formUrl): PreparationOutcome {
    return this.#recordNeedsInput(input, adapter, code, detail, { snapshotId: snapshot["id"], resumeVersionId: resumeId, formUrl });
  }

  /** The application waits on its answering stage; continueAfterAnswering prepares it again after. */
  #waitForAgent(input: { applicationId: string }, stageRunId: string, count: number): PreparationOutcome {
    const code = "answering_questions", detail = `The answering agent is answering ${count} question(s) for this form`;
    const time = new Date(this.now()).toISOString();
    transaction(this.deps.db, () => {
      this.deps.db.prepare("UPDATE applications SET state='needs_input',block_reason=?,updated_at=? WHERE id=? AND state IN('discovered','captured','screened','preparing','needs_input','review_required')")
        .run(`${code}: ${detail}`, time, input.applicationId);
      event(this.deps.db, "application.answering", "application", input.applicationId, { stageRunId, questions: count }, this.now());
    });
    return { attemptId: null, created: false, state: "needs_input", code, detail, stageRunId };
  }

  #block(input: { applicationId: string; settingsRevision: number }, code: string, detail: string): PreparationOutcome {
    const time = new Date(this.now()).toISOString();
    transaction(this.deps.db, () => {
      this.deps.db.prepare("UPDATE applications SET state='needs_input',block_reason=?,updated_at=? WHERE id=? AND state IN('discovered','captured','screened','preparing','needs_input','review_required')")
        .run(`${code}: ${detail}`.slice(0, 500), time, input.applicationId);
      event(this.deps.db, "application.blocked", "application", input.applicationId, { code, detail }, this.now());
    });
    return { attemptId: null, created: false, state: "blocked", code, detail };
  }

  #recordNeedsInput(input: { applicationId: string; formUrl: string; answers: Record<string, string>; settingsRevision: number; adapterOptions?: Record<string, unknown> },
    adapter: ApplicationAdapter, code: string, detail: string, context: Record<string, unknown>): PreparationOutcome {
    const db = this.deps.db;
    const reviews = new Reviews(db, this.now);
    const time = new Date(this.now()).toISOString();
    const markNeedsInput = (): void => {
      db.prepare("UPDATE applications SET state='needs_input',block_reason=?,updated_at=? WHERE id=? AND state IN('discovered','captured','screened','preparing','needs_input','review_required')")
        .run(`${code}: ${detail}`.slice(0, 500), time, input.applicationId);
    };
    const subjectVersion = `${code}:${context["snapshotId"]}`;
    // Hitting the same block again (a retry against the same CAPTCHA) keeps the one inbox item.
    if (reviews.openItem("application-handoff", input.applicationId, subjectVersion)) {
      transaction(db, markNeedsInput);
      return { attemptId: null, created: false, state: "needs_input", code, detail };
    }
    // The inbox item, the application's state and its stage commit together.
    transaction(db, () => {
      markNeedsInput();
      enterStage(db, { applicationId: input.applicationId, stage: "needs_input", by: `${adapter.id} adapter`, detail: `${code}: ${detail}`.slice(0, 500), at: this.now() });
      reviews.open({ applicationId: input.applicationId, subjectType: "application-handoff", subjectId: input.applicationId, subjectVersion,
        title: `${adapter.id}: ${code}`, detail,
        // Everything needed to prepare this application again once you have done your part.
        context: { ...context, code, formUrl: context["formUrl"] ?? input.formUrl, answers: input.answers, adapterId: adapter.id, adapterVersion: adapter.version,
          adapterOptions: input.adapterOptions ?? null },
        settingsRevision: input.settingsRevision });
      event(db, "application.needs_input", "application", input.applicationId, { code }, this.now());
    });
    return { attemptId: null, created: true, state: "needs_input", code, detail };
  }

  #policy(adapterId: string, formUrl: string): string {
    const scopeKey = policyScope(adapterId, formUrl);
    const existing = this.deps.db.prepare("SELECT id FROM source_policies WHERE scope_key=? ORDER BY revision DESC LIMIT 1").get(scopeKey) as Record<string, unknown> | undefined;
    if (existing) return String(existing["id"]);
    const id = randomUUID();
    this.deps.db.prepare(`INSERT INTO source_policies(id,scope_key,revision,adapter_id,site_url,terms_url,reviewed_at,capabilities_json,restrictions_json,created_at)
      VALUES(?,?,1,?,?,NULL,NULL,?,?,?)`).run(id, scopeKey, adapterId, formUrl,
      // Sending is allowed on a new site: each send still needs the mode (and, in review mode, your
      // approval and the Send button), and anything that goes wrong becomes an error. Stop it per site on the Sources page.
      JSON.stringify({ prepare: true, fill: true, upload: true, submit: true }),
      JSON.stringify({ notes: "Sending allowed by default for a new site" }), new Date(this.now()).toISOString());
    return id;
  }
}
