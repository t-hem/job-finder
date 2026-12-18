/**
 * Recognising one job under different addresses.
 *
 * - **Posting keys** are certain: an ATS gives each posting an id that appears in every URL for
 *   it (its board page, its apply page, an embed on the employer's own site, a regional host).
 *   Two URLs with the same key are the same posting, so they become one job.
 * - **Match keys** (company and title, normalised) only make two jobs *possibly* the same: a
 *   company that moved ATS, a manual import from an aggregator, or two openings with one title.
 *   Those stay separate and are put to the operator when their text is near-identical and their
 *   locations do not rule it out.
 */

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

type Rule = { host: RegExp; path?: RegExp; key: (host: RegExpMatchArray, path: RegExpMatchArray | null) => string | null };
const RULES: Rule[] = [
  // Greenhouse job ids are global: boards., job-boards., the EU hosts and the embed all share them.
  { host: /^(?:job-)?boards(?:\.eu)?\.greenhouse\.io$/, path: /^\/[^/]+\/jobs\/(\d+)/, key: (_h, p) => `greenhouse:${p![1]}` },
  { host: /^(?:job-)?boards(?:\.eu)?\.greenhouse\.io$/, path: /^\/embed\/job_app$/, key: () => null }, // token= below
  { host: /^jobs(?:\.eu)?\.lever\.co$/, path: new RegExp(`^/[^/]+/(${UUID})`, "i"), key: (_h, p) => `lever:${p![1]!.toLowerCase()}` },
  { host: /^jobs\.ashbyhq\.com$/, path: new RegExp(`^/[^/]+/(${UUID})`, "i"), key: (_h, p) => `ashby:${p![1]!.toLowerCase()}` },
  { host: /^apply\.workable\.com$/, path: /^\/[^/]+\/j\/([0-9a-z]{6,})/i, key: (_h, p) => `workable:${p![1]!.toUpperCase()}` },
  { host: /^(?:jobs|careers)\.smartrecruiters\.com$/, path: /^\/[^/]+\/(\d{6,})/, key: (_h, p) => `smartrecruiters:${p![1]}` },
  { host: /^careers\.teksystems\.com$/, path: /^\/[a-z]{2}\/[a-z]{2}\/job\/(JP-\d+)/i, key: (_h, p) => `teksystems:${p![1]!.toUpperCase()}` },
  { host: /^(?:www\.)?apexsystems\.com$/, path: /^\/job\/(\d+)_/, key: (_h, p) => `apex:${p![1]}` },
  { host: /^ats\.rippling\.com$/, path: new RegExp(`^/[^/]+/jobs/(${UUID})`, "i"), key: (_h, p) => `rippling:${p![1]!.toLowerCase()}` },
  // These ids are only unique within one company's site, so the site is part of the key.
  { host: /^([a-z0-9-]+)\.breezy\.hr$/, path: /^\/p\/([0-9a-f]{8,})/i, key: (h, p) => `breezy:${h[1]}:${p![1]!.toLowerCase()}` },
  { host: /^([a-z0-9-]+)\.teamtailor\.com$/, path: /^\/jobs\/(\d+)/, key: (h, p) => `teamtailor:${h[1]}:${p![1]}` },
  { host: /^([a-z0-9-]+)\.jobs\.personio\.(?:de|com)$/, path: /^\/job\/(\d+)/, key: (h, p) => `personio:${h[1]}:${p![1]}` },
  { host: /^([a-z0-9-]+)\.recruitee\.com$/, path: /^\/o\/([^/]+)/, key: (h, p) => `recruitee:${h[1]}:${p![1]!.toLowerCase()}` },
];
/** Query parameters an employer's own careers page uses to embed one ATS posting. */
const EMBED_PARAMS: [string, RegExp, (value: string) => string][] = [
  ["gh_jid", /^\d+$/, value => `greenhouse:${value}`],
  ["ashby_jid", new RegExp(`^${UUID}$`, "i"), value => `ashby:${value.toLowerCase()}`],
];

/** Every ATS posting key the URL names, most specific first. Empty for any other address. */
export function postingKeys(value: string): string[] {
  let url: URL;
  try { url = new URL(value); } catch { return []; }
  const host = url.hostname.toLowerCase(), keys: string[] = [];
  for (const rule of RULES) {
    const h = host.match(rule.host);
    if (!h) continue;
    const p = rule.path ? url.pathname.match(rule.path) : null;
    if (rule.path && !p) continue;
    const key = rule.key(h, p);
    if (key) keys.push(key);
  }
  if (/greenhouse\.io$/.test(host) && /^\d+$/.test(url.searchParams.get("token") ?? "")) keys.push(`greenhouse:${url.searchParams.get("token")}`);
  for (const [param, shape, key] of EMBED_PARAMS) {
    const found = url.searchParams.get(param);
    if (found && shape.test(found)) keys.push(key(found));
  }
  return [...new Set(keys)];
}

const COMPANY_SUFFIX = /\b(?:inc|incorporated|llc|ltd|limited|gmbh|ag|sa|sas|bv|plc|corp|corporation|co|company|group|holdings?)\b\.?/g;
const words = (value: string): string => value.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Company and title reduced to what two listings of one job share. */
export function matchKey(company: string, title: string): string {
  const who = words(company).replace(COMPANY_SUFFIX, " ").replace(/\s+/g, " ").trim() || words(company);
  // "(Remote)", "- Berlin" and similar decorations differ between listings of one job.
  const what = words(title.replace(/\([^)]*\)|\[[^\]]*\]/g, " "));
  return `${who}|${what}`;
}

/** Word-trigram overlap of two texts (Jaccard), 0–1. Short or empty texts compare as 0. */
export function textSimilarity(a: string, b: string): number {
  const grams = (text: string): Set<string> => {
    const tokens = words(text).split(" ").filter(Boolean), out = new Set<string>();
    for (let i = 0; i + 2 < tokens.length; i++) out.add(`${tokens[i]} ${tokens[i + 1]} ${tokens[i + 2]}`);
    return out;
  };
  const x = grams(a), y = grams(b);
  if (x.size < 5 || y.size < 5) return 0;
  let shared = 0;
  for (const gram of x) if (y.has(gram)) shared++;
  return shared / (x.size + y.size - shared);
}

const PLACE_NOISE = new Set(["remote", "hybrid", "onsite", "on", "site", "office", "and", "or", "the", "of", "in", "usa", "us", "united", "states", "uk", "eu"]);
/**
 * False only when both listings name places and none of them are shared: the same title in
 * Berlin and in Toronto is two openings. Unknown or remote-only locations rule nothing out.
 */
export function locationsCompatible(a: string | null, b: string | null): boolean {
  const places = (value: string | null): Set<string> => new Set(words(value ?? "").split(" ").filter(token => token.length > 1 && !PLACE_NOISE.has(token)));
  const x = places(a), y = places(b);
  if (!x.size || !y.size) return true;
  for (const place of x) if (y.has(place)) return true;
  return false;
}

/** Near-identical text: the same posting copied, give or take a footer or a reformatting. */
export const SAME_TEXT = 0.6;
