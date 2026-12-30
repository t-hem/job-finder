import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError, SourceError } from "./errors.js";
import type { Postings } from "./postings.js";
import type { Sources } from "./sources.js";
import { createSourceAdapter, type PostingInput } from "./adapters/source.js";
import { htmlToText } from "./html.js";
import { Screening } from "./screening.js";
import type { HttpClient } from "./net.js";
import { withRetries } from "./net.js";

/** Bounds a single run so a broken adapter paginating forever cannot spin the worker. */
export const MAX_PAGES_PER_RUN = 100;

export type DiscoveryOutcome = {
  searchRunId: string; adapterId: string; discovered: number; created: number;
  complete: boolean; pages: number; checkpoint: unknown | null;
};

/**
 * One discovery run for one configured source. Pages are checkpointed as they complete, so
 * a cap or rate limit pauses the scan and a later run resumes from the exact page. A
 * partial or failed scan is recorded as such and never closes postings.
 */
export class Discovery {
  readonly screening: Screening;
  constructor(readonly db: DatabaseSync, readonly sources: Sources, readonly postings: Postings,
    readonly http: HttpClient, readonly now: () => number = Date.now) {
    this.screening = new Screening(db, now);
  }

  /** Known jobs the board still lists count as seen now, whether or not this page ingested them. */
  markListed(sourceId: string, externalIds: string[]): void {
    this.db.prepare(`UPDATE jobs SET last_seen_at=? WHERE id IN (SELECT job_id FROM job_aliases WHERE source_id=? AND external_id IN (SELECT value FROM json_each(?)))`)
      .run(new Date(this.now()).toISOString(), sourceId, JSON.stringify(externalIds));
  }

  /** A posting as stored from this source, rebuilt from its job record. */
  known(sourceId: string, externalId: string): PostingInput | null {
    const row = this.db.prepare(`SELECT j.company,j.title,j.location,j.canonical_url,j.normalized_json,a.original_url FROM job_aliases a JOIN jobs j ON j.id=a.job_id
      WHERE a.source_id=? AND a.external_id=?`).get(sourceId, externalId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const listed = JSON.parse(String(row["normalized_json"] ?? "{}")) as Record<string, string | null | undefined>;
    const html = listed["descriptionHtml"] ?? null;
    return { externalId, originalUrl: String(row["original_url"]), canonicalUrl: row["canonical_url"] ? String(row["canonical_url"]) : null,
      company: String(row["company"]), title: String(row["title"]), location: row["location"] ? String(row["location"]) : null,
      descriptionHtml: html, descriptionText: html ? htmlToText(html) : listed["descriptionText"] ?? "",
      department: listed["department"] ?? null, employmentType: listed["employmentType"] ?? null, postedAt: listed["postedAt"] ?? null };
  }
  /**
   * The resume point left by the source's most recent finished run, if that run stopped
   * early. A later completed scan supersedes any older partial one: resuming from an old
   * checkpoint would skip the start of the board on every run after it.
   */
  resumeCheckpoint(sourceId: string): unknown | null {
    const row = this.db.prepare(`SELECT state,checkpoint_json FROM search_runs WHERE source_id=? AND state IN('completed','blocked','failed')
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(sourceId) as Record<string, unknown> | undefined;
    if (!row || row["state"] === "completed" || row["checkpoint_json"] === null) return null;
    try { return JSON.parse(String(row["checkpoint_json"])); } catch { return null; }
  }

  /** `signal` stops a scan between pages (service shutdown); it ends blocked with its checkpoint. */
  async run(sourceId: string, options: { settingsRevision: number; cap?: number; maxRetries?: number; resume?: boolean; signal?: AbortSignal }): Promise<DiscoveryOutcome> {
    const source = this.sources.get(sourceId);
    if (!source) throw new AppError("source_missing", "Source not found", 404);
    if (!source.enabled) throw new AppError("source_disabled", "Enable this source before running discovery", 409);
    const adapter = createSourceAdapter(source.adapterId);
    const searchRunId = randomUUID();
    const startedAt = new Date(this.now()).toISOString();
    // A run still marked running was cut off (the service died mid-scan): runs never overlap,
    // since the scheduler's lease and single-flight guard admit one at a time. Close it as
    // interrupted, keeping its last saved checkpoint, so this run can resume from it.
    const interrupted = this.db.prepare(`UPDATE search_runs SET state='blocked',finished_at=?,error_json=? WHERE source_id=? AND state='running'`)
      .run(startedAt, JSON.stringify({ code: "interrupted", message: "The service stopped during this scan" }), source.id).changes;
    if (interrupted) event(this.db, "discovery.interrupted_closed", "source", source.id, { runs: Number(interrupted) }, this.now());
    let checkpoint: unknown | null = options.resume ? this.resumeCheckpoint(sourceId) : null;
    let discovered = 0, created = 0, pages = 0;
    transaction(this.db, () => {
      this.db.prepare(`INSERT INTO search_runs(id,source_id,settings_revision,state,checkpoint_json,created_at) VALUES(?,?,?,'running',?,?)`)
        .run(searchRunId, source.id, options.settingsRevision, checkpoint === null ? null : JSON.stringify(checkpoint), startedAt);
    });
    const maxRetries = options.maxRetries ?? source.config.requests?.maxRetries ?? 2;
    const cap = options.cap && options.cap > 0 ? options.cap : Infinity;
    try {
      let complete = false, stopReason: string | null = null;
      while (pages < MAX_PAGES_PER_RUN) {
        if (options.signal?.aborted) { stopReason = "stopped"; break; }
        const remaining = cap === Infinity ? undefined : Math.max(0, cap - discovered);
        if (remaining === 0) { stopReason = "cap_reached"; break; }
        const result = await withRetries(maxRetries, attempt =>
          adapter.discover(source.config, { http: this.http, cap: remaining, checkpoint, attempt, known: externalId => this.known(source.id, externalId) }));
        pages++;
        for (const posting of result.postings) {
          if (discovered >= cap) { stopReason = "cap_reached"; break; }
          const ingested = this.postings.ingest({
            sourceId: source.id, adapterId: adapter.id, externalId: posting.externalId,
            originalUrl: posting.originalUrl, canonicalUrl: posting.canonicalUrl ?? null,
            company: posting.company, title: posting.title, location: posting.location ?? null,
            descriptionText: posting.descriptionText, descriptionHtml: posting.descriptionHtml ?? null,
            department: posting.department ?? null, employmentType: posting.employmentType ?? null,
            postedAt: posting.postedAt ?? null, provenance: "source",
          });
          discovered++;
          if (ingested.created) {
            created++;
            // Explainable screening runs only when the source configures filters.
            const filters = source.config.filters;
            if (filters && ((filters.keywords?.length ?? 0) || (filters.locations?.length ?? 0) || filters.remote === true)) {
              const result = this.screening.evaluate({ title: posting.title, descriptionText: posting.descriptionText, location: posting.location ?? null, filters });
              this.screening.record({ jobId: ingested.jobId, sourceId: source.id, settingsRevision: options.settingsRevision, actor: "filter", ...result });
            }
          }
        }
        checkpoint = result.checkpoint ?? null;
        if (result.listed?.length) this.markListed(source.id, result.listed);
        // Persist progress before the next page: a crash mid-scan must not restart it.
        transaction(this.db, () => {
          this.db.prepare("UPDATE search_runs SET checkpoint_json=? WHERE id=?").run(checkpoint === null ? null : JSON.stringify(checkpoint), searchRunId);
        });
        if (stopReason === "cap_reached") break;
        if (checkpoint === null) { complete = result.complete; break; }
      }
      if (pages >= MAX_PAGES_PER_RUN && checkpoint !== null) stopReason = "page_limit";
      const state = complete ? "completed" : "blocked";
      transaction(this.db, () => {
        this.db.prepare("UPDATE search_runs SET state=?,checkpoint_json=?,finished_at=?,error_json=? WHERE id=?").run(
          state, checkpoint === null ? null : JSON.stringify(checkpoint), new Date(this.now()).toISOString(),
          complete ? null : JSON.stringify({ code: stopReason ?? "partial_scan", message: "Scan stopped before exhaustion; missing postings were not closed" }), searchRunId);
        event(this.db, "discovery.finished", "source", source.id, { searchRunId, complete, discovered, created, pages, stopReason }, this.now());
      });
      return { searchRunId, adapterId: adapter.id, discovered, created, complete, pages, checkpoint };
    } catch (error) {
      const translated = error instanceof AppError || error instanceof SourceError ? error : new Error(String(error));
      transaction(this.db, () => {
        this.db.prepare("UPDATE search_runs SET state='failed',checkpoint_json=?,finished_at=?,error_json=? WHERE id=?")
          .run(checkpoint === null ? null : JSON.stringify(checkpoint), new Date(this.now()).toISOString(),
            JSON.stringify({ code: translated instanceof SourceError ? translated.code : "discovery_failed", message: translated.message }), searchRunId);
        event(this.db, "discovery.failed", "source", source.id, { searchRunId, code: translated.name, message: translated.message, retryable: translated instanceof SourceError ? translated.retryable : false }, this.now());
      });
      throw error;
    }
  }
}
