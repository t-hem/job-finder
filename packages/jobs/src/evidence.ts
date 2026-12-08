import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { digest } from "./digest.js";
import { ResumeTexts } from "./texts.js";
import type { FileUpload } from "./adapters/application.js";

/** A posting capture older than this is stale evidence for preparing or sending. */
export const MAX_CAPTURE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Stable digest of a JSON value; used to detect a changed manifest or reviewed field. */
export const jsonDigest = (value: unknown): string => digest(Buffer.from(JSON.stringify(value), "utf8"));

export const resumeFilename = (applicationId: string): string => `resume-${applicationId.slice(0, 8)}.txt`;

/**
 * The résumé as a site receives it. The text lives in the database; a browser can only upload
 * a file, so a verified copy is written to data/uploads under the application's own name, and
 * the upload records the hash the bytes must match. `bytes` may be passed when the caller has
 * already read and verified them.
 */
export function resumeUpload(db: DatabaseSync, dataDir: string, applicationId: string, hash: string,
  bytes: Buffer = Buffer.from(new ResumeTexts(db).read(hash), "utf8")): FileUpload {
  // Concurrent preparations must not overwrite the bytes another browser will upload.
  const directory = path.join(dataDir, "uploads", digest(bytes));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, resumeFilename(applicationId));
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { field: "resume", artifactHash: hash, filename: resumeFilename(applicationId), mimeType: "text/plain", localPath: file };
}
