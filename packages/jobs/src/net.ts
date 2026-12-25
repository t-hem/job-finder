import { lookup } from "node:dns/promises";
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { SourceError } from "./errors.js";

export type HttpResponse = {
  url: string; status: number; contentType: string; body: string;
  fetchedAt: string; headers: Record<string, string>;
};
export interface HttpClient {
  get(url: string, options?: { timeoutMs?: number; maxBytes?: number; accept?: string }): Promise<HttpResponse>;
}

const PRIVATE_V4 = [
  [/^0\./, "this-network"], [/^10\./, "private"], [/^127\./, "loopback"],
  [/^169\.254\./, "link-local"], [/^172\.(1[6-9]|2[0-9]|3[01])\./, "private"],
  [/^192\.168\./, "private"], [/^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./, "cgnat"],
  [/^198\.1[89]\./, "benchmark"], [/^22[4-9]\./, "multicast"], [/^2[3-5][0-9]\./, "reserved"],
];
/** True for addresses a posting import must never reach unless explicitly permitted. */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return PRIVATE_V4.some(([pattern]) => (pattern as RegExp).test(address));
  if (version === 6) {
    const value = address.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
    if (mapped) return isPrivateAddress(mapped[1]!);
    // URL parsing canonicalizes dotted IPv4-mapped IPv6 to hexadecimal groups.
    const halves = value.split("::");
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const groups = (halves.length === 2 ? [...left, ...Array(8-left.length-right.length).fill("0"), ...right] : left).map(part => parseInt(part,16));
    if (groups.slice(0,5).every(part => part === 0) && groups[5] === 0xffff) {
      return isPrivateAddress([groups[6]! >> 8, groups[6]! & 255, groups[7]! >> 8, groups[7]! & 255].join("."));
    }
    if (value === "::" || value === "::1") return true;
    if (/^f[cd][0-9a-f]{2}:/.test(value)) return true;   // unique local fc00::/7
    if (/^fe[89ab][0-9a-f]:/.test(value)) return true;   // link local fe80::/10
    if (/^ff/.test(value) || groups.slice(0,6).every(part => part === 0)) return true;
    return false;
  }
  return true; // not an address at all: fail closed
}

/**
 * Validate an operator-supplied or adapter-supplied URL before any fetch or browser navigation.
 * `allowPrivate` exists only for the isolated local development fixture; production defaults false.
 */
export async function assertImportableUrl(value: string, options: { allowPrivate: boolean }): Promise<URL> {
  let url: URL;
  try { url = new URL(value); } catch { throw new SourceError("invalid_url", "Posting URL must be absolute", false); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new SourceError("invalid_url", "Only http(s) posting URLs are allowed", false);
  if (url.username || url.password) throw new SourceError("invalid_url", "Posting URLs must not contain credentials", false);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (options.allowPrivate) return url;
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) {
    throw new SourceError("url_not_permitted", `Refusing to fetch private host ${host}`, false);
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new SourceError("url_not_permitted", "Refusing to fetch a private or local address", false);
    return url;
  }
  let addresses: { address: string }[];
  try { addresses = await lookup(host, { all: true }); }
  catch { throw new SourceError("url_unresolvable", `Cannot resolve ${host}`, true); }
  if (addresses.length === 0) throw new SourceError("url_unresolvable", `Cannot resolve ${host}`, true);
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      throw new SourceError("url_not_permitted", `Refusing to fetch ${host}: it resolves to a private address`, false);
    }
  }
  return url;
}

export const MAX_REDIRECTS = 5;

/**
 * The DNS answer the connection itself uses, checked: every address must be public. Checking
 * a separate lookup first and then letting the request resolve again would let a hostile DNS
 * server answer differently the second time (DNS rebinding); here there is no second time.
 */
export function guardedLookup(allowPrivate: boolean): LookupFunction {
  return ((hostname: string, options: LookupOptions, callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) => {
    dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, []);
      const list = addresses as LookupAddress[];
      if (!allowPrivate && (list.length === 0 || list.some(entry => isPrivateAddress(entry.address)))) {
        const refused = Object.assign(new Error(`Refusing to connect to ${hostname}: it resolves to a private address`), { code: "EPRIVATE" });
        return callback(refused, []);
      }
      if (options.all) return callback(null, list);
      callback(null, list[0]!.address, list[0]!.family);
    });
  }) as LookupFunction;
}

type RawResponse = { status: number; headers: Record<string, string>; body: Readable };
/** One GET with no redirect handling, connecting only to addresses `guardedLookup` allows. */
function rawGet(url: URL, headers: Record<string, string>, allowPrivate: boolean, signal: AbortSignal): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? https : http).get(url, {
      headers: { ...headers, "accept-encoding": "gzip, deflate, br" }, signal, lookup: guardedLookup(allowPrivate),
      // A fresh connection per request: a pooled socket must not carry one host's check to another.
      agent: false,
    }, response => {
      const flat: Record<string, string> = {};
      for (const [key, value] of Object.entries(response.headers)) if (value !== undefined) flat[key] = Array.isArray(value) ? value.join(", ") : value;
      const encoding = (flat["content-encoding"] ?? "").trim().toLowerCase();
      const decoded = encoding === "gzip" || encoding === "x-gzip" ? response.pipe(zlib.createGunzip())
        : encoding === "deflate" ? response.pipe(zlib.createInflate())
        : encoding === "br" ? response.pipe(zlib.createBrotliDecompress()) : response;
      if (decoded !== response) response.on("error", error => decoded.destroy(error));
      resolve({ status: response.statusCode ?? 0, headers: flat, body: decoded });
    });
    request.on("error", reject);
  });
}

/**
 * A whole job board in one response (Greenhouse with content, Ashby, Lever) runs to tens of
 * megabytes at a large employer: 47 MB for 2,600 postings. Its listing gets more room than a
 * single page does.
 */
export const BOARD_LISTING = { maxBytes: 128 * 1024 * 1024, timeoutMs: 120_000 } as const;

/**
 * Fetch text with an SSRF guard on every hop. Redirects are followed manually so the
 * private-address check cannot be bypassed by a redirect into the local network, and the
 * connection uses exactly the addresses that were checked.
 */
export class FetchHttpClient implements HttpClient {
  constructor(private readonly options: { allowPrivate: boolean; timeoutMs?: number; maxBytes?: number; userAgent?: string }) {}
  async get(value: string, options: { timeoutMs?: number; maxBytes?: number; accept?: string } = {}): Promise<HttpResponse> {
    const timeoutMs = options.timeoutMs ?? this.options.timeoutMs ?? 15_000;
    const maxBytes = options.maxBytes ?? this.options.maxBytes ?? 8 * 1024 * 1024;
    let current = value;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const url = await assertImportableUrl(current, { allowPrivate: this.options.allowPrivate });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await rawGet(url, { accept: options.accept ?? "application/json, text/html;q=0.9, */*;q=0.5", "user-agent": this.options.userAgent ?? "switchboard-jobs/0.1 (local personal use)" },
          this.options.allowPrivate, controller.signal);
        const location = response.headers["location"];
        if (response.status >= 300 && response.status < 400 && location) {
          response.body.destroy();
          if (hop === MAX_REDIRECTS) throw new SourceError("too_many_redirects", "Posting redirected too many times", false);
          current = new URL(location, url).toString();
          continue;
        }
        const contentType = response.headers["content-type"] ?? "";
        if (Number(response.headers["content-length"] ?? "0") > maxBytes) {
          response.body.destroy();
          throw new SourceError("response_too_large", "Posting response exceeds the configured size limit", false);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += (chunk as Buffer).byteLength;
          if (size > maxBytes) {
            response.body.destroy();
            throw new SourceError("response_too_large", "Posting response exceeds the configured size limit", false);
          }
          chunks.push(chunk as Buffer);
        }
        return {
          url: url.toString(), status: response.status, contentType,
          body: Buffer.concat(chunks, size).toString("utf8"), fetchedAt: new Date().toISOString(),
          headers: response.headers,
        };
      } catch (error) {
        if (error instanceof SourceError) throw error;
        if ((error as { code?: string }).code === "EPRIVATE") throw new SourceError("url_not_permitted", (error as Error).message, false);
        throw new SourceError("source_unreachable", controller.signal.aborted ? "Posting request timed out" : "Posting request failed", true);
      } finally { clearTimeout(timer); }
    }
    throw new SourceError("too_many_redirects", "Posting redirected too many times", false);
  }
}

/**
 * Retry only explicitly retryable failures, with bounded attempts. A server-provided
 * `retryAfterMs` (HTTP 429 `Retry-After`) is honoured, capped so a hostile header cannot
 * park a worker for hours.
 */
export const MAX_RETRY_AFTER_MS = 30_000;
export async function withRetries<T>(maxRetries: number, action: (attempt: number) => Promise<T>, sleepMs = 400): Promise<T> {
  const attempts = Math.max(0, Math.min(maxRetries, 5)) + 1;
  let last: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { return await action(attempt); }
    catch (error) {
      last = error;
      if (!(error instanceof SourceError) || !error.retryable || attempt === attempts) throw error;
      const delay = error.retryAfterMs === undefined
        ? sleepMs * attempt
        : Math.min(Math.max(0, error.retryAfterMs), MAX_RETRY_AFTER_MS);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw last;
}

/** Parse an HTTP `Retry-After` header (seconds or a date) into milliseconds. */
export function retryAfterMs(headers: Record<string, string>, now = Date.now()): number | undefined {
  const value = headers["retry-after"];
  if (!value) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}
