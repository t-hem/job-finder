import { randomUUID } from "node:crypto";
import { jsonDigest as digest } from "./evidence.js";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import type { ReviewPolicy, Settings } from "./settings.js";
import { event } from "./events.js";
import { AppError } from "./errors.js";
import { enterStage, finishStage, receiptArtifact } from "./history.js";
import { Receipts, hashKey } from "./texts.js";
import { hexKeys } from "./screenshots.js";
import { LAZY_REASON } from "./reviews.js";
import { withdrawnFromResume } from "./resume.js";

/** Stable hash of any JSON value; used to detect a changed manifest or reviewed field. */

/** The fields whose change invalidates a prior review; anything here must be re-reviewed. */
const REVIEWED_FIELDS = ["snapshotContentHash", "resumeTextHash", "settingsRevision", "adapterId", "adapterVersion", "formUrl", "answers", "filled", "uploads"] as const;
export type HandoffContext = { applicationId: string; adapterId?: string; formUrl: string; answers: Record<string, string>; snapshotId?: string; resumeVersionId?: string; code?: string;
  /** For `unanswered_questions`: the answer-bank questions it is waiting on. */ questionIds?: number[];
  /** The adapter options the application was prepared with. */ adapterOptions?: Record<string, unknown> | null };

/** Editing a completed application or an unresolved send can authorize a duplicate. */
export function assertApplicationEditable(db: DatabaseSync, id: string): Record<string, unknown> {
  const application = db.prepare("SELECT * FROM applications WHERE id=?").get(id);
  if (!application) throw new AppError("application_missing", "Application not found", 404);
  if (["submitted", "rejected", "submission_unknown"].includes(String(application["state"])) ||
      db.prepare("SELECT 1 FROM application_attempts WHERE application_id=? AND state IN('submitting','unknown','submitted') LIMIT 1").get(id)) {
    throw new AppError("application_locked", "This application has a completed or unresolved send; reconcile its outcome before changing it", 409);
  }
  return application;
}

/**
 * Approval, review packages and operator reconciliation. An approval is bound to one
 * attempt's manifest hash, and preparing anything with different evidence or answers
 * cancels it, so a stale approval can never carry over to a send.
 */
export class Applications {
  private readonly now: () => number;
  constructor(private readonly deps: { db: DatabaseSync; now?: () => number }) { this.now = deps.now ?? Date.now; }

  #attempt(attemptId: string): Record<string, unknown> {
    const attempt = this.deps.db.prepare("SELECT * FROM application_attempts WHERE id=?").get(attemptId) as Record<string, unknown> | undefined;
    if (!attempt) throw new AppError("attempt_missing", "Application attempt not found", 404);
    return attempt;
  }

  approve(attemptId: string, input: { expectedManifestHash: string; reason: string; settingsRevision: number }): { attemptId: string; state: string; manifestHash: string } {
    const db = this.deps.db, attempt = this.#attempt(attemptId);
    const manifest = JSON.parse(String(attempt["manifest_json"])) as Record<string, unknown>;
    const manifestHash = String(manifest["manifestHash"] ?? "");
    if (input.expectedManifestHash !== manifestHash)
      throw new AppError("manifest_changed", "The prepared manifest no longer matches the reviewed one; review the current package before approving", 409);
    if (attempt["state"] !== "draft")
      throw new AppError("attempt_not_reviewable", `Attempt is ${String(attempt["state"])}; only a draft can be approved`, 409);
    const time = new Date(this.now()).toISOString();
    return transaction(db, () => {
      const application = assertApplicationEditable(db, String(attempt["application_id"]));
      const latest = db.prepare("SELECT id FROM application_attempts WHERE application_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(String(attempt["application_id"]));
      if (latest?.["id"] !== attemptId || application["selected_resume_id"] !== attempt["resume_id"])
        throw new AppError("attempt_superseded", "Review a new preparation using the currently selected resume", 409);
      db.prepare("UPDATE application_attempts SET state='approved' WHERE id=? AND state='draft'").run(attemptId);
      db.prepare("UPDATE applications SET state='approved', block_reason=NULL, updated_at=? WHERE id=?").run(time, String(attempt["application_id"]));
      const by = input.reason === LAZY_REASON ? "lazy pass" : "you";
      finishStage(db, { applicationId: String(attempt["application_id"]), stage: "approve", producedBy: by, outcome: "approved", result: input.reason, resultData: { attemptId, manifestHash }, at: this.now() });
      enterStage(db, { applicationId: String(attempt["application_id"]), stage: "ready_to_send", by, at: this.now() });
      db.prepare(`INSERT INTO review_decisions(id,subject_type,subject_id,subject_version,decision,reason,before_json,after_json,settings_revision,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), "application-attempt", attemptId, manifestHash, "approve", input.reason,
        JSON.stringify({ state: "draft" }), JSON.stringify({ state: "approved" }), input.settingsRevision, time);
      event(db, "application.approved", "application", String(attempt["application_id"]), { attemptId, manifestHash }, this.now());
      return { attemptId, state: "approved", manifestHash };
    });
  }

  /**
   * Choosing which resume an application uses is an ordinary operator act. The resume must
   * have been built for a capture of this same job, so a resume can never be crossed over
   * between postings by mistake.
   */
  selectResume(applicationId: string, resumeVersionId: string, by = "you"): { applicationId: string; resumeVersionId: string } {
    const db = this.deps.db;
    const application = db.prepare("SELECT id,job_id FROM applications WHERE id=?").get(applicationId) as Record<string, unknown> | undefined;
    if (!application) throw new AppError("application_missing", "Application not found", 404);
    const resume = db.prepare("SELECT id,job_snapshot_id FROM resume_versions WHERE id=?").get(resumeVersionId) as Record<string, unknown> | undefined;
    if (!resume) throw new AppError("resume_missing", "Resume version not found", 404);
    const snapshot = db.prepare("SELECT job_id FROM job_snapshots WHERE id=?").get(String(resume["job_snapshot_id"])) as Record<string, unknown> | undefined;
    if (!snapshot || String(snapshot["job_id"]) !== String(application["job_id"]))
      throw new AppError("resume_mismatch", "That resume was built for a different posting", 409);
    const withdrawn = withdrawnFromResume(db, resumeVersionId);
    if (withdrawn.length) throw new AppError("resume_withdrawn", `That résumé uses bullets since withdrawn from your library (${withdrawn.join(", ")}); tailor again`, 409);
    const time = new Date(this.now()).toISOString();
    transaction(db, () => {
      const current = assertApplicationEditable(db, applicationId);
      if (current["selected_resume_id"] !== resumeVersionId) {
        const cancelled = db.prepare("UPDATE application_attempts SET state='cancelled' WHERE application_id=? AND state IN('draft','approved')").run(applicationId);
        if (Number(cancelled.changes)) {
          db.prepare("UPDATE applications SET state='review_required' WHERE id=?").run(applicationId);
          event(db, "application.approval_invalidated", "application", applicationId, { reason: "resume_changed", resumeVersionId }, this.now());
        }
      }
      const changed = current["selected_resume_id"] !== resumeVersionId;
      db.prepare("UPDATE applications SET selected_resume_id=?, updated_at=? WHERE id=?").run(resumeVersionId, time, applicationId);
      // A failed automatic preparation is tried again with the new selection.
      if (changed) db.prepare("UPDATE applications SET block_reason=NULL WHERE id=? AND block_reason LIKE 'prepare_failed:%'").run(applicationId);
      event(db, "application.resume_selected", "application", applicationId, { resumeVersionId, by }, this.now());
      if (changed) enterStage(db, { applicationId, stage: "ready_to_prepare", by, detail: `Résumé ${resumeVersionId} selected`, at: this.now() });
    });
    return { applicationId, resumeVersionId };
  }

  /**
   * This application's own review policies. A kind left out (or null) follows the global
   * setting again. Changing them is recorded in the application's history.
   */
  setReviewOverrides(applicationId: string, overrides: Partial<Record<keyof Settings["reviews"], ReviewPolicy | null>>): Partial<Settings["reviews"]> {
    const db = this.deps.db;
    return transaction(db, () => {
      const row = db.prepare("SELECT review_overrides_json FROM applications WHERE id=?").get(applicationId) as Record<string, unknown> | undefined;
      if (!row) throw new AppError("application_missing", "Application not found", 404);
      const next = { ...(JSON.parse(String(row["review_overrides_json"])) as Partial<Settings["reviews"]>) };
      for (const [kind, policy] of Object.entries(overrides) as [keyof Settings["reviews"], ReviewPolicy | null][]) {
        if (policy === null) delete next[kind]; else next[kind] = policy;
      }
      db.prepare("UPDATE applications SET review_overrides_json=?, updated_at=? WHERE id=?").run(JSON.stringify(next), new Date(this.now()).toISOString(), applicationId);
      event(db, "application.review_policy_changed", "application", applicationId, { overrides: next }, this.now());
      return next;
    });
  }

  /** An operator-reported completion is evidence, not an inference: the receipt is stored verbatim. */
  manualCompletion(applicationId: string, input: { detail: string; receiptText?: string; settingsRevision: number }): { attemptId: string; created: boolean } {
    const db = this.deps.db;
    const application = db.prepare("SELECT * FROM applications WHERE id=?").get(applicationId) as Record<string, unknown> | undefined;
    if (!application) throw new AppError("application_missing", "Application not found", 404);
    const snapshot = db.prepare("SELECT id FROM job_snapshots WHERE job_id=? AND completeness='complete' ORDER BY captured_at DESC, rowid DESC LIMIT 1").get(String(application["job_id"])) as Record<string, unknown> | undefined;
    if (!snapshot) throw new AppError("missing_evidence", "Record a complete posting capture before reporting a manual completion", 409);
    const resumeId = application["selected_resume_id"] === null ? null : String(application["selected_resume_id"]);
    if (!resumeId) throw new AppError("missing_resume", "Select a resume version before reporting a manual completion", 409);
    const idempotencyKey = digest({ manual: applicationId, detail: input.detail });
    const existing = db.prepare("SELECT id FROM application_attempts WHERE idempotency_key=?").get(idempotencyKey) as Record<string, unknown> | undefined;
    if (existing) return { attemptId: String(existing["id"]), created: false };
    assertApplicationEditable(db, applicationId);
    const receipt = input.receiptText ? { hash: new Receipts(this.deps.db, this.now).put(input.receiptText) } : null;
    const policyId = this.#manualPolicy();
    const time = new Date(this.now()).toISOString(), attemptId = randomUUID();
    const manifest = { method: "manual", applicationId, detail: input.detail, receiptHash: receipt?.hash ?? null, reportedAt: time, status: "submitted" };
    return transaction(db, () => {
      assertApplicationEditable(db, applicationId);
      db.prepare("UPDATE application_attempts SET state='cancelled' WHERE application_id=? AND state IN('draft','approved')").run(applicationId);
      db.prepare(`INSERT INTO application_attempts(id,application_id,idempotency_key,adapter_id,state,snapshot_id,resume_id,settings_revision,policy_id,manifest_json,preflight_at,send_started_at,finished_at,outcome_json,receipt_hash,created_at)
        VALUES(?,?,?,'manual','submitted',?,?,?,?,?,?,?,?,?,?,?)`).run(attemptId, applicationId, idempotencyKey, String(snapshot["id"]), resumeId, input.settingsRevision, policyId,
        JSON.stringify(manifest), time, time, time, JSON.stringify({ outcome: "submitted", method: "manual", detail: input.detail }), receipt ? hashKey(receipt.hash) : null, time);
      db.prepare("UPDATE applications SET state='submitted', block_reason=NULL, updated_at=? WHERE id=?").run(time, applicationId);
      finishStage(db, { applicationId, producedBy: "you", outcome: "done", result: `Applied by hand: ${input.detail}`, artifacts: receipt ? [receiptArtifact(receipt.hash)] : [], at: this.now() });
      enterStage(db, { applicationId, stage: "submitted", by: "you", detail: input.detail, at: this.now() });
      event(db, "application.manual_completion", "application", applicationId, { attemptId, receiptHash: receipt?.hash ?? null }, this.now());
      return { attemptId, created: true };
    });
  }

  /** Everything the operator needs to review: posting evidence, resume, answers, and what changed. */
  packageOf(applicationId: string): Record<string, unknown> {
    const db = this.deps.db;
    const application = db.prepare("SELECT * FROM applications WHERE id=?").get(applicationId) as Record<string, unknown> | undefined;
    if (!application) throw new AppError("application_missing", "Application not found", 404);
    // The posting link and its source come from the job's alias, not the jobs row.
    const job = db.prepare(`SELECT j.id,j.company,j.title,j.location,j.canonical_url,j.last_seen_at,
      (SELECT a.original_url FROM job_aliases a WHERE a.job_id=j.id ORDER BY a.rowid LIMIT 1) AS original_url,
      (SELECT a.source_id FROM job_aliases a WHERE a.job_id=j.id ORDER BY a.rowid LIMIT 1) AS source_id
      FROM jobs j WHERE j.id=?`).get(String(application["job_id"]));
    const snapshot = db.prepare("SELECT id,purpose,completeness,content_hash,lower(hex(screenshot_hash)) AS screenshot_hash,description_text,fetched_url,final_url,captured_at,failure_detail FROM job_snapshots WHERE job_id=? ORDER BY captured_at DESC, rowid DESC LIMIT 1").get(String(application["job_id"]));
    const resumeRow = application["selected_resume_id"] === null ? undefined : db.prepare("SELECT * FROM resume_versions WHERE id=?").get(String(application["selected_resume_id"])) as Record<string, unknown> | undefined;
    const resume = resumeRow ? hexKeys(resumeRow) : null;
    const stageRun = resume ? db.prepare("SELECT id,stage,state,harness,model,created_at,finished_at FROM stage_runs WHERE id=?").get(String((resume as Record<string, unknown>)["stage_run_id"] ?? "")) ?? null : null;
    const attemptRow = db.prepare("SELECT * FROM application_attempts WHERE application_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(applicationId) as Record<string, unknown> | undefined;
    const attempt = attemptRow ? { ...hexKeys(attemptRow), manifest: JSON.parse(String(attemptRow["manifest_json"])) as Record<string, unknown> } : null;
    const current = attemptRow?.["manifest_json"] ? JSON.parse(String(attemptRow["manifest_json"])) as Record<string, unknown> : null;
    // The approval record lives in review_decisions, so an invalidated approval is still
    // visible and queryable after its attempt is superseded.
    const decision = db.prepare(`SELECT subject_id,subject_version,created_at FROM review_decisions WHERE subject_type='application-attempt'
      AND subject_id IN (SELECT id FROM application_attempts WHERE application_id=?) ORDER BY created_at DESC LIMIT 1`).get(applicationId) as Record<string, unknown> | undefined;
    const approvedRow = decision ? db.prepare("SELECT * FROM application_attempts WHERE id=?").get(String(decision["subject_id"])) as Record<string, unknown> | undefined : undefined;
    const approvedManifest = approvedRow ? JSON.parse(String(approvedRow["manifest_json"])) as Record<string, unknown> : null;
    const approval = decision && approvedManifest
      ? { attemptId: decision["subject_id"], manifestHash: decision["subject_version"], approvedAt: decision["created_at"], reason: "recorded approval",
        current: String(decision["subject_id"]) === String(attemptRow?.["id"]) && attemptRow?.["state"] === "approved" }
      : null;
    // Every resume built for this job's captures, so the operator can choose one.
    const availableResumes = db.prepare(`SELECT r.id,r.phase,r.created_at,r.parent_resume_id,r.stage_run_id,lower(hex(r.text_hash)) AS text_hash
      FROM resume_versions r JOIN job_snapshots s ON s.id=r.job_snapshot_id WHERE s.job_id=? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 50`).all(String(application["job_id"]));
    return {
      application, job: job ?? null, snapshot: snapshot ?? null, resume: resume ?? null, availableResumes, stageRun, attempt, approval,
      changesSinceReview: approvedManifest && current ? this.#changes(approvedManifest, current) : null,
      handoff: this.openHandoff(applicationId),
    };
  }

  openHandoff(applicationId: string, code?: string): HandoffContext | null {
    const row = this.deps.db.prepare(`SELECT id,context_json,title FROM attention_items WHERE subject_type='application-handoff' AND subject_id=? AND state='open'
      ORDER BY created_at DESC LIMIT 1`).get(applicationId) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (code && !String(row["title"]).includes(code)) return null;
    return { ...(JSON.parse(String(row["context_json"])) as HandoffContext), applicationId };
  }

  /** Resolving a block is an operator decision recorded as an event; the caller re-prepares. */
  resolveHandoff(applicationId: string, input: { code?: string; note: string }): { handoffId: string } {
    const db = this.deps.db;
    const row = db.prepare(`SELECT id,context_json FROM attention_items WHERE subject_type='application-handoff' AND subject_id=? AND state='open'
      ORDER BY created_at DESC LIMIT 1`).get(applicationId) as Record<string, unknown> | undefined;
    if (!row) throw new AppError("handoff_missing", "There is no open handoff for this application", 404);
    const time = new Date(this.now()).toISOString();
    const handoffId = String(row["id"]);
    transaction(db, () => {
      db.prepare("UPDATE attention_items SET state='resolved', version=version+1, updated_at=? WHERE id=? AND state='open'").run(time, handoffId);
      db.prepare("UPDATE applications SET updated_at=? WHERE id=?").run(time, applicationId);
      event(db, "application.handoff_resolved", "application", applicationId, { handoffId, code: input.code ?? null, note: input.note }, this.now());
    });
    return { handoffId };
  }

  #changes(reviewed: Record<string, unknown>, current: Record<string, unknown>): { field: string; before: unknown; after: unknown }[] {
    return REVIEWED_FIELDS.filter(field => digest(reviewed[field] ?? null) !== digest(current[field] ?? null))
      .map(field => ({ field, before: reviewed[field] ?? null, after: current[field] ?? null }));
  }

  #manualPolicy(): string {
    const db = this.deps.db;
    const existing = db.prepare("SELECT id FROM source_policies WHERE scope_key='manual:operator' ORDER BY revision DESC LIMIT 1").get() as Record<string, unknown> | undefined;
    if (existing) return String(existing["id"]);
    const id = randomUUID();
    db.prepare(`INSERT INTO source_policies(id,scope_key,revision,adapter_id,site_url,terms_url,reviewed_at,capabilities_json,restrictions_json,created_at)
      VALUES(?,?,1,'manual','manual://operator',NULL,NULL,?,?,?)`).run(id, "manual:operator",
      JSON.stringify({ prepare: false, fill: false, upload: false, submit: false, reconcile: false }),
      JSON.stringify({ submission: "operator-reported only; the service never sends" }), new Date(this.now()).toISOString());
    return id;
  }
}

/** The review policy for one application: its own override, else the global setting. */
export function reviewPolicy(db: DatabaseSync, settings: Settings, applicationId: string, kind: keyof Settings["reviews"]): ReviewPolicy {
  const row = db.prepare("SELECT review_overrides_json FROM applications WHERE id=?").get(applicationId) as Record<string, unknown> | undefined;
  const overrides = row ? JSON.parse(String(row["review_overrides_json"])) as Partial<Settings["reviews"]> : {};
  return overrides[kind] ?? settings.reviews[kind];
}
