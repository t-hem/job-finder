import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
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
 * a file, so a verified copy is written to its own folder under data/uploads, named for the
 * application, and the upload records the hash the bytes must match. `bytes` may be passed
 * when the caller has already read and verified them. The copy exists only while a browser
 * needs it: call releaseUpload once the session is closed.
 */
export function resumeUpload(db: DatabaseSync, dataDir: string, applicationId: string, hash: string,
  bytes: Buffer = Buffer.from(new ResumeTexts(db).read(hash), "utf8")): FileUpload {
  // A folder per call, so concurrent sessions never overwrite or delete each other's file.
  const directory = path.join(dataDir, "uploads", randomUUID());
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, resumeFilename(applicationId));
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return { field: "resume", hash, filename: resumeFilename(applicationId), mimeType: "text/plain", localPath: file };
}

/** The stored résumé PDF as a site receives it, written like resumeUpload's copy (release it the same way). */
export function resumeFileUpload(dataDir: string, file: { hash: string; bytes: Buffer; filename: string; mimeType: string }): FileUpload {
  const directory = path.join(dataDir, "uploads", randomUUID());
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const local = path.join(directory, path.basename(file.filename));
  fs.writeFileSync(local, file.bytes, { mode: 0o600 });
  return { field: "resume", hash: file.hash, filename: path.basename(file.filename), mimeType: file.mimeType, localPath: local };
}

/** Deletes the copy resumeUpload wrote, once no browser needs it. */
export function releaseUpload(upload: FileUpload | undefined): void {
  if (upload?.localPath) fs.rmSync(path.dirname(upload.localPath), { recursive: true, force: true });
}
