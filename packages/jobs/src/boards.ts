import { decodeEntities } from "./html.js";

/**
 * Recognising a company's job board from any address on it (its board page, a posting, an
 * apply page, an embed), so a link found anywhere can become a source for an adapter that
 * already exists. The board id is what that adapter's `boardId` expects.
 */
export type BoardRef = { adapterId: string; boardId: string; region?: "eu" };

const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const SUBDOMAIN = /^[a-z0-9-]{1,100}$/;
/** Subdomains a vendor keeps for itself (its app, marketing, help): never a company's board. */
const VENDOR_SUBDOMAINS = new Set(["www", "app", "api", "apps", "help", "support", "docs", "status", "blog", "developer", "developers",
  "marketing", "partner", "partners", "marketplace", "static", "cdn", "assets", "mail", "login", "auth", "admin", "demo", "go", "info"]);
const firstSegment = (url: URL): string | null => decodeURIComponent(url.pathname.split("/").filter(Boolean)[0] ?? "") || null;

type Rule = { host: RegExp; board: (url: URL, host: RegExpMatchArray) => BoardRef | null };
const RULES: Rule[] = [
  // Greenhouse: boards. and job-boards., and the embed's for= parameter. The EU hosts are not
  // read by the Greenhouse adapter (it uses the global board API), so they are left out.
  { host: /^(?:job-)?boards\.greenhouse\.io$/, board: url => {
    const segment = firstSegment(url);
    const token = segment === "embed" ? url.searchParams.get("for") : segment;
    return token && /^[A-Za-z0-9_-]{1,100}$/.test(token) ? { adapterId: "greenhouse", boardId: token } : null;
  } },
  { host: /^jobs\.(eu\.)?lever\.co$/, board: (url, host) => {
    const site = firstSegment(url);
    return site && NAME.test(site) ? { adapterId: "lever", boardId: site, ...(host[1] ? { region: "eu" as const } : {}) } : null;
  } },
  { host: /^jobs\.ashbyhq\.com$/, board: url => {
    const board = firstSegment(url);
    return board && NAME.test(board) && board !== "api" ? { adapterId: "ashby", boardId: board } : null;
  } },
  { host: /^apply\.workable\.com$/, board: url => {
    const account = firstSegment(url)?.toLowerCase();
    return account && SUBDOMAIN.test(account) && !["api", "j", "embed"].includes(account) ? { adapterId: "workable", boardId: account } : null;
  } },
  { host: /^ats\.rippling\.com$/, board: url => {
    // A locale may come first: ats.rippling.com/en-GB/<board>/jobs.
    const segments = url.pathname.split("/").filter(Boolean);
    const board = /^[a-z]{2}(?:-[A-Za-z]{2})?$/.test(segments[0] ?? "") && segments[1] ? segments[1] : segments[0];
    return board && SUBDOMAIN.test(board.toLowerCase()) ? { adapterId: "rippling", boardId: board.toLowerCase() } : null;
  } },
  { host: /^(?:jobs|careers)\.smartrecruiters\.com$/, board: url => {
    const company = firstSegment(url);
    return company && /^[A-Za-z0-9_-]{1,100}$/.test(company) && !["oneclick-ui", "sr-jobs", "widget"].includes(company.toLowerCase())
      ? { adapterId: "smartrecruiters", boardId: company } : null;
  } },
  { host: /^([a-z0-9-]+)\.breezy\.hr$/, board: (_url, host) => subdomainBoard("breezy", host[1]!) },
  { host: /^([a-z0-9-]+)\.teamtailor\.com$/, board: (_url, host) => subdomainBoard("teamtailor", host[1]!) },
  { host: /^([a-z0-9-]+)\.recruitee\.com$/, board: (_url, host) => subdomainBoard("recruitee", host[1]!) },
  // Personio's adapter takes the bare name for .de and the whole host for .com.
  { host: /^([a-z0-9-]+)\.jobs\.personio\.(de|com)$/, board: (url, host) =>
    VENDOR_SUBDOMAINS.has(host[1]!) ? null : { adapterId: "personio", boardId: host[2] === "de" ? host[1]! : url.hostname.toLowerCase() } },
];
function subdomainBoard(adapterId: string, name: string): BoardRef | null {
  return SUBDOMAIN.test(name) && !VENDOR_SUBDOMAINS.has(name) ? { adapterId, boardId: name } : null;
}

/** The board an address belongs to, or null when it is not on a board an adapter reads. */
export function boardFromUrl(value: string): BoardRef | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  for (const rule of RULES) {
    const match = host.match(rule.host);
    if (!match) continue;
    try { return rule.board(url, match); } catch { return null; }
  }
  return null;
}

/** One identity per board: adapter, region and board id, compared without case. */
export function boardKey(ref: BoardRef): string {
  return `${ref.adapterId}:${ref.region ?? "global"}:${ref.boardId.toLowerCase()}`;
}

/** Every http(s) address in a piece of HTML or plain text: link targets and bare addresses. */
export function urlsIn(text: string): string[] {
  const decoded = decodeEntities(text);
  const found = new Set<string>();
  for (const match of decoded.matchAll(/href\s*=\s*"([^"]+)"/gi)) found.add(match[1]!);
  for (const match of decoded.matchAll(/https?:\/\/[^\s"'<>()\[\]]+/gi)) found.add(match[0]!.replace(/[.,;:!?]+$/, ""));
  return [...found].filter(value => /^https?:\/\//i.test(value));
}
