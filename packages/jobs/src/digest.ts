import fs from "node:fs";
import { createHash } from "node:crypto";

/** SHA-256 of some bytes, as 64 lowercase hex characters. */
export const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** fsyncs a directory so a file created or renamed in it survives a crash. */
export function flushDirectory(dir: string): void {
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
