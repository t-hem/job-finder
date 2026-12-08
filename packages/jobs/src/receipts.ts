import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";

/**
 * Send receipts (the confirmation text a site showed after an application was sent, or the
 * evidence you entered when recording an outcome yourself) live in the database, keyed by the
 * SHA-256 of their UTF-8 bytes (32 raw bytes). Like screenshots they are kept forever in a
 * table of their own; application_attempts.receipt_hash points at one. Rows are immutable;
 * storing the same text twice is a no-op.
 *
 * Elsewhere a receipt is referred to by its hash, as 64 lowercase hex characters.
 */
const HEX = /^[0-9a-f]{64}$/;

/** The 32-byte key for a hex hash; throws on anything that is not one. */
export function receiptKey(hash: string): Buffer {
  if (!HEX.test(hash)) throw new AppError("invalid_hash", "A receipt hash is 64 lowercase hex characters", 400);
  return Buffer.from(hash, "hex");
}

export class Receipts {
  constructor(readonly db: DatabaseSync, readonly now: () => number = Date.now) {}

  /** Stores receipt text and returns its hex hash. */
  put(text: string): string {
    if (!text) throw new AppError("invalid_receipt", "A receipt needs text", 400);
    const key = createHash("sha256").update(text, "utf8").digest();
    this.db.prepare("INSERT INTO receipts(hash,text,created_at) VALUES(?,?,?) ON CONFLICT(hash) DO NOTHING")
      .run(key, text, new Date(this.now()).toISOString());
    return key.toString("hex");
  }

  /** The receipt text, verified against its hash, or null if there is no such receipt. */
  get(hash: string): string | null {
    const row = this.db.prepare("SELECT text FROM receipts WHERE hash=?").get(receiptKey(hash)) as { text: string } | undefined;
    if (!row) return null;
    if (createHash("sha256").update(row.text, "utf8").digest("hex") !== hash) throw new AppError("receipt_corrupt", `Receipt ${hash} does not match its hash`, 500);
    return row.text;
  }
}
