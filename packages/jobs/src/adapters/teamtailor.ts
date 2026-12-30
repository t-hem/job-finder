import { htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { retryAfterMs } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";
import { BrowserFormAdapter, registerApplicationAdapter, type SiteProfile } from "./application.js";

/**
 * Teamtailor: each career site's public JSON Feed (`<company>.teamtailor.com/jobs.json`, no key),
 * whose items carry schema.org JobPosting data, for discovery; its hosted form at
 * `/jobs/<id>-<slug>/applications/new` for applying.
 */
export const teamtailorCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: true, upload: true, submit: true, reconcile: false,
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value ? [value] : []);

const EMPLOYMENT: Record<string, string> = {
  FULL_TIME: "Full-time", PART_TIME: "Part-time", CONTRACTOR: "Contract", TEMPORARY: "Temporary", INTERN: "Internship", VOLUNTEER: "Volunteer", PER_DIEM: "Per diem",
};

/** "USD 20 / hour", "SEK 40000–55000 / month" from a schema.org MonetaryAmount. */
function pay(salary: unknown): string | null {
  const amount = record(salary), value = record(amount["value"]);
  const single = text(value["value"]), low = text(value["minValue"]), high = text(value["maxValue"]);
  const figure = single ?? (low && high ? `${low}–${high}` : low ?? high);
  if (!figure) return null;
  const unit = text(value["unitText"]);
  return [text(amount["currency"]), figure].filter(Boolean).join(" ") + (unit ? ` / ${unit.toLowerCase()}` : "");
}

/** The career site's address: a bare name is `<name>.teamtailor.com`; a custom domain is used as given. */
export function teamtailorSite(boardId: string): string {
  const id = boardId.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (/^[a-z0-9-]{1,100}$/.test(id)) return `https://${id}.teamtailor.com`;
  if (/^(?=.{1,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(id)) return `https://${id}`;
  throw new SourceError("invalid_source", "A Teamtailor career site is required (its name before .teamtailor.com, or its own domain)", false);
}

export function normalizeTeamtailor(entry: unknown, config: SourceConfig): PostingInput {
  const item = record(entry), posting = record(item["_jobposting"]);
  const externalId = text(record(posting["identifier"])["value"]) ?? text(item["id"]);
  const url = text(item["url"]);
  const title = text(item["title"]) ?? text(posting["title"]);
  if (!externalId || !url || !title) throw new SourceError("malformed_posting", "Teamtailor job is missing id, url or title", false);
  const places = list(posting["jobLocation"]).map(place => {
    const address = record(record(place)["address"]);
    return [text(address["addressLocality"]), text(address["addressCountry"])].filter(Boolean).join(", ") || null;
  }).filter((place): place is string => Boolean(place));
  if (text(posting["jobLocationType"]) === "TELECOMMUTE") places.push("Remote");
  const html = text(item["content_html"]) ?? text(posting["description"]);
  const body = html ? htmlToText(html) : "";
  const compensation = pay(posting["baseSalary"]);
  const kind = text(list(posting["employmentType"])[0]);
  return {
    externalId,
    originalUrl: url,
    canonicalUrl: url,
    company: config.companyName,
    title,
    location: places.length ? [...new Set(places)].join(" / ") : null,
    descriptionText: compensation ? `${body}\n\nCompensation: ${compensation}`.trim() : body,
    descriptionHtml: html,
    department: null,
    employmentType: kind ? EMPLOYMENT[kind] ?? kind : null,
    postedAt: text(item["date_published"]) ?? text(posting["datePosted"]),
  };
}

const MAX_PAGES = 50;

export class TeamtailorAdapter implements SourceAdapter {
  readonly id = "teamtailor";
  readonly version = "1";
  readonly capabilities = teamtailorCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput { return normalizeTeamtailor(entry, config); }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    const site = teamtailorSite(config.boardId ?? "");
    const checkpoint = record(context.checkpoint);
    let page = typeof checkpoint["page"] === "number" && checkpoint["page"] >= 1 ? Math.floor(checkpoint["page"]) : 1;
    // How many items of that page an earlier run already took: the feed pages by a fixed size,
    // so a run that stopped at the cap partway through a page resumes inside it.
    let skip = typeof checkpoint["skip"] === "number" && checkpoint["skip"] >= 0 ? Math.floor(checkpoint["skip"]) : 0;
    const postings: PostingInput[] = [];
    for (let pages = 0; pages < MAX_PAGES; pages++, page++) {
      const response = await context.http.get(`${site}/jobs.json?page=${page}`, { accept: "application/feed+json, application/json" });
      if (response.status === 429) throw new SourceError("rate_limited", "Teamtailor rate limited the request", true, retryAfterMs(response.headers));
      if (response.status === 404) throw new SourceError("invalid_source", `No Teamtailor career site at ${site}`, false);
      if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `Teamtailor returned HTTP ${response.status}`, response.status >= 500);
      let parsed: unknown;
      try { parsed = JSON.parse(response.body); } catch { throw new SourceError("malformed_response", `${site} did not answer with a job feed (is it a Teamtailor career site?)`, false); }
      const items = record(parsed)["items"];
      if (!Array.isArray(items)) throw new SourceError("malformed_response", "Teamtailor feed has no items list", false);
      if (!items.length) return { postings, checkpoint: null, complete: true };
      const rest = items.slice(skip);
      const room = context.cap && context.cap > 0 ? context.cap - postings.length : rest.length;
      const taken = rest.slice(0, room);
      postings.push(...taken.map(item => normalizeTeamtailor(item, config)));
      // Never more than the cap: what is left of this page is where the next run starts.
      if (taken.length < rest.length) return { postings, checkpoint: { page, skip: skip + taken.length }, complete: false };
      skip = 0;
      if (context.cap && context.cap > 0 && postings.length >= context.cap) return { postings, checkpoint: { page: page + 1 }, complete: false };
    }
    return { postings, checkpoint: { page }, complete: false };
  }
}

/** The form's markup, read from a live Teamtailor form (a Rails page with Stimulus controllers). */
export const TEAMTAILOR_FORM: SiteProfile = {
  form: "#job-application-form",
  question: [
    { container: "fieldset", label: "legend", requiredMarker: "legend sup[data-asterisk]" },
    { container: "[data-controller*='forms--inputs--']", label: "label", requiredMarker: "label sup[data-asterisk]" },
  ],
  submit: "#job-application-form input[type='submit'][name='commit'], #job-application-form button[type='submit']",
  confirmation: { text: "thank(?:s| you) for (?:your )?appl(?:ying|ication)|application (?:has been |was )?(?:successfully )?(?:submitted|received|sent)" },
};
const TEAMTAILOR_HOST = /^[a-z0-9-]+(?:\.[a-z]{2})?\.teamtailor\.com$/i;
/** A job URL (`/jobs/<id>-<slug>`) applies at `/applications/new`. */
export function teamtailorFormUrl(url: string): string {
  const parsed = new URL(url);
  const job = parsed.pathname.match(/^(\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?jobs\/\d+[^/]*)\/?$/i);
  if (job) parsed.pathname = `${job[1]}/applications/new`;
  return parsed.toString();
}

registerSourceAdapter("teamtailor", () => new TeamtailorAdapter());
registerApplicationAdapter("teamtailor", () => new BrowserFormAdapter("teamtailor", "1", TEAMTAILOR_FORM, teamtailorFormUrl), url => TEAMTAILOR_HOST.test(url.hostname));
