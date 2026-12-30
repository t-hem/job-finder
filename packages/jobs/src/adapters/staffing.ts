import { decodeEntities, htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { titleWanted } from "../filtering.js";
import { BOARD_LISTING, retryAfterMs, type HttpClient } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";

/**
 * Staffing firms' own career sites, read from their sitemaps: TEKsystems and Everforth Apex
 * (Apex Systems). Each lists its open postings in a sitemap whose addresses carry the job's
 * title, and each posting's page states the job (TEKsystems as schema.org JobPosting data,
 * Apex in a labelled details panel).
 *
 * A title the source's title filters would refuse is not fetched; a posting already stored
 * from this source is taken as stored rather than fetched again, so a daily scan reads only
 * the new ones.
 *
 * Discovery only: both apply through their own application sites (TEKsystems behind an
 * account, Apex through a separate application form), for which there is no form adapter.
 */
export const staffingCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: false, upload: false, submit: false, reconcile: false,
};

type Site = {
  company: string;
  /** Sitemaps to read; an index's own sitemaps are followed. */
  sitemaps: string[];
  /** A posting's address: its id and the title words in it. */
  posting: RegExp;
  parse(html: string, url: string, id: string, config: SourceConfig): PostingInput | null;
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** The page's schema.org JobPosting, if it states one. */
export function jobPostingData(html: string): Record<string, unknown> | null {
  for (const match of html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: unknown;
    try { data = JSON.parse(match[1]!); } catch { continue; }
    const candidates = [data, ...(Array.isArray(data) ? data : []), ...(Array.isArray(record(data)["@graph"]) ? record(data)["@graph"] as unknown[] : [])];
    const found = candidates.find(item => record(item)["@type"] === "JobPosting");
    if (found) return record(found);
  }
  return null;
}

/** "Madison, Wisconsin, USA" from a JobPosting's location(s). */
function placeOf(posting: Record<string, unknown>): string | null {
  const places = Array.isArray(posting["jobLocation"]) ? posting["jobLocation"] as unknown[] : [posting["jobLocation"]];
  const named = places.map(place => {
    const address = record(record(place)["address"]);
    return [text(address["addressLocality"]), text(address["addressRegion"]), text(address["addressCountry"])].filter(Boolean).join(", ");
  }).filter(Boolean);
  const remote = posting["jobLocationType"] === "TELECOMMUTE" ? "Remote" : null;
  return [...new Set(named)].join(" / ") ? [[...new Set(named)].join(" / "), remote].filter(Boolean).join(" / ") : remote;
}

const TYPES: Record<string, string> = { FULL_TIME: "Full-time", PART_TIME: "Part-time", CONTRACTOR: "Contract", TEMPORARY: "Temporary", INTERN: "Internship", PER_DIEM: "Per diem", OTHER: "Other" };

/** The JSON object assigned at `marker` in a page's script ("phApp.ddo = {…}"), read to its closing brace. */
export function assignedObject(html: string, marker: string): Record<string, unknown> | null {
  const at = html.indexOf(marker);
  if (at < 0) return null;
  const start = html.indexOf("{", at + marker.length);
  if (start < 0) return null;
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < html.length; index++) {
    const char = html[index];
    if (quoted) { if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false; continue; }
    if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) {
      try { return record(JSON.parse(html.slice(start, index + 1))); } catch { return null; }
    }
  }
  return null;
}

/**
 * A Phenom career site's posting (TEKsystems): the job its page script carries
 * (`phApp.ddo.jobDetail.data.job`), else its schema.org JobPosting.
 */
export function parseTeksystems(html: string, url: string, id: string, config: SourceConfig): PostingInput | null {
  const job = record(record(record(assignedObject(html, "phApp.ddo")?.["jobDetail"])["data"])["job"]);
  const jobTitle = text(job["title"]);
  if (jobTitle) {
    const description = text(job["description"]);
    const remote = /remote/i.test(String(job["remoteOnsite"] ?? "")) ? "Remote" : /hybrid/i.test(String(job["remoteOnsite"] ?? "")) ? "Hybrid" : null;
    const place = text(job["cityStateCountry"]) ?? text(job["location"]);
    return {
      externalId: id, originalUrl: url, canonicalUrl: url, company: config.companyName, title: decodeEntities(jobTitle),
      location: [place, remote].filter(Boolean).join(" / ") || null,
      descriptionText: description ? htmlToText(description) : "", descriptionHtml: description,
      department: text(job["category"]) ?? null,
      employmentType: text(job["type"]),
      postedAt: text(job["postedDate"]) ?? text(job["dateCreated"]),
    };
  }
  const posting = jobPostingData(html);
  const title = text(posting?.["title"]);
  if (!posting || !title) return null;
  const description = text(posting["description"]);
  const types = (Array.isArray(posting["employmentType"]) ? posting["employmentType"] : [posting["employmentType"]]).map(text).filter((type): type is string => Boolean(type));
  return {
    externalId: id, originalUrl: url, canonicalUrl: url, company: config.companyName, title: decodeEntities(title),
    location: placeOf(posting),
    descriptionText: description ? htmlToText(description) : "", descriptionHtml: description,
    department: null,
    employmentType: types.length ? types.map(type => TYPES[type] ?? type).join(", ") : null,
    postedAt: text(posting["datePosted"]),
  };
}

/** Apex's details panel: "Employee Type: Contract", "Location: Fremont, CA, US", … */
export function apexDetails(html: string): Record<string, string> {
  const details: Record<string, string> = {};
  for (const match of html.matchAll(/job-details__meta-label"[^>]*>([\s\S]*?)<\/[^>]+>[\s\S]*?job-details__meta-value"[^>]*>([\s\S]*?)<\/(?:div|span|p)>/g)) {
    const label = decodeEntities(match[1]!.replace(/<[^>]+>/g, "")).replace(/:\s*$/, "").trim();
    const value = decodeEntities(match[2]!.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
    if (label && value) details[label] = value;
  }
  return details;
}

export function parseApex(html: string, url: string, id: string, config: SourceConfig): PostingInput | null {
  const title = /<h1[^>]*job-details__header-title[^>]*>([\s\S]*?)<\/h1>/.exec(html)?.[1];
  // The description runs from its container to the sidebar that follows it.
  const start = html.indexOf('class="job-details__description"');
  const end = html.indexOf('"job-details__sidebar', start);
  if (!title || start < 0) return null;
  const inner = html.slice(html.indexOf(">", start) + 1, end > start ? html.lastIndexOf("<div", end) : undefined);
  const details = apexDetails(html);
  const posted = details["Date Posted"] ? new Date(`${details["Date Posted"]} 12:00 UTC`) : null;
  const pay = details["Pay Range"] ? `<p><strong>Pay range:</strong> ${details["Pay Range"]}</p>` : "";
  const descriptionHtml = `${inner.trim()}${pay}`;
  return {
    externalId: id, originalUrl: url, canonicalUrl: url, company: config.companyName,
    title: decodeEntities(title.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim(),
    location: details["Location"] ?? null,
    descriptionText: htmlToText(descriptionHtml), descriptionHtml,
    department: details["Job Type"] ?? null,
    employmentType: details["Employee Type"] ?? null,
    postedAt: posted && !Number.isNaN(posted.getTime()) ? posted.toISOString() : null,
  };
}

export const STAFFING_SITES: Record<string, Site> = {
  teksystems: {
    company: "TEKsystems",
    sitemaps: ["https://careers.teksystems.com/us/en/sitemap_index.xml"],
    posting: /^https:\/\/careers\.teksystems\.com\/us\/en\/job\/(JP-\d+)\/([^/?#]+)/,
    parse: parseTeksystems,
  },
  apex: {
    company: "Apex Systems",
    sitemaps: ["https://www.apexsystems.com/jobs-sitemap.xml"],
    posting: /^https:\/\/www\.apexsystems\.com\/job\/(\d+)_[a-z]+\/([^/?#]+)/,
    parse: parseApex,
  },
};

/** Postings fetched per discovery page; each costs one request. */
const PAGE = 25;
/** The sitemap is read once per scan, not once per page. */
const LISTING_TTL_MS = 30 * 60_000;
/** Per HTTP client (one per service), so separate clients never share a listing. */
const listings = new WeakMap<HttpClient, Map<string, { at: number; urls: { url: string; id: string; title: string }[] }>>();

async function getText(http: HttpClient, url: string, accept: string, large = false): Promise<string | null> {
  const response = await http.get(url, { accept, ...(large ? BOARD_LISTING : {}) });
  if (response.status === 429) throw new SourceError("rate_limited", `${new URL(url).hostname} rate limited the request`, true, retryAfterMs(response.headers));
  if (response.status === 404 || response.status === 410) return null;
  if (response.status === 403) throw new SourceError("blocked", `${new URL(url).hostname} refused the request (HTTP 403)`, false);
  if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `${new URL(url).hostname} returned HTTP ${response.status}`, response.status >= 500);
  return response.body;
}

/** Every address in a sitemap or sitemap index (followed one level). */
export function sitemapLocations(xml: string): string[] {
  return [...xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)/g)].map(match => decodeEntities(match[1]!));
}

async function listing(http: HttpClient, key: string, site: Site, now: number): Promise<{ url: string; id: string; title: string }[]> {
  const cache = listings.get(http) ?? new Map<string, { at: number; urls: { url: string; id: string; title: string }[] }>();
  listings.set(http, cache);
  const cached = cache.get(key);
  if (cached && now - cached.at < LISTING_TTL_MS) return cached.urls;
  const urls: { url: string; id: string; title: string }[] = [], seen = new Set<string>();
  const pending = [...site.sitemaps];
  for (let depth = 0; pending.length && depth < 50; depth++) {
    const xml = await getText(http, pending.shift()!, "application/xml,text/xml", true);
    if (xml === null) continue;
    for (const loc of sitemapLocations(xml)) {
      if (/<sitemapindex/i.test(xml)) { pending.push(loc); continue; }
      const match = site.posting.exec(loc);
      if (!match || seen.has(match[1]!)) continue;
      seen.add(match[1]!);
      let words: string;
      try { words = decodeURIComponent(match[2]!); } catch { words = match[2]!; }
      urls.push({ url: loc, id: match[1]!, title: words.replace(/[-_+]+/g, " ").trim() });
    }
  }
  if (!urls.length) throw new SourceError("malformed_response", `${site.company}'s sitemap listed no postings`, true);
  cache.set(key, { at: now, urls });
  return urls;
}

export class StaffingAdapter implements SourceAdapter {
  readonly id = "staffing";
  readonly version = "1";
  readonly capabilities = staffingCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput {
    const item = record(entry);
    const site = STAFFING_SITES[config.boardId];
    const parsed = site && typeof item["html"] === "string" && typeof item["url"] === "string"
      ? site.parse(item["html"], item["url"], String(item["id"] ?? ""), config) : null;
    if (!parsed) throw new SourceError("malformed_posting", "Staffing posting could not be read", false);
    return parsed;
  }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    const site = STAFFING_SITES[config.boardId];
    if (!site) throw new SourceError("invalid_source", `No staffing site named ${config.boardId}; known: ${Object.keys(STAFFING_SITES).join(", ")}`, false);
    const all = await listing(context.http, config.boardId, site, Date.now());
    const wanted = all.filter(entry => titleWanted(entry.title, config.filters));
    const offset = Math.max(0, Math.floor(Number(record(context.checkpoint)["offset"] ?? 0)) || 0);
    const limit = context.cap && context.cap > 0 ? Math.min(PAGE, context.cap) : PAGE;
    const postings: PostingInput[] = [];
    let index = offset, fetched = 0;
    for (; index < wanted.length && fetched < limit && postings.length < (context.cap ?? Infinity); index++) {
      const entry = wanted[index]!;
      const stored = context.known?.(entry.id);
      if (stored) { postings.push(stored); continue; }
      fetched++;
      const html = await getText(context.http, entry.url, "text/html");
      if (html === null) continue; // closed since the sitemap was written
      const posting = site.parse(html, entry.url, entry.id, config);
      if (posting) postings.push(posting);
    }
    const complete = index >= wanted.length;
    // Every listed id, the title filter's leftovers included: narrowing the filter must not read as
    // the board taking those jobs down.
    return { postings, checkpoint: complete ? null : { offset: index }, complete, listed: all.map(entry => entry.id) };
  }
}

registerSourceAdapter("staffing", () => new StaffingAdapter());
