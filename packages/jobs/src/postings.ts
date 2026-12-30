import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError } from "./errors.js";
import { Screenshots, screenshotKey } from "./screenshots.js";
import { htmlToText, textDigest } from "./html.js";
import { enterStage, finishStage, screenshotArtifact } from "./history.js";
import { locationsCompatible, matchKey, postingKeys, SAME_TEXT, textSimilarity } from "./matching.js";

const TRACKING = [/^utm_/i, /^gclid$/i, /^fbclid$/i, /^msclkid$/i, /^mc_(cid|eid)$/i, /^_hsenc$/i, /^_hsmi$/i, /^gh_src$/i, /^ref$/i, /^source$/i];

/** Deterministic URL form used for dedup: no credentials, fragment or tracking params. */
export function canonicalizeUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new AppError("invalid_url", "Posting URL must be absolute"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new AppError("invalid_url", "Only http(s) posting URLs are allowed");
  url.username = ""; url.password = ""; url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING.some(pattern => pattern.test(key))) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString();
}
/** Dedup ignores the transport scheme so an http→https redirect does not fork a posting. */
const dedupKeyFor = (canonical: string): string => canonical.replace(/^http:/, "https:");

/** A recapture of unchanged text within this window reuses the latest snapshot. */
export const SNAPSHOT_REFRESH_MS = 24 * 60 * 60 * 1000;

export type IngestInput = {
  sourceId?: string | null;
  adapterId: string;
  externalId?: string | null;
  originalUrl: string;
  canonicalUrl?: string | null;
  company: string;
  title: string;
  location?: string | null;
  descriptionText: string;
  descriptionHtml?: string | null;
  department?: string | null;
  employmentType?: string | null;
  postedAt?: string | null;
  provenance: "source" | "manual" | "browser";
};
export type IngestResult = { jobId: string; applicationId: string; created: boolean; dedupKey: string; canonicalUrl: string };

export type SnapshotInput = {
  jobId: string;
  purpose: "discovery" | "tailoring" | "application_preflight";
  fetchedUrl: string;
  finalUrl: string;
  descriptionText: string;
  screenshot?: Uint8Array | null;
  captureVersion: string;
  capture: unknown;
  completeness: "complete" | "partial" | "failed";
  failureDetail?: string | null;
};
export type SnapshotResult = { snapshotId: string; contentHash: string; screenshotHash: string | null; created: boolean };

const str = (row: Record<string, unknown>, key: string): string | null => (row[key] === null || row[key] === undefined ? null : String(row[key]));

/** One posting per canonical URL; one eligible application per posting. */
export class Postings {
  readonly screenshots: Screenshots;
  constructor(readonly db: DatabaseSync, readonly now: () => number = Date.now) { this.screenshots = new Screenshots(db, now); }

  ingest(input: IngestInput): IngestResult {
    const canonicalUrl = canonicalizeUrl(input.canonicalUrl ?? input.originalUrl);
    const dedupKey = dedupKeyFor(canonicalUrl);
    if (!input.company.trim() || !input.title.trim()) throw new AppError("invalid_posting", "Company and title are required");
    return transaction(this.db, () => {
      const existing = this.db.prepare("SELECT id FROM jobs WHERE dedup_key=?").get(dedupKey);
      let jobId = existing ? String(existing["id"]) : "";
      let created = false;
      const time = new Date(this.now()).toISOString();
      let ownListing = false;
      if (!jobId && input.sourceId && input.externalId) {
        const alias = this.db.prepare("SELECT job_id FROM job_aliases WHERE source_id=? AND external_id=?").get(input.sourceId, input.externalId);
        if (alias) jobId = String(alias["job_id"]);
      }
      // The job's own listing is any listing by the source that first listed it (under a new
      // posting id too, as a repost); a board or aggregator that lists it later holds an alias
      // too, but is not its authority.
      if (jobId && input.sourceId && input.externalId) {
        const first = this.db.prepare("SELECT source_id FROM job_aliases WHERE job_id=? ORDER BY discovered_at, rowid LIMIT 1").get(jobId);
        ownListing = first?.["source_id"] === input.sourceId;
      }
      // The same ATS posting under another address (apply page, embed, regional host): one job.
      const keys = [...new Set([input.originalUrl, canonicalUrl].flatMap(postingKeys))];
      if (!jobId) for (const key of keys) {
        const known = this.db.prepare("SELECT job_id FROM job_keys WHERE key=?").get(key);
        if (!known) continue;
        jobId = String(known["job_id"]);
        event(this.db, "posting.matched", "job", jobId, { key, url: canonicalUrl, adapterId: input.adapterId }, this.now());
        break;
      }
      if (!jobId) {
        jobId = randomUUID();
        const normalized = {
          location: input.location ?? null, department: input.department ?? null,
          employmentType: input.employmentType ?? null, postedAt: input.postedAt ?? null,
          provenance: input.provenance, descriptionHtml: input.descriptionHtml ?? null,
          // Plain text only when there is no HTML to derive it from: kept to recognise a duplicate.
          ...(input.descriptionHtml ? {} : { descriptionText: input.descriptionText }),
          source: { adapterId: input.adapterId, externalId: input.externalId ?? null },
        };
        this.db.prepare(`INSERT INTO jobs(id,canonical_url,dedup_key,company,title,location,normalized_json,discovered_at,last_seen_at,match_key)
          VALUES(?,?,?,?,?,?,?,?,?,?)`).run(jobId, canonicalUrl, dedupKey, input.company.trim(), input.title.trim(),
          input.location ?? null, JSON.stringify(normalized), time, time, matchKey(input.company, input.title));
        created = true;
        event(this.db, "posting.ingested", "job", jobId, { adapterId: input.adapterId, provenance: input.provenance, canonicalUrl }, this.now());
      } else {
        this.db.prepare("UPDATE jobs SET last_seen_at=? WHERE id=?").run(time, jobId);
        // The source that listed the job restating where it is (a remote flag it now states) or
        // what it is called (a retitled posting): its own listing is the authority; another
        // site's listing of the same job is not. Other fields (department, dates, description)
        // stay as first listed; the capture taken before tailoring reads the posting afresh.
        // A changed place or title is not screened again by itself.
        if (ownListing && input.location)
          this.db.prepare(`UPDATE jobs SET location=?, normalized_json=json_set(normalized_json,'$.location',?) WHERE id=? AND location IS NOT ?`)
            .run(input.location, input.location, jobId, input.location);
        const title = input.title.trim();
        const before = ownListing ? this.db.prepare("SELECT title,company,location FROM jobs WHERE id=?").get(jobId) as { title: string; company: string; location: string | null } : null;
        if (before && before.title !== title) {
          this.db.prepare("UPDATE jobs SET title=?, match_key=? WHERE id=?").run(title, matchKey(before.company, title), jobId);
          event(this.db, "posting.retitled", "job", jobId, { from: before.title, to: title, adapterId: input.adapterId }, this.now());
          // Under its new title it may be another listing's job: asked, as for a new job.
          // The job's place as stored (this listing's, when it states one) rules a pair out as for a new job.
          const location = input.location ?? before.location;
          this.#flagPossibleDuplicates(jobId, { ...input, company: before.company, title, location }, time);
        }
      }
      for (const key of keys)
        this.db.prepare("INSERT INTO job_keys(key,job_id,created_at) VALUES(?,?,?) ON CONFLICT(key) DO NOTHING").run(key, jobId, time);
      if (created) this.#flagPossibleDuplicates(jobId, input, time);
      if (input.sourceId && input.externalId) {
        this.db.prepare(`INSERT INTO job_aliases(id,job_id,source_id,external_id,original_url,discovered_at) VALUES(?,?,?,?,?,?)
          ON CONFLICT(source_id,external_id) DO NOTHING`).run(randomUUID(), jobId, input.sourceId, input.externalId, input.originalUrl, time);
      }
      this.db.prepare(`INSERT INTO applications(id,job_id,state,settings_revision,created_at,updated_at)
        VALUES(?,?,'discovered',(SELECT max(revision) FROM settings_revisions),?,?) ON CONFLICT(job_id) DO NOTHING`)
        .run(randomUUID(), jobId, time, time);
      const application = this.db.prepare("SELECT id,current_stage FROM applications WHERE job_id=?").get(jobId);
      if (application && application["current_stage"] === null)
        enterStage(this.db, { applicationId: String(application["id"]), stage: "new", by: input.provenance === "source" ? "discovery" : "you",
          detail: `${input.company}: ${input.title}`, at: this.now() });
      return { jobId, applicationId: String(application!["id"]), created, dedupKey, canonicalUrl };
    });
  }

  /**
   * A new job with another's company and title, near-identical text and locations that do not
   * rule it out may be the same job listed elsewhere. It stays its own job; the pair is put to
   * the operator, and its application cannot be sent until they decide.
   */
  #flagPossibleDuplicates(jobId: string, input: IngestInput, time: string): void {
    // A job's text: its latest complete capture, else the description its source listed. A
    // partial capture's cut-off text could fall under the threshold and hide a real duplicate.
    const candidates = this.db.prepare(`SELECT j.id,j.location,j.canonical_url,coalesce((SELECT description_text FROM job_snapshots s WHERE s.job_id=j.id AND s.completeness='complete'
        ORDER BY s.captured_at DESC, s.rowid DESC LIMIT 1),json_extract(j.normalized_json,'$.descriptionHtml'),json_extract(j.normalized_json,'$.descriptionText')) AS text
      FROM jobs j WHERE j.match_key=? AND j.id<>? ORDER BY j.discovered_at DESC LIMIT 20`).all(matchKey(input.company, input.title), jobId);
    for (const candidate of candidates) {
      // A pair already put to you (either way round) is not asked again.
      const otherId = String(candidate["id"]);
      if (this.db.prepare("SELECT 1 FROM job_matches WHERE (job_id=? AND other_job_id=?) OR (job_id=? AND other_job_id=?)").get(jobId, otherId, otherId, jobId)) continue;
      if (!locationsCompatible(input.location ?? null, candidate["location"] === null ? null : String(candidate["location"]))) continue;
      const theirs = candidate["text"] === null ? "" : htmlToText(String(candidate["text"]));
      // Either text missing: the text cannot clear it, so the question is asked.
      const similarity = input.descriptionText.trim() && theirs.trim() ? textSimilarity(input.descriptionText, theirs) : null;
      if (similarity !== null && similarity < SAME_TEXT) continue;
      const reasons = ["same company and title", input.location || candidate["location"] ? "locations overlap or are unstated" : "no locations stated",
        similarity === null ? "one listing has no text to compare" : `${Math.round(similarity * 100)}% of the text is shared`];
      this.db.prepare(`INSERT INTO job_matches(id,job_id,other_job_id,similarity,reasons_json,state,created_at) VALUES(?,?,?,?,?,'open',?)
        ON CONFLICT(job_id,other_job_id) DO NOTHING`).run(randomUUID(), jobId, String(candidate["id"]), similarity ?? 0, JSON.stringify(reasons), time);
      event(this.db, "posting.possible_duplicate", "job", jobId, { otherJobId: candidate["id"], similarity, reasons }, this.now());
    }
  }

  /**
   * Snapshot evidence is write-once. Re-capturing unchanged text shortly after the latest
   * capture reuses it, but a capture is also an observation *time*: once the latest one is
   * older than the refresh window, identical text is a new snapshot, so evidence freshness
   * can be renewed. Only the latest capture is compared, so text that changed and then
   * changed back is recorded again rather than resolving to the stale original.
   */
  recordSnapshot(input: SnapshotInput): SnapshotResult {
    if (input.completeness === "complete" && !input.descriptionText.trim()) {
      throw new AppError("incomplete_capture", "A complete snapshot requires captured text");
    }
    if (input.purpose === "application_preflight" && input.completeness === "complete" && !input.screenshot) {
      throw new AppError("incomplete_capture", "A complete application preflight requires a screenshot");
    }
    const contentHash = textDigest(input.descriptionText);
    return transaction(this.db, () => {
      // Dedup within one capture method/version: a manual paste never masks a browser capture.
      const existing = this.db.prepare(`SELECT id,lower(hex(screenshot_hash)) AS screenshot_hash,content_hash,captured_at,completeness FROM job_snapshots WHERE job_id=? AND purpose=? AND capture_version=?
        ORDER BY captured_at DESC, rowid DESC LIMIT 1`).get(input.jobId, input.purpose, input.captureVersion);
      // The same text is the same capture, unless this one is complete and the stored one is not:
      // a partial capture never stands in for a complete one.
      const asGood = existing?.["completeness"] === "complete" || existing?.["completeness"] === input.completeness;
      if (existing && asGood && existing["content_hash"] === contentHash && this.now() - Date.parse(String(existing["captured_at"])) < SNAPSHOT_REFRESH_MS) {
        return { snapshotId: String(existing["id"]), contentHash, screenshotHash: str(existing, "screenshot_hash"), created: false };
      }
      const screenshotHash = input.screenshot ? this.screenshots.put(input.screenshot) : null;
      const snapshotId = randomUUID();
      this.db.prepare(`INSERT INTO job_snapshots(id,job_id,purpose,captured_at,fetched_url,final_url,description_text,screenshot_hash,content_hash,capture_version,capture_json,completeness,failure_detail)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(snapshotId, input.jobId, input.purpose, new Date(this.now()).toISOString(),
        input.fetchedUrl, input.finalUrl, input.descriptionText, screenshotHash === null ? null : screenshotKey(screenshotHash), contentHash, input.captureVersion,
        JSON.stringify(input.capture), input.completeness, input.failureDetail ?? null);
      if (input.completeness === "complete" && input.purpose === "discovery") {
        // Ready for review; never advances further than captured without an explicit operator action.
        this.db.prepare("UPDATE applications SET state='captured',updated_at=? WHERE job_id=? AND state='discovered'")
          .run(new Date(this.now()).toISOString(), input.jobId);
      }
      // A first usable capture moves a new application on; a later recapture is only evidence.
      const application = this.db.prepare("SELECT id,current_stage FROM applications WHERE job_id=?").get(input.jobId);
      if (application && application["current_stage"] === "new" && input.completeness !== "failed") {
        finishStage(this.db, { applicationId: String(application["id"]), stage: "new", producedBy: "capture", outcome: "done",
          result: input.completeness === "complete" ? "Posting captured" : "Posting text saved", artifacts: screenshotHash ? [screenshotArtifact(screenshotHash)] : [], at: this.now() });
        enterStage(this.db, { applicationId: String(application["id"]), stage: "captured", by: "capture", at: this.now() });
      }
      event(this.db, "snapshot.recorded", "job", input.jobId, { snapshotId, purpose: input.purpose, completeness: input.completeness, contentHash }, this.now());
      return { snapshotId, contentHash, screenshotHash, created: true };
    });
  }

  latestSnapshot(jobId: string, purpose?: string): Record<string, unknown> | null {
    const row = purpose
      ? this.db.prepare("SELECT * FROM job_snapshots WHERE job_id=? AND purpose=? ORDER BY captured_at DESC LIMIT 1").get(jobId, purpose)
      : this.db.prepare("SELECT * FROM job_snapshots WHERE job_id=? ORDER BY captured_at DESC LIMIT 1").get(jobId);
    return row ? row as Record<string, unknown> : null;
  }
}
