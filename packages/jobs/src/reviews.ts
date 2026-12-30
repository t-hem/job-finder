import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError } from "./errors.js";

export type ReviewInput = { applicationId?: string | null; stageRunId?: string | null;
  subjectType: string; subjectId: string; subjectVersion: string; title: string; detail: string; context: unknown; settingsRevision: number };
export type Decision = "approve" | "deny" | "request_changes";
/** The reason recorded for an approval made by a review policy set to `auto`. */
export const AUTO_REASON = "Auto-approved: this review is set to auto";
export const LAZY_REASON = "Lazy pass: approved in bulk without individual review";

/**
 * Review items and decisions. An item is something waiting for you; a decision is what was
 * decided about a subject, by you or by an `auto` policy, and is kept forever either way.
 */
/** Attention items that are done, not decided. */
const NOT_DECISIONS = ["application-handoff", "submission-reconcile"];

export class Reviews {
  constructor(readonly db: DatabaseSync, private readonly now: () => number = Date.now) {}

  /** Workflow-only entry point. No public API lets a client invent an approvable subject. */
  open(input: ReviewInput): string {
    return transaction(this.db, () => {
      const existing = this.openItem(input.subjectType, input.subjectId, input.subjectVersion);
      if (existing) return existing.id;
      const id = randomUUID(), time = new Date(this.now()).toISOString();
      // One open item per subject: a newer version supersedes the older one.
      for (const item of this.db.prepare("SELECT id FROM attention_items WHERE subject_type=? AND subject_id=? AND state='open'").all(input.subjectType, input.subjectId))
        this.db.prepare("UPDATE attention_items SET state='superseded',version=version+1,updated_at=? WHERE id=?").run(time, String(item["id"]));
      this.db.prepare(`INSERT INTO attention_items(id,application_id,stage_run_id,subject_type,subject_id,subject_version,title,detail,context_json,settings_revision,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.applicationId ?? null, input.stageRunId ?? null, input.subjectType, input.subjectId,
          input.subjectVersion, input.title, input.detail, JSON.stringify(input.context), input.settingsRevision, time, time);
      event(this.db, "review.requested", "attention", id, { applicationId: input.applicationId ?? null, subjectType: input.subjectType, subjectVersion: input.subjectVersion }, this.now());
      if (input.applicationId) this.#touch(input.applicationId, time);
      return id;
    });
  }

  /** The open item for this exact subject version, so a workflow can avoid raising it twice. */
  openItem(subjectType: string, subjectId: string, subjectVersion?: string): { id: string } | null {
    const row = subjectVersion === undefined
      ? this.db.prepare("SELECT id FROM attention_items WHERE subject_type=? AND subject_id=? AND state='open' LIMIT 1").get(subjectType, subjectId)
      : this.db.prepare("SELECT id FROM attention_items WHERE subject_type=? AND subject_id=? AND subject_version=? AND state='open' LIMIT 1").get(subjectType, subjectId, subjectVersion);
    return row ? { id: String(row["id"]) } : null;
  }

  get(id: string): Record<string, unknown> | null {
    return (this.db.prepare("SELECT * FROM attention_items WHERE id=?").get(id) as Record<string, unknown> | undefined) ?? null;
  }

  decide(id: string, input: { expectedVersion: number; expectedSettingsRevision: number; decision: Decision; reason: string }): { decisionId: string; item: Record<string, unknown> } {
    return transaction(this.db, () => {
      const row = this.get(id);
      if (!row) throw new AppError("review_missing", "Review item not found", 404);
      // Only a decision can be approved or denied. A handoff is closed by doing it (Mark resolved),
      // an unconfirmed send by recording its outcome.
      if (NOT_DECISIONS.includes(String(row["subject_type"])))
        throw new AppError("not_a_decision", "This item is not a decision: do what it asks (solve it and mark it resolved, or record the send's outcome)", 409);
      const current = Number(this.db.prepare("SELECT max(revision) AS revision FROM settings_revisions").get()!["revision"]);
      // The client must have seen the current settings and item version (a stale page refreshes
      // and retries); an item opened under older settings stays decidable.
      if (row["state"] !== "open" || row["version"] !== input.expectedVersion || current !== input.expectedSettingsRevision)
        throw new AppError("review_conflict", "This review changed or was already decided; refresh and try again", 409);
      const time = new Date(this.now()).toISOString();
      const decisionId = this.#record(String(row["subject_type"]), String(row["subject_id"]), String(row["subject_version"]), input.decision, input.reason,
        JSON.parse(String(row["context_json"])), current, time);
      this.db.prepare("UPDATE attention_items SET state='resolved',version=version+1,decision_id=?,updated_at=? WHERE id=?").run(decisionId, time, id);
      event(this.db, "review.decided", "attention", id, { decisionId, decision: input.decision, applicationId: row["application_id"] ?? null }, this.now());
      if (row["application_id"]) this.#touch(String(row["application_id"]), time);
      return { decisionId, item: { ...row, state: "resolved" } };
    });
  }

  /** Closes an open item that needs no decision any more (its stage was redone or cancelled). */
  resolve(id: string, note: string): void {
    transaction(this.db, () => {
      const time = new Date(this.now()).toISOString();
      if (Number(this.db.prepare("UPDATE attention_items SET state='resolved',version=version+1,updated_at=? WHERE id=? AND state='open'").run(time, id).changes))
        event(this.db, "review.closed", "attention", id, { note }, this.now());
    });
  }

  /** An approval made by policy rather than by you; recorded like any other decision. */
  approveAutomatically(subject: { applicationId: string; subjectType: string; subjectId: string; subjectVersion: string; context: unknown; settingsRevision: number }): string {
    return transaction(this.db, () => {
      const time = new Date(this.now()).toISOString();
      const decisionId = this.#record(subject.subjectType, subject.subjectId, subject.subjectVersion, "approve", AUTO_REASON, subject.context, subject.settingsRevision, time);
      event(this.db, "review.auto_approved", "application", subject.applicationId, { decisionId, subjectType: subject.subjectType, subjectId: subject.subjectId }, this.now());
      return decisionId;
    });
  }

  #record(subjectType: string, subjectId: string, subjectVersion: string, decision: Decision, reason: string, before: unknown, revision: number, time: string): string {
    const decisionId = randomUUID();
    this.db.prepare(`INSERT INTO review_decisions(id,subject_type,subject_id,subject_version,decision,reason,before_json,after_json,settings_revision,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(decisionId, subjectType, subjectId, subjectVersion, decision, reason,
        JSON.stringify(before ?? {}), JSON.stringify({ decision, reason }), revision, time);
    return decisionId;
  }

  #touch(applicationId: string, time: string): void {
    this.db.prepare("UPDATE applications SET updated_at=? WHERE id=?").run(time, applicationId);
  }
}
