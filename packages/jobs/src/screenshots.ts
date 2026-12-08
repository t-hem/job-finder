import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";

/**
 * Screenshots live in the database, not on disk: they are kept forever, and a folder of
 * images grows large and messy. Each one is a WebP image keyed by the SHA-256 of its bytes
 * (32 raw bytes). The table holds nothing else, so the large column never sits in a table
 * that is scanned for other reasons. Rows are immutable; storing the same image twice is a
 * no-op.
 *
 * Elsewhere a screenshot is referred to by its hash, as 64 lowercase hex characters.
 */
const HEX = /^[0-9a-f]{64}$/;

export function isWebp(image: Uint8Array): boolean {
  const bytes = Buffer.from(image.buffer, image.byteOffset, image.byteLength);
  return bytes.byteLength > 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP";
}

/** The 32-byte key for a hex hash; throws on anything that is not one. */
export function screenshotKey(hash: string): Buffer {
  if (!HEX.test(hash)) throw new AppError("invalid_hash", "A screenshot hash is 64 lowercase hex characters", 400);
  return Buffer.from(hash, "hex");
}

/** Hex form of a stored key (a column read back from SQLite), or null. */
export function screenshotHex(value: unknown): string | null {
  return value instanceof Uint8Array ? Buffer.from(value).toString("hex") : null;
}

/** A row with its BLOB hash keys (screenshots, receipts) as hex, for JSON and records. */
export function hexKeys<T extends Record<string, unknown>>(row: T): T {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, value instanceof Uint8Array ? screenshotHex(value) : value])) as T;
}

export class Screenshots {
  constructor(readonly db: DatabaseSync, readonly now: () => number = Date.now) {}

  /** Stores a WebP image and returns its hex hash. */
  put(image: Uint8Array): string {
    if (!isWebp(image)) throw new AppError("invalid_screenshot", "Screenshots are stored as WebP images", 400);
    const key = createHash("sha256").update(image).digest();
    this.db.prepare("INSERT INTO screenshots(hash,image,created_at) VALUES(?,?,?) ON CONFLICT(hash) DO NOTHING")
      .run(key, image, new Date(this.now()).toISOString());
    return key.toString("hex");
  }

  /** The image bytes, verified against their hash, or null if there is no such screenshot. */
  get(hash: string): Buffer | null {
    const row = this.db.prepare("SELECT image FROM screenshots WHERE hash=?").get(screenshotKey(hash)) as { image: Uint8Array } | undefined;
    if (!row) return null;
    const image = Buffer.from(row.image);
    if (createHash("sha256").update(image).digest("hex") !== hash) throw new AppError("screenshot_corrupt", `Screenshot ${hash} does not match its hash`, 500);
    return image;
  }
}

/** WebP cannot encode an image taller or wider than this many pixels. */
const WEBP_MAX = 16383;

/**
 * A full-page WebP screenshot. A page longer than WebP allows is captured from the top down to
 * that limit, and `truncated` says so.
 */
export async function webpScreenshot(page: import("puppeteer-core").Page): Promise<{ image: Uint8Array; truncated: boolean }> {
  const size = await page.evaluate("({ width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight })") as { width: number; height: number };
  const truncated = size.width > WEBP_MAX || size.height > WEBP_MAX;
  const image = truncated
    ? await page.screenshot({ type: "webp", quality: 80, clip: { x: 0, y: 0, width: Math.min(size.width, WEBP_MAX), height: Math.min(size.height, WEBP_MAX) }, captureBeyondViewport: true })
    : await page.screenshot({ type: "webp", quality: 80, fullPage: true });
  return { image: new Uint8Array(image), truncated };
}
