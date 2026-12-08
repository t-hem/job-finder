import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";

/**
 * Stored texts that are kept forever, each in a table of its own keyed by the SHA-256 of its
 * UTF-8 bytes (32 raw bytes):
 *
 * - `resume_texts`: the exact résumé text built for an application, the text a site receives.
 *   resume_versions.text_hash points here.
 * - `receipts`: the confirmation a site showed after a send, or the evidence you entered when
 *   recording an outcome yourself. application_attempts.receipt_hash points here.
 *
 * Rows are immutable; storing the same text twice is a no-op. Elsewhere a text is referred to
 * by its hash, as 64 lowercase hex characters.
 */
const HEX = /^[0-9a-f]{64}$/;

/** The 32-byte key for a hex hash; throws on anything that is not one. */
export function hashKey(hash: string): Buffer {
  if (!HEX.test(hash)) throw new AppError("invalid_hash", "A hash is 64 lowercase hex characters", 400);
  return Buffer.from(hash, "hex");
}

class TextStore {
  constructor(readonly db: DatabaseSync, private readonly table: "receipts" | "resume_texts", readonly now: () => number = Date.now) {}

  /** Stores the text and returns its hex hash. */
  put(text: string): string {
    if (!text) throw new AppError("invalid_text", `An empty text cannot be stored in ${this.table}`, 400);
    const key = createHash("sha256").update(text, "utf8").digest();
    this.db.prepare(`INSERT INTO ${this.table}(hash,text,created_at) VALUES(?,?,?) ON CONFLICT(hash) DO NOTHING`)
      .run(key, text, new Date(this.now()).toISOString());
    return key.toString("hex");
  }

  /** The text, verified against its hash, or null if there is none. */
  get(hash: string): string | null {
    const row = this.db.prepare(`SELECT text FROM ${this.table} WHERE hash=?`).get(hashKey(hash)) as { text: string } | undefined;
    if (!row) return null;
    if (createHash("sha256").update(row.text, "utf8").digest("hex") !== hash) throw new AppError("text_corrupt", `${this.table} ${hash} does not match its hash`, 500);
    return row.text;
  }

  /** Like get, but a missing text is an error. */
  read(hash: string): string {
    const text = this.get(hash);
    if (text === null) throw new AppError("text_missing", `No ${this.table} row ${hash}`, 404);
    return text;
  }
}

export class Receipts extends TextStore {
  constructor(db: DatabaseSync, now?: () => number) { super(db, "receipts", now); }
}

export class ResumeTexts extends TextStore {
  constructor(db: DatabaseSync, now?: () => number) { super(db, "resume_texts", now); }
}
