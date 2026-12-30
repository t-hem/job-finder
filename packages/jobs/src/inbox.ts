import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";
import path from "node:path";
import { htmlToText } from "./html.js";

/**
 * The code inbox: a mailbox of its own (not your personal one) that your mail forwards a
 * site's emailed codes to. A send waiting for a code reads it here, so it can finish while
 * you are away. Read-only: the mailbox is opened with EXAMINE and messages are fetched with
 * BODY.PEEK, so nothing is marked read, moved or deleted.
 *
 * Its settings are in data/email-inbox.json: { host, port?, user, password }. The password is
 * yours to put there; it is never logged or returned by the API.
 */
export type InboxConfig = { host: string; port?: number; user: string; password: string; /** Tests only: a plain connection. */ tls?: boolean };
export type InboxMessage = { uid: number; receivedAt: Date; from: string; subject: string; text: string };
export type FoundCode = { code: string; uid: number; receivedAt: Date; subject: string };

export const INBOX_FILE = "email-inbox.json";
/** The inbox settings, or null when the file is absent or has no password yet. */
export function readInboxConfig(dir: string): InboxConfig | null {
  const file = path.join(dir, INBOX_FILE);
  if (!fs.existsSync(file)) return null;
  const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<InboxConfig>;
  if (typeof value.host !== "string" || typeof value.user !== "string" || typeof value.password !== "string" || !value.host || !value.user || !value.password) return null;
  return { host: value.host, user: value.user, password: value.password, ...(typeof value.port === "number" ? { port: value.port } : {}) };
}

// ---------- a minimal IMAP client: just enough to read recent messages ----------

class ImapConnection {
  private buffer = Buffer.alloc(0);
  private waiters: (() => void)[] = [];
  private closed: Error | null = null;
  private counter = 0;
  private constructor(private readonly socket: net.Socket) {
    socket.on("data", chunk => { this.buffer = Buffer.concat([this.buffer, chunk]); this.wake(); });
    const fail = (error: Error) => { this.closed ??= error; this.wake(); };
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("The mail server closed the connection")));
  }
  private wake(): void { const waiting = this.waiters; this.waiters = []; for (const resolve of waiting) resolve(); }
  private async more(deadline: number): Promise<void> {
    if (this.closed) throw this.closed;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("The mail server did not answer in time");
    await new Promise<void>(resolve => { const timer = setTimeout(resolve, left); this.waiters.push(() => { clearTimeout(timer); resolve(); }); });
  }
  static async open(config: InboxConfig, timeoutMs: number): Promise<ImapConnection> {
    const port = config.port ?? 993;
    const socket = config.tls === false ? net.connect({ host: config.host, port }) : tls.connect({ host: config.host, port, servername: config.host });
    const connection = new ImapConnection(socket);
    await connection.line(Date.now() + timeoutMs); // the greeting
    return connection;
  }
  /** One line, without its CRLF. */
  private async line(deadline: number): Promise<string> {
    for (;;) {
      const end = this.buffer.indexOf("\r\n");
      if (end >= 0) { const text = this.buffer.subarray(0, end).toString("latin1"); this.buffer = this.buffer.subarray(end + 2); return text; }
      await this.more(deadline);
    }
  }
  private async bytes(count: number, deadline: number): Promise<Buffer> {
    while (this.buffer.length < count) await this.more(deadline);
    const out = this.buffer.subarray(0, count); this.buffer = this.buffer.subarray(count); return out;
  }
  /**
   * Sends a command and collects its untagged responses: each as its text, with any literals
   * ({n} followed by n bytes) kept in order. Throws on NO/BAD.
   */
  async command(text: string, timeoutMs: number, shown = text): Promise<{ text: string; literals: Buffer[] }[]> {
    const tag = `j${++this.counter}`;
    const deadline = Date.now() + timeoutMs;
    this.socket.write(`${tag} ${text}\r\n`);
    const responses: { text: string; literals: Buffer[] }[] = [];
    for (;;) {
      let line = await this.line(deadline);
      if (line.startsWith(`${tag} `)) {
        const status = line.slice(tag.length + 1);
        if (!status.startsWith("OK")) throw new Error(`The mail server refused ${shown.split(" ")[0]}: ${status.replace(/^(NO|BAD)\s*/, "")}`);
        return responses;
      }
      const response = { text: "", literals: [] as Buffer[] };
      for (;;) {
        const literal = /\{(\d+)\}$/.exec(line);
        response.text += line;
        if (!literal) break;
        response.literals.push(await this.bytes(Number(literal[1]), deadline));
        line = await this.line(deadline);
      }
      responses.push(response);
    }
  }
  close(): void { this.socket.end(); this.socket.destroy(); }
}
const quote = (value: string): string => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Messages that arrived since `since` (newest first, at most `limit`), read without marking them read. */
export async function recentMessages(config: InboxConfig, since: Date, options: { limit?: number; timeoutMs?: number } = {}): Promise<InboxMessage[]> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const connection = await ImapConnection.open(config, timeoutMs);
  try {
    await connection.command(`LOGIN ${quote(config.user)} ${quote(config.password)}`, timeoutMs, "LOGIN");
    await connection.command("EXAMINE INBOX", timeoutMs);
    // SEARCH SINCE is by day; the exact time is checked below.
    const day = new Date(since.getTime() - 86_400_000);
    const found = await connection.command(`UID SEARCH SINCE ${day.getUTCDate()}-${MONTHS[day.getUTCMonth()]}-${day.getUTCFullYear()}`, timeoutMs);
    const uids = found.flatMap(entry => /^\* SEARCH\b/.test(entry.text) ? entry.text.replace(/^\* SEARCH/, "").trim().split(/\s+/).filter(Boolean).map(Number) : [])
      .sort((a, b) => b - a).slice(0, options.limit ?? 20);
    if (!uids.length) return [];
    const fetched = await connection.command(`UID FETCH ${uids.join(",")} (UID INTERNALDATE BODY.PEEK[])`, timeoutMs);
    await connection.command("LOGOUT", timeoutMs).catch(() => undefined);
    return fetched.flatMap(entry => {
      const uid = Number(/\bUID (\d+)/.exec(entry.text)?.[1]);
      const date = /INTERNALDATE "([^"]+)"/.exec(entry.text)?.[1];
      const raw = entry.literals[0];
      if (!uid || !date || !raw) return [];
      const receivedAt = new Date(date.replace(/^(\d{1,2})-(\w{3})-(\d{4}) /, "$2 $1 $3 "));
      if (Number.isNaN(receivedAt.getTime()) || receivedAt < since) return [];
      const message = parseMessage(raw);
      return [{ uid, receivedAt, from: message.headers.get("from") ?? "", subject: message.headers.get("subject") ?? "", text: message.text }];
    }).sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());
  } finally { connection.close(); }
}

// ---------- reading a message: headers, MIME parts, encodings ----------

function decodeWords(value: string): string {
  // Adjacent encoded words are one piece of text: the space between them is not part of it.
  return value.replace(/\?=\s+=\?/g, "?==?").replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (_all, charset: string, kind: string, data: string) => {
    const bytes = kind.toUpperCase() === "B" ? Buffer.from(data, "base64") : Buffer.from(qp(data.replace(/_/g, " ")), "latin1");
    return decode(bytes, charset);
  });
}
function qp(text: string): string {
  return text.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}
function decode(bytes: Buffer, charset = "utf-8"): string {
  try { return new TextDecoder(charset.trim().toLowerCase() || "utf-8").decode(bytes); } catch { return bytes.toString("latin1"); }
}
function splitHeaders(raw: Buffer): { headers: Map<string, string>; body: Buffer } {
  const end = raw.indexOf("\r\n\r\n") >= 0 ? raw.indexOf("\r\n\r\n") : raw.indexOf("\n\n");
  const head = (end >= 0 ? raw.subarray(0, end) : raw).toString("latin1").replace(/\r?\n[ \t]+/g, " ");
  const body = end >= 0 ? raw.subarray(end + (raw[end] === 13 ? 4 : 2)) : Buffer.alloc(0);
  const headers = new Map<string, string>();
  for (const line of head.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0) { const key = line.slice(0, colon).trim().toLowerCase(); if (!headers.has(key)) headers.set(key, decodeWords(line.slice(colon + 1).trim())); }
  }
  return { headers, body };
}
const param = (header: string, name: string): string | null => new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, "i").exec(header)?.slice(1).find(Boolean) ?? null;

/** A message's headers and its readable text: plain parts as they are, HTML parts as text. */
export function parseMessage(raw: Buffer): { headers: Map<string, string>; text: string } {
  const { headers, body } = splitHeaders(raw);
  const texts: string[] = [];
  const walk = (partHeaders: Map<string, string>, partBody: Buffer, depth: number): void => {
    const type = partHeaders.get("content-type") ?? "text/plain";
    const boundary = param(type, "boundary");
    if (/^multipart\//i.test(type) && boundary && depth < 5) {
      const marker = `--${boundary}`;
      const parts = partBody.toString("latin1").split(marker).slice(1);
      for (const part of parts) {
        if (part.startsWith("--")) break;
        const inner = splitHeaders(Buffer.from(part.replace(/^\r?\n/, ""), "latin1"));
        walk(inner.headers, inner.body, depth + 1);
      }
      return;
    }
    if (!/^text\/(plain|html)/i.test(type)) return;
    const encoding = (partHeaders.get("content-transfer-encoding") ?? "").toLowerCase();
    const bytes = encoding === "base64" ? Buffer.from(partBody.toString("latin1").replace(/\s+/g, ""), "base64")
      : encoding === "quoted-printable" ? Buffer.from(qp(partBody.toString("latin1")), "latin1") : partBody;
    const text = decode(bytes, param(type, "charset") ?? "utf-8");
    texts.push(/^text\/html/i.test(type) ? htmlToText(text) : text);
  };
  walk(headers, body, 0);
  return { headers, text: texts.join("\n") };
}

// ---------- finding a site's code ----------

/**
 * The security code in a Greenhouse email: an 8-character code of letters and digits, on its
 * own line or right after the word "code". An ordinary lowercase word is never taken for one.
 */
export function codeIn(text: string, length = 8): string | null {
  const token = new RegExp(`^[A-Za-z0-9]{${length}}$`);
  const plausible = (candidate: string) => token.test(candidate) && !/^[a-z]+$/.test(candidate) && !/^[A-Z][a-z]+$/.test(candidate);
  for (const line of text.split(/\r?\n/).map(entry => entry.trim())) if (plausible(line)) return line;
  for (const match of text.matchAll(new RegExp(`code\\b[^A-Za-z0-9]{1,40}([A-Za-z0-9]{${length}})\\b`, "gi"))) if (plausible(match[1]!)) return match[1]!;
  return null;
}
/** Legal suffixes left off a company's name before it is looked for: "Acme Robotics, Inc." is "acme robotics". */
const SUFFIXES = new Set(["inc", "llc", "ltd", "limited", "corp", "corporation", "co", "gmbh", "ag", "sa", "plc", "bv", "oy", "ab"]);
const plain = (text: string): string => ` ${text.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;
/** The company's name as it is looked for: plain words, legal suffixes at the end left off. */
export function companyPhrase(company: string): string {
  const words = plain(company).trim().split(" ").filter(Boolean);
  while (words.length > 1 && SUFFIXES.has(words[words.length - 1]!)) words.pop();
  return words.join(" ");
}
/**
 * Whether a message is a Greenhouse code email for this company: the company's whole name
 * appears, as whole words, in its subject or text (never just the sender's address). A word
 * of the name on its own ("US" in "US Bank", "In" in "In Touch") is not enough, and a name
 * with nothing to look for matches no email: the code is then asked of you.
 */
export function isCodeEmailFor(message: Pick<InboxMessage, "from" | "subject" | "text">, company: string): boolean {
  const all = `${message.from}\n${message.subject}\n${message.text}`.toLowerCase();
  if (!/greenhouse/.test(all) || !/code/.test(all)) return false;
  const phrase = companyPhrase(company);
  if (!phrase || SUFFIXES.has(phrase)) return false;
  return plain(`${message.subject}\n${message.text}`).includes(` ${phrase} `);
}

/** The newest code emailed for this company since `since`, skipping codes already tried. */
export async function findCode(config: InboxConfig, input: { since: Date; company: string; exclude?: string[] }, read: typeof recentMessages = recentMessages): Promise<FoundCode | null> {
  for (const message of await read(config, input.since)) {
    if (!isCodeEmailFor(message, input.company)) continue;
    const code = codeIn(`${message.subject}\n${message.text}`);
    if (code && !(input.exclude ?? []).includes(code)) return { code, uid: message.uid, receivedAt: message.receivedAt, subject: message.subject };
  }
  return null;
}
