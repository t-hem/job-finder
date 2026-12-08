import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { digest, flushDirectory, type ArtifactStore } from "./artifacts.js";
import { AppError } from "./errors.js";
import { Screenshots, screenshotHex } from "./screenshots.js";

/** A row with its screenshot keys (raw 32-byte blobs) as hex, so it reads and exports as text. */
function withHexScreenshots(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? screenshotHex(value) : value]));
}

export type ExportManifest = { formatVersion: 2; createdAt: string; applicationId: string; recordHash: string;
  artifacts: { hash: string; sizeBytes: number; purpose: string }[];
  /** Screenshots from the database, written as screenshots/<hash>.webp. */
  screenshots: { hash: string; sizeBytes: number }[] };
const HASH = /^[a-f0-9]{64}$/;

/** Every artifact referenced anywhere in a record, so an export is self-contained. */
function referencedHashes(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === "string") {
    if (HASH.test(value)) found.add(value);
    else if (/^\s*[\[{]/.test(value)) { try { referencedHashes(JSON.parse(value), found); } catch { /* ordinary prose */ } }
    return found;
  }
  if (Array.isArray(value)) { for (const item of value) referencedHashes(item, found); return found; }
  if (value && typeof value === "object") { for (const item of Object.values(value)) referencedHashes(item, found); return found; }
  return found;
}

/**
 * Complete records for review and diagnosis, and a portable export that can be verified and
 * read offline without this service or its database. Both resume passes, the persona and
 * prompt that produced them, tool results and the approval/denial history and receipt are
 * included, and immutable revisions mean later profile or persona edits cannot rewrite them.
 */
export class Records {
  private readonly now: () => number;
  constructor(private readonly deps: { db: DatabaseSync; artifacts: ArtifactStore; now?: () => number }) { this.now = deps.now ?? Date.now; }

  recordOf(applicationId: string): Record<string, unknown> {
    const db = this.deps.db;
    const application = db.prepare("SELECT * FROM applications WHERE id=?").get(applicationId) as Record<string, unknown> | undefined;
    if (!application) throw new AppError("application_missing", "Application not found", 404);
    const jobId = String(application["job_id"]);
    const snapshots = (db.prepare("SELECT * FROM job_snapshots WHERE job_id=? ORDER BY captured_at, rowid").all(jobId) as Record<string, unknown>[]).map(withHexScreenshots);
    const tryRows = (sql: string, ...params: unknown[]): Record<string, unknown>[] => db.prepare(sql).all(...params as never[]) as Record<string, unknown>[];
    const resumes = tryRows(`SELECT r.* FROM resume_versions r JOIN job_snapshots s ON s.id=r.job_snapshot_id WHERE s.job_id=? ORDER BY r.created_at, r.rowid`, jobId);
    const attemptRows = tryRows("SELECT * FROM application_attempts WHERE application_id=? ORDER BY created_at, rowid", applicationId).map(withHexScreenshots);
    const attemptIds = attemptRows.map(row => String(row["id"]));
    const stageRuns = tryRows("SELECT * FROM stage_runs WHERE application_id=? ORDER BY created_at,rowid", applicationId);
    const runIds = stageRuns.map(run => String(run["id"]));
    const inRuns = runIds.length ? runIds.map(() => "?").join(",") : "''";
    const subjects = [applicationId, ...attemptIds, ...resumes.map(row => String(row["id"]))];
    const decisions = tryRows(`SELECT * FROM review_decisions WHERE subject_id IN (${subjects.map(() => "?").join(",")}) ORDER BY created_at, rowid`, ...subjects);
    return {
      recordVersion: 2, generatedAt: new Date(this.now()).toISOString(),
      application, job: db.prepare("SELECT * FROM jobs WHERE id=?").get(jobId) ?? null,
      aliases: tryRows("SELECT a.*, s.adapter_id, s.source_key FROM job_aliases a LEFT JOIN sources s ON s.id=a.source_id WHERE a.job_id=?", jobId),
      policy: application["policy_id"] ? db.prepare("SELECT * FROM source_policies WHERE id=?").get(String(application["policy_id"])) ?? null : null,
      attemptPolicies: [...new Set(attemptRows.map(row => row["policy_id"]).filter(Boolean))].map(id => db.prepare("SELECT * FROM source_policies WHERE id=?").get(String(id))),
      profileRevisions: [...new Set(resumes.map(row => String(row["profile_revision_id"])))].map(id => db.prepare("SELECT * FROM profile_revisions WHERE id=?").get(id)),
      templateRevisions: [...new Set(resumes.map(row => String(row["template_revision_id"])))].map(id => db.prepare("SELECT * FROM template_revisions WHERE id=?").get(id)),
      screening: tryRows("SELECT * FROM screening_decisions WHERE job_id=? ORDER BY created_at, rowid", jobId),
      // Evidence: the posting text and image hashes exactly as captured.
      snapshots: snapshots.map(snapshot => ({ ...snapshot })),
      // Both tailoring passes: build then edit, each with its selected bullets and edits.
      resumes: resumes.map(resume => ({
        ...resume,
        text: this.#text(String(resume["text_artifact_hash"])),
        parent: resume["parent_resume_id"] ? db.prepare("SELECT id,phase,text_artifact_hash FROM resume_versions WHERE id=?").get(String(resume["parent_resume_id"])) ?? null : null,
      })),
      // One row per stage the application entered: what produced it, its result and artifacts.
      stageHistory: tryRows("SELECT * FROM stage_history WHERE application_id=? ORDER BY id", applicationId),
      // Each stage: the persona, instructions, model and harness that produced its output, every
      // session that worked on it, every tool call, and every request sent to the spawner.
      stageRuns: stageRuns.map(run => ({
        ...run, input: JSON.parse(String(run["input_json"])), skills: JSON.parse(String(run["skills_json"])), tools: JSON.parse(String(run["tools_json"])),
        permissions: JSON.parse(String(run["permissions_json"])), revisionHashes: JSON.parse(String(run["revision_hashes_json"])),
        outcome: run["outcome_json"] === null ? null : JSON.parse(String(run["outcome_json"])),
      })),
      sessions: tryRows(`SELECT id,stage_run_id,sequence,provider,instance,external_id,state,reason,error,created_at,closed_at,last_activity_at FROM agent_sessions WHERE stage_run_id IN (${inRuns}) ORDER BY stage_run_id, sequence`, ...runIds),
      toolEvents: tryRows(`SELECT * FROM tool_events WHERE stage_run_id IN (${inRuns}) ORDER BY stage_run_id, sequence`, ...runIds),
      spawnerExchanges: tryRows(`SELECT * FROM spawner_exchanges WHERE stage_run_id IN (${inRuns}) ORDER BY id`, ...runIds),
      attempts: attemptRows.map(attempt => ({ ...attempt, manifest: JSON.parse(String(attempt["manifest_json"])) as unknown,
        outcome: attempt["outcome_json"] === null ? null : JSON.parse(String(attempt["outcome_json"])),
        receiptText: attempt["receipt_hash"] === null ? null : this.#text(String(attempt["receipt_hash"])) })),
      decisions,
      attention: tryRows(`SELECT * FROM attention_items WHERE application_id=? OR subject_id IN (${subjects.map(() => "?").join(",")}) ORDER BY created_at, rowid`, applicationId, ...subjects),
      events: [...tryRows("SELECT * FROM events WHERE subject_type='application' AND subject_id=? ORDER BY id, rowid", applicationId),
        ...attemptIds.flatMap(id => tryRows("SELECT * FROM events WHERE subject_type='attempt' AND subject_id=? ORDER BY id, rowid", id))],
    };
  }

  /** A self-contained directory: the record, every artifact it references, and a hash manifest. */
  exportApplication(applicationId: string, directory: string): { directory: string; manifest: ExportManifest } {
    const target = path.resolve(directory);
    if (fs.existsSync(target)) throw new AppError("export_exists", "Refusing to overwrite an existing export directory", 409);
    const record = this.recordOf(applicationId);
    // The database decides what is an artifact: a manifest or approval hash is not one.
    const artifacts = [...referencedHashes(record)].sort().map(hash => this.deps.artifacts.get(hash))
      .filter((artifact): artifact is NonNullable<typeof artifact> => artifact !== null);
    const screenshotHashes = [...new Set([...(record["snapshots"] as Record<string, unknown>[]).map(row => row["screenshot_hash"]),
      ...(record["attempts"] as Record<string, unknown>[]).map(row => row["receipt_screenshot_hash"])].filter((hash): hash is string => typeof hash === "string"))].sort();
    const store = new Screenshots(this.deps.db);
    const staging = `${target}.partial-${randomUUID()}`;
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    try {
      fs.mkdirSync(path.join(staging, "artifacts"), { mode: 0o700 });
      for (const artifact of artifacts) {
        const bytes = this.deps.artifacts.read(artifact.hash); // verifies size and digest
        fs.writeFileSync(path.join(staging, "artifacts", artifact.hash), bytes, { mode: 0o600, flush: true });
      }
      fs.mkdirSync(path.join(staging, "screenshots"), { mode: 0o700 });
      const screenshots = screenshotHashes.map(hash => {
        const image = store.get(hash); // verifies the hash
        if (!image) throw new Error(`Screenshot ${hash} is missing`);
        fs.writeFileSync(path.join(staging, "screenshots", `${hash}.webp`), image, { mode: 0o600, flush: true });
        return { hash, sizeBytes: image.byteLength };
      });
      const recordJson = JSON.stringify(record, null, 2) + "\n";
      fs.writeFileSync(path.join(staging, "record.json"), recordJson, { mode: 0o600, flush: true });
      const manifest: ExportManifest = { formatVersion: 2, createdAt: new Date(this.now()).toISOString(), applicationId,
        recordHash: digest(Buffer.from(recordJson, "utf8")),
        artifacts: artifacts.map(artifact => ({ hash: artifact.hash, sizeBytes: artifact.sizeBytes, purpose: artifact.purpose })), screenshots };
      fs.writeFileSync(path.join(staging, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flush: true });
      flushDirectory(path.join(staging, "artifacts")); flushDirectory(path.join(staging, "screenshots")); flushDirectory(staging);
      fs.mkdirSync(target, { mode: 0o700 });
      fs.renameSync(staging, target);
      flushDirectory(target);
      flushDirectory(path.dirname(target));
      return { directory: target, manifest };
    } catch (error) {
      throw new AppError("export_incomplete", `Export incomplete; inspect ${staging}: ${error instanceof Error ? error.message : "unknown error"}`, 500);
    }
  }

  /** Offline verification: no database and no service, only hashes and files. */
  static reconstruct(directory: string): { record: Record<string, unknown>; verifiedArtifacts: number; verifiedScreenshots: number; createdAt: string } {
    const archive = path.resolve(directory);
    const manifest = JSON.parse(fs.readFileSync(path.join(archive, "manifest.json"), "utf8")) as Partial<ExportManifest>;
    if (manifest.formatVersion !== 2 || !Array.isArray(manifest.artifacts) || !Array.isArray(manifest.screenshots) || typeof manifest.recordHash !== "string")
      throw new Error("Unsupported or corrupt export manifest");
    const recordJson = fs.readFileSync(path.join(archive, "record.json"));
    if (digest(recordJson) !== manifest.recordHash) throw new Error("The exported record does not match its manifest hash");
    const record = JSON.parse(recordJson.toString("utf8")) as Record<string, unknown>;
    for (const artifact of manifest.artifacts) {
      if (!artifact || typeof artifact.hash !== "string" || !HASH.test(artifact.hash) || !Number.isSafeInteger(artifact.sizeBytes) || artifact.sizeBytes < 0) throw new Error("Malformed artifact entry in the export manifest");
      const file = path.join(archive, "artifacts", artifact.hash);
      const bytes = fs.readFileSync(file);
      if (bytes.byteLength !== artifact.sizeBytes || digest(bytes) !== artifact.hash) throw new Error(`Artifact ${artifact.hash} is missing, truncated or altered`);
    }
    for (const screenshot of manifest.screenshots) {
      if (!screenshot || typeof screenshot.hash !== "string" || !HASH.test(screenshot.hash) || !Number.isSafeInteger(screenshot.sizeBytes)) throw new Error("Malformed screenshot entry in the export manifest");
      const bytes = fs.readFileSync(path.join(archive, "screenshots", `${screenshot.hash}.webp`));
      if (bytes.byteLength !== screenshot.sizeBytes || digest(bytes) !== screenshot.hash) throw new Error(`Screenshot ${screenshot.hash} is missing, truncated or altered`);
    }
    // Every artifact and screenshot the export declared has now been read back and hash-verified.
    return { record, verifiedArtifacts: manifest.artifacts.length, verifiedScreenshots: manifest.screenshots.length, createdAt: String(manifest.createdAt ?? "") };
  }

  #text(hash: string): string | null {
    const artifact = this.deps.artifacts.get(hash);
    if (!artifact) return null;
    if (!artifact.mimeType.startsWith("text/")) return null; // images stay as hashes, never faked as text
    try { return this.deps.artifacts.read(hash).toString("utf8"); } catch { return null; }
  }
}
