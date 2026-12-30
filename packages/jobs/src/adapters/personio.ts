import { decodeEntities, htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { retryAfterMs } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";
import { BrowserFormAdapter, registerApplicationAdapter, type SiteProfile } from "./application.js";

/**
 * Personio: each company's public XML feed (`<company>.jobs.personio.de/xml`, documented, no key)
 * for discovery, and its hosted form at `/job/<id>/apply` for applying.
 */
export const personioCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: true, upload: true, submit: true, reconcile: false,
};

/** One position from the feed: its simple fields, with nested lists flattened. */
export type PersonioPosition = {
  id: string; name: string; office: string | null; offices: string[]; department: string | null;
  description: string; employmentType: string | null; schedule: string | null; createdAt: string | null; applyUrl: string | null;
};

// The feed is flat and fixed: a list of <position> elements whose fields are plain text or CDATA.
const unwrap = (raw: string): string => {
  const cdata = raw.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
  return (cdata ? cdata[1]! : decodeEntities(raw)).trim();
};
const tag = (xml: string, name: string): string | null => {
  const match = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return match ? unwrap(match[1]!) || null : null;
};
const tags = (xml: string, name: string): string[] =>
  [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))].map(match => unwrap(match[1]!)).filter(Boolean);

export function parsePersonioFeed(xml: string): PersonioPosition[] {
  if (!/<workzag-jobs[\s>]/.test(xml)) throw new SourceError("malformed_response", "Personio response was not its job feed (is the company name right?)", false);
  return [...xml.matchAll(/<position>([\s\S]*?)<\/position>/g)].map(([, body]) => {
    const block = body!;
    const additional = block.match(/<additionalOffices>([\s\S]*?)<\/additionalOffices>/)?.[1] ?? "";
    const own = block.replace(/<additionalOffices>[\s\S]*?<\/additionalOffices>/, "").replace(/<jobDescriptions>[\s\S]*?<\/jobDescriptions>/, "");
    const sections = [...(block.match(/<jobDescriptions>([\s\S]*?)<\/jobDescriptions>/)?.[1] ?? "").matchAll(/<jobDescription>([\s\S]*?)<\/jobDescription>/g)]
      .map(([, section]) => { const heading = tag(section!, "name"), value = tag(section!, "value") ?? ""; return heading ? `<h2>${heading}</h2>${value}` : value; });
    return {
      id: tag(own, "id") ?? "",
      name: tag(own, "name") ?? "",
      office: tag(own, "office"),
      offices: tags(additional, "office"),
      department: tag(own, "department"),
      description: tag(own, "jobDescriptionCombined") ?? sections.join(""),
      employmentType: tag(own, "employmentType"),
      schedule: tag(own, "schedule"),
      createdAt: tag(own, "createdAt"),
      applyUrl: tag(own, "applyUrl"),
    };
  });
}

/** The company's job site: a bare name is `<name>.jobs.personio.de`; a full Personio host is used as given. */
export function personioSite(boardId: string): string {
  const id = boardId.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (/^[a-z0-9-]{1,100}$/.test(id)) return `https://${id}.jobs.personio.de`;
  if (PERSONIO_HOST.test(id)) return `https://${id}`;
  throw new SourceError("invalid_source", "A Personio company name is required (as in <company>.jobs.personio.de)", false);
}

const SCHEDULE: Record<string, string> = { "full-time": "Full-time", "part-time": "Part-time", "full-or-part-time": "Full or part-time" };
const KIND: Record<string, string> = { permanent: "Permanent", intern: "Internship", trainee: "Trainee", freelance: "Freelance", working_student: "Working student" };

export function normalizePersonio(entry: unknown, config: SourceConfig, site = personioSite(config.boardId)): PostingInput {
  const position = entry as PersonioPosition;
  if (!position?.id || !position.name) throw new SourceError("malformed_posting", "Personio position is missing id or name", false);
  const url = `${site}/job/${encodeURIComponent(position.id)}`;
  const places = [position.office, ...position.offices].filter((place): place is string => Boolean(place));
  const kind = [position.employmentType && (KIND[position.employmentType] ?? position.employmentType), position.schedule && (SCHEDULE[position.schedule] ?? position.schedule)].filter(Boolean);
  return {
    externalId: position.id,
    originalUrl: url,
    canonicalUrl: url,
    company: config.companyName,
    title: position.name,
    location: places.length ? [...new Set(places)].join(" / ") : null,
    descriptionText: position.description ? htmlToText(position.description) : "",
    descriptionHtml: position.description || null,
    department: position.department,
    employmentType: kind.length ? kind.join(", ") : null,
    postedAt: position.createdAt,
  };
}

export class PersonioAdapter implements SourceAdapter {
  readonly id = "personio";
  readonly version = "1";
  readonly capabilities = personioCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput { return normalizePersonio(entry, config); }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    const site = personioSite(config.boardId ?? "");
    const response = await context.http.get(`${site}/xml?language=en`, { accept: "application/xml, text/xml" });
    if (response.status === 429) throw new SourceError("rate_limited", "Personio rate limited the request", true, retryAfterMs(response.headers));
    if (response.status === 404) throw new SourceError("invalid_source", `No Personio job site at ${site}`, false);
    if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `Personio returned HTTP ${response.status}`, response.status >= 500);
    const all = parsePersonioFeed(response.body).map(position => normalizePersonio(position, config, site));
    const checkpoint = context.checkpoint && typeof context.checkpoint === "object" ? context.checkpoint as Record<string, unknown> : {};
    const offset = typeof checkpoint["offset"] === "number" && checkpoint["offset"] >= 0 ? Math.floor(checkpoint["offset"]) : 0;
    const limit = context.cap && context.cap > 0 ? context.cap : all.length;
    const postings = all.slice(offset, offset + limit);
    const next = offset + postings.length;
    return { postings, checkpoint: next < all.length ? { offset: next } : null, complete: next >= all.length, listed: all.map(posting => posting.externalId) };
  }
}

/** The form's markup, read from a live Personio form; the generic reader handles the rest. */
export const PERSONIO_FORM: SiteProfile = {
  submit: "form button[type='submit']",
  confirmation: { url: "/(?:success|thank-?you|confirmation)(?:[/?#].*)?$", text: "thank(?:s| you) for (?:your )?appl(?:ying|ication)|application (?:has been |was )?(?:successfully )?(?:submitted|received|sent)" },
};
const PERSONIO_HOST = /^[a-z0-9-]+\.jobs\.personio\.(?:de|com)$/i;
/** A job URL (`/job/<id>`) applies at `/job/<id>/apply`, in English. */
export function personioFormUrl(url: string): string {
  const parsed = new URL(url);
  if (PERSONIO_HOST.test(parsed.hostname) && /^\/job\/\d+\/?$/.test(parsed.pathname)) parsed.pathname = parsed.pathname.replace(/\/?$/, "/apply");
  if (PERSONIO_HOST.test(parsed.hostname) && !parsed.searchParams.has("language")) parsed.searchParams.set("language", "en");
  return parsed.toString();
}

registerSourceAdapter("personio", () => new PersonioAdapter());
registerApplicationAdapter("personio", () => new BrowserFormAdapter("personio", "1", PERSONIO_FORM, personioFormUrl), url => PERSONIO_HOST.test(url.hostname));
