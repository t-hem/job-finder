import { htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { retryAfterMs, type HttpClient } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";
import { BrowserFormAdapter, registerApplicationAdapter, type SiteProfile } from "./application.js";

/**
 * Rippling: each company's public job board (`api.rippling.com/platform/api/ats/v1/board/<company>/jobs`,
 * no key) lists one entry per job and location without descriptions; each job's own endpoint has
 * the description. Applying through the hosted form at `ats.rippling.com/<company>/jobs/<id>/apply`.
 */
export const ripplingCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: true, upload: true, submit: true, reconcile: false,
};

const API = "https://api.rippling.com/platform/api/ats/v1/board";
/** Descriptions fetched per discovery page, one request each. */
const PAGE = 25;

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

type ListedJob = { uuid: string; name: string; url: string; department: string | null; locations: string[] };

/** The board lists a job once per location: one entry per job, its places gathered. */
export function groupRipplingBoard(entries: unknown[]): ListedJob[] {
  const jobs = new Map<string, ListedJob>();
  for (const entry of entries) {
    const job = record(entry), uuid = text(job["uuid"]), name = text(job["name"]), url = text(job["url"]);
    if (!uuid || !name || !url) continue;
    const place = text(record(job["workLocation"])["label"]);
    const known = jobs.get(uuid) ?? { uuid, name, url, department: text(record(job["department"])["label"]), locations: [] };
    if (place && !known.locations.includes(place)) known.locations.push(place);
    jobs.set(uuid, known);
  }
  return [...jobs.values()];
}

export function normalizeRippling(listed: ListedJob, detail: unknown, config: SourceConfig): PostingInput {
  const job = record(detail), description = record(job["description"]);
  const html = [text(description["company"]), text(description["role"])].filter(Boolean).join("\n") || null;
  const places = Array.isArray(job["workLocations"]) ? job["workLocations"].map(text).filter((place): place is string => Boolean(place)) : listed.locations;
  const department = record(job["department"]);
  return {
    externalId: listed.uuid,
    originalUrl: listed.url,
    canonicalUrl: text(job["url"]) ?? listed.url,
    company: config.companyName,
    title: text(job["name"]) ?? listed.name,
    location: places.length ? [...new Set(places)].join(" / ") : null,
    descriptionText: html ? htmlToText(html) : "",
    descriptionHtml: html,
    department: text(department["name"]) ?? listed.department,
    employmentType: text(record(job["employmentType"])["id"]),
    postedAt: text(job["createdOn"]),
  };
}

async function getJson(http: HttpClient, url: string, what: string): Promise<unknown> {
  const response = await http.get(url, { accept: "application/json" });
  if (response.status === 429) throw new SourceError("rate_limited", "Rippling rate limited the request", true, retryAfterMs(response.headers));
  if (response.status === 404) throw new SourceError("invalid_source", `Rippling has no ${what}`, false);
  if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `Rippling returned HTTP ${response.status}`, response.status >= 500);
  try { return JSON.parse(response.body); } catch { throw new SourceError("malformed_response", "Rippling response was not JSON", false); }
}

export class RipplingAdapter implements SourceAdapter {
  readonly id = "rippling";
  readonly version = "1";
  readonly capabilities = ripplingCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput {
    const job = record(entry);
    return normalizeRippling({ uuid: text(job["uuid"]) ?? "", name: text(job["name"]) ?? "", url: text(job["url"]) ?? "", department: null, locations: [] }, entry, config);
  }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    if (!/^[a-z0-9-]{1,100}$/i.test(config.boardId ?? "")) throw new SourceError("invalid_source", "A Rippling board name is required (as in ats.rippling.com/<board>/jobs)", false);
    const board = encodeURIComponent(config.boardId);
    const listed = await getJson(context.http, `${API}/${board}/jobs`, `job board named ${config.boardId}`);
    if (!Array.isArray(listed)) throw new SourceError("malformed_response", "Rippling board was not a list of jobs", false);
    const jobs = groupRipplingBoard(listed);
    const checkpoint = record(context.checkpoint);
    const offset = typeof checkpoint["offset"] === "number" && checkpoint["offset"] >= 0 ? Math.floor(checkpoint["offset"]) : 0;
    const take = Math.min(PAGE, context.cap && context.cap > 0 ? context.cap : PAGE);
    const postings: PostingInput[] = [];
    for (const job of jobs.slice(offset, offset + take)) {
      const detail = await getJson(context.http, `${API}/${board}/jobs/${encodeURIComponent(job.uuid)}`, `job ${job.uuid}`).catch(error => {
        if (error instanceof SourceError && error.code === "invalid_source") return null; // closed since the list was read
        throw error;
      });
      if (detail) postings.push(normalizeRippling(job, detail, config));
    }
    const next = offset + take;
    return { postings, checkpoint: next < jobs.length ? { offset: next } : null, complete: next >= jobs.length, listed: jobs.map(job => job.uuid) };
  }
}

/** The form's markup, read from a live Rippling form (React, names generated on each load). */
export const RIPPLING_FORM: SiteProfile = {
  keys: ["data-testid", "data-input"],
  autocomplete: { location: { option: "[role='option']" } },
  // Searchable dropdowns (pronouns, phone country, voluntary questions): typed into, option picked.
  combobox: { input: "input[data-input='select-search-input']", option: "[role='option']", container: "[data-testid='select-controller']", value: "p" },
  submit: "button[type='submit'][data-testid='Apply']",
  confirmation: { url: "/(?:success|thank-?you|confirmation|submitted)(?:[/?#].*)?$", text: "thank(?:s| you) for (?:your )?appl(?:ying|ication)|application (?:has been |was )?(?:successfully )?(?:submitted|received|sent)" },
};
const RIPPLING_HOST = /^ats\.rippling\.com$/i;
/** A job URL (`/<board>/jobs/<id>`) applies at `/apply?step=application`. */
export function ripplingFormUrl(url: string): string {
  const parsed = new URL(url);
  if (RIPPLING_HOST.test(parsed.hostname) && /^\/[^/]+\/jobs\/[0-9a-f-]{36}\/?$/i.test(parsed.pathname)) {
    parsed.pathname = parsed.pathname.replace(/\/?$/, "/apply");
    parsed.searchParams.set("step", "application");
  }
  return parsed.toString();
}

registerSourceAdapter("rippling", () => new RipplingAdapter());
registerApplicationAdapter("rippling", () => new BrowserFormAdapter("rippling", "1", RIPPLING_FORM, ripplingFormUrl), url => RIPPLING_HOST.test(url.hostname));
