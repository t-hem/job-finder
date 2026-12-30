import { htmlToText } from "./html.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError } from "./errors.js";
import { normalizeSalary, screenJob, type Decision, type Reason, type ScreeningResult, type Filters } from "./filtering.js";
import { enterStage } from "./history.js";
import { cancelCodeOf } from "./case-states.js";
import { PAY_READER_VERSION } from "./pay.js";

export type ScreeningRow = {
  id: string; jobId: string; sourceId: string | null; decision: Decision; score: number;
  reasons: Reason[]; actor: string; createdAt: string;
};

/**
 * Append-only screening history plus the operator skip/requeue actions. A decision never
 * invents a value: `needs_review` and `excluded` are distinct, and only a definite
 * mismatch excludes.
 */
export class Screening {
  constructor(readonly db: DatabaseSync, readonly now: () => number = Date.now) {}

  /** The filters configured on the source that produced this job, if any. */
  filtersFor(jobId: string, explicitSourceId?: string | null): { sourceId: string | null; filters: Filters } {
    const row = (explicitSourceId
      ? this.db.prepare("SELECT id,config_json FROM sources WHERE id=?").get(explicitSourceId)
      : this.db.prepare("SELECT s.id,s.config_json FROM sources s JOIN job_aliases a ON a.source_id=s.id WHERE a.job_id=? LIMIT 1").get(jobId)) as Record<string, unknown> | undefined;
    if (!row) return { sourceId: explicitSourceId ?? null, filters: {} };
    const config = JSON.parse(String(row["config_json"])) as { filters?: Filters };
    return { sourceId: String(row["id"]), filters: config.filters ?? {} };
  }

  /** `keepState`: recorded for the history and the reasons shown, without moving the case (the verdict is unchanged). */
  record(input: { jobId: string; sourceId?: string | null; settingsRevision: number; actor: string; keepState?: boolean } & ScreeningResult): string {
    const decisionId = randomUUID();
    const time = new Date(this.now()).toISOString();
    return transaction(this.db, () => {
      const job = this.db.prepare("SELECT id FROM jobs WHERE id=?").get(input.jobId);
      if (!job) throw new AppError("job_missing", "Job not found", 404);
      // Your own decision (a skip, or putting a job back) stands: a later automatic pass is
      // recorded for the history but does not overrule it.
      // A posting found closed is not brought back by screening either.
      const decisive = input.actor === "operator" || input.actor === "posting-check";
      const overruled = !decisive && this.db.prepare("SELECT 1 FROM screening_decisions WHERE job_id=? AND actor IN('operator','posting-check') LIMIT 1").get(input.jobId) !== undefined;
      this.db.prepare(`INSERT INTO screening_decisions(id,job_id,source_id,settings_revision,decision,score,reasons_json,actor,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(decisionId, input.jobId, input.sourceId ?? null, input.settingsRevision,
        input.decision, input.score, JSON.stringify(input.reasons), input.actor, time);
      if (!overruled && !input.keepState) this.#applyState(input.jobId, input.decision, input.reasons, time, decisive);
      event(this.db, "screening.decided", "job", input.jobId, { decision: input.decision, actor: input.actor, score: input.score }, this.now());
      return decisionId;
    });
  }

  #applyState(jobId: string, decision: Decision, reasons: Reason[], time: string, byYou = false): void {
    // Excluded by screening, or cancelled (by you, as a duplicate, or because the posting closed).
    const state = decision === "eligible" ? "screened" : decision === "excluded" ? "excluded" : decision === "skipped" ? "cancelled" : null;
    const block = decision === "needs_review" ? (reasons.find(reason => reason.code.endsWith("unknown"))?.detail ?? "Needs review") : null;
    const detail = reasons.map(reason => reason.detail).join("; ").slice(0, 500);
    const code = decision === "excluded" ? "screening" : decision === "skipped" ? cancelCodeOf(reasons[0]?.code) : null;
    const why = decision === "excluded" ? detail || "Excluded by screening" : decision === "skipped" ? reasons[0]?.detail ?? "Cancelled" : null;
    // An automatic pass only moves jobs not yet worked on; your own decision (a cancel, or adding
    // it to the queue) applies at any point short of a send. Sent applications are never reverted.
    const movable = byYou ? ["discovered", "captured", "screened", "held", "board_off", "excluded", "cancelled", "needs_input", "preparing", "review_required", "approved", "error"]
      : ["discovered", "captured", "screened", "held", "excluded", "needs_input"];
    const before = this.db.prepare("SELECT id,state,current_stage FROM applications WHERE job_id=?").get(jobId) as Record<string, unknown> | undefined;
    // A new verdict clears the job's priority; the next rebalance ranks it again.
    this.db.prepare(`UPDATE applications SET state=COALESCE(?,state), block_reason=?, state_code=?, state_reason=?, priority=NULL, priority_json=NULL, updated_at=?
      WHERE job_id=? AND state IN(${movable.map(() => "?").join(",")})`).run(state, block, code, why, time, jobId, ...movable);
    const after = this.db.prepare("SELECT id,state FROM applications WHERE job_id=?").get(jobId) as Record<string, unknown> | undefined;
    if (!after) return;
    // A case brought back from cancelled, however (re-queued, or screened again by you), may have
    // been the listing skipped as the same job as another: that decision no longer holds, so the
    // question is asked again on both listings instead of quietly holding both at send time.
    if (before?.["state"] === "cancelled" && after["state"] !== "cancelled")
      this.db.prepare("UPDATE job_matches SET state='open', decided_at=NULL, decided_by=NULL WHERE state='same' AND ? IN(job_id,other_job_id)").run(jobId);
    // Excluding or cancelling a case is a stage of its own.
    if (decision === "excluded" && after["state"] === "excluded")
      enterStage(this.db, { applicationId: String(after["id"]), stage: "excluded", by: "screening", detail, at: Date.parse(time) });
    if (decision === "skipped" && after["state"] === "cancelled" && before?.["state"] !== "cancelled")
      enterStage(this.db, { applicationId: String(after["id"]), stage: "cancelled", by: code === "posting_closed" ? "posting check" : "you", detail: why ?? undefined, at: Date.parse(time) });
    // Back in the queue after being excluded or cancelled: say so, so the page never shows a stale ending.
    if (decision === "eligible" && after["state"] === "screened" && ["excluded", "cancelled", "board_off"].includes(String(before?.["state"] ?? "")))
      enterStage(this.db, { applicationId: String(after["id"]), stage: "screened", by: byYou ? "you" : "screening",
        detail: byYou ? "Added to the queue by you" : `Back in the queue: ${detail}`.slice(0, 500), at: Date.parse(time) });
  }

  /** Screen from stored data: the latest complete capture, else the source's listing, else nothing invented. */
  screenStored(jobId: string, input: { sourceId?: string | null; settingsRevision: number; actor?: string }): ScreeningResult {
    const { sourceId, result } = this.#evaluateStored(jobId, input.sourceId);
    this.record({ jobId, sourceId, settingsRevision: input.settingsRevision, actor: input.actor ?? "filter", ...result });
    return result;
  }

  #evaluateStored(jobId: string, explicitSourceId?: string | null): { sourceId: string | null; result: ScreeningResult } {
    const job = this.db.prepare(`SELECT j.title,j.location,j.normalized_json FROM jobs j WHERE j.id=?`).get(jobId) as Record<string, unknown> | undefined;
    if (!job) throw new AppError("job_missing", "Job not found", 404);
    // Only a complete capture: a partial one's cut-off text could fail a keyword the posting has.
    const snapshot = this.db.prepare("SELECT description_text FROM job_snapshots WHERE job_id=? AND completeness='complete' ORDER BY captured_at DESC, rowid DESC LIMIT 1").get(jobId) as Record<string, unknown> | undefined;
    // Without one, the description the source listed (as discovery screened it); with neither,
    // the text is empty and a keyword filter says needs review, never a mismatch.
    const listed = JSON.parse(String(job["normalized_json"] ?? "{}")) as { descriptionHtml?: string | null; descriptionText?: string | null };
    const descriptionText = snapshot ? String(snapshot["description_text"]) : listed.descriptionHtml ? htmlToText(listed.descriptionHtml) : listed.descriptionText ?? "";
    const { sourceId, filters } = this.filtersFor(jobId, explicitSourceId);
    return { sourceId, result: this.evaluate({ title: String(job["title"]), descriptionText, location: job["location"] === null ? null : String(job["location"]), filters }) };
  }

  /**
   * After the pay reader changes: each job the filter screened last is read again from its stored
   * text, and where only what it says about pay differs, a new screening row records the corrected
   * reason (the history keeps the old one). A verdict that would change is left for a rescreen of
   * its source; nothing moves. Runs once per pay reader version.
   */
  refreshPayReasons(settingsRevision: number): { checked: number; updated: number; verdictWouldChange: number } | null {
    const done = this.db.prepare("SELECT 1 FROM events WHERE kind='screening.pay_refreshed' AND json_extract(payload_json,'$.version')=? LIMIT 1").get(PAY_READER_VERSION);
    if (done) return null;
    const rows = this.db.prepare(`SELECT d.job_id, d.decision, d.reasons_json FROM screening_decisions d
      WHERE d.rowid=(SELECT rowid FROM screening_decisions e WHERE e.job_id=d.job_id ORDER BY e.created_at DESC, e.rowid DESC LIMIT 1) AND d.actor='filter'`).all() as Record<string, unknown>[];
    const pay = (reasons: Reason[]) => JSON.stringify(reasons.filter(reason => reason.code.startsWith("salary")));
    const counts = { checked: rows.length, updated: 0, verdictWouldChange: 0 };
    for (const row of rows) {
      const jobId = String(row["job_id"]);
      const { sourceId, result } = this.#evaluateStored(jobId);
      if (pay(result.reasons) === pay(JSON.parse(String(row["reasons_json"])) as Reason[])) continue;
      if (result.decision !== row["decision"]) { counts.verdictWouldChange++; continue; }
      this.record({ jobId, sourceId, settingsRevision, actor: "filter", keepState: true, ...result });
      counts.updated++;
    }
    event(this.db, "screening.pay_refreshed", "system", "screening", { version: PAY_READER_VERSION, ...counts }, this.now());
    return counts;
  }

  /**
   * Screens a source's postings again under its current filters. Only verdicts the filter
   * made are redone: a job you skipped yourself stays skipped, and nothing past screening
   * moves.
   */
  rescreenSource(sourceId: string, settingsRevision: number): { screened: number; eligible: number; excluded: number; needsReview: number } {
    const jobs = this.db.prepare(`SELECT DISTINCT a.job_id FROM job_aliases a WHERE a.source_id=? AND (SELECT actor FROM screening_decisions d
      WHERE d.job_id=a.job_id ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1) IS 'filter'`).all(sourceId) as Record<string, unknown>[];
    const counts = { screened: 0, eligible: 0, excluded: 0, needsReview: 0 };
    for (const row of jobs) {
      const result = this.screenStored(String(row["job_id"]), { sourceId, settingsRevision });
      counts.screened++;
      if (result.decision === "eligible") counts.eligible++; else if (result.decision === "excluded") counts.excluded++; else counts.needsReview++;
    }
    return counts;
  }

  evaluate(input: { title: string; descriptionText: string; location: string | null; filters: Filters }): ScreeningResult {
    return screenJob(input);
  }

  latest(jobId: string): ScreeningRow | null {
    const row = this.db.prepare("SELECT * FROM screening_decisions WHERE job_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(jobId) as Record<string, unknown> | undefined;
    return row ? mapRow(row) : null;
  }

  list(limit = 100): (ScreeningRow & { title: string; company: string })[] {
    return (this.db.prepare(`SELECT d.*,j.title,j.company FROM screening_decisions d JOIN jobs j ON j.id=d.job_id
      ORDER BY d.created_at DESC, d.rowid DESC LIMIT ?`).all(Math.min(Math.max(limit, 1), 500)) as Record<string, unknown>[])
      .map(row => ({ ...mapRow(row), title: String(row["title"]), company: String(row["company"]) }));
  }

  /** Operator actions are audit events too, and are never silent. */
  skip(jobId: string, reason: string, settingsRevision: number): void {
    if (!reason.trim()) throw new AppError("invalid_screening", "A skip reason is required");
    this.record({ jobId, settingsRevision, actor: "operator", decision: "skipped", score: 0, family: null,
      reasons: [{ code: "operator_skip", detail: `Cancelled by you: ${reason.trim()}`.slice(0, 2000) }] });
  }
  /** Puts a job back in the queue, whatever ended it short of a send; it then stays in the queue past the per-company limit. */
  requeue(jobId: string, settingsRevision: number): void {
    this.record({ jobId, settingsRevision, actor: "operator", decision: "eligible", score: 0, family: null,
      reasons: [{ code: "operator_requeue", detail: "Added to the queue by you" }] });
  }
}

const mapRow = (row: Record<string, unknown>): ScreeningRow => ({
  id: String(row["id"]), jobId: String(row["job_id"]), sourceId: row["source_id"] === null ? null : String(row["source_id"]),
  decision: String(row["decision"]) as Decision, score: Number(row["score"]),
  reasons: JSON.parse(String(row["reasons_json"])) as Reason[], actor: String(row["actor"]), createdAt: String(row["created_at"]),
});

/** Convenience for normalization consumers that only have raw text. */
export { normalizeSalary };
