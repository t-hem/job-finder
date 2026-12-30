import { htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { retryAfterMs } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";
import { BrowserFormAdapter, registerApplicationAdapter, type SiteProfile } from "./application.js";

/**
 * Breezy HR: each company's public positions list (`<company>.breezy.hr/json`, no key) for
 * discovery, and its hosted form at `/p/<position>/apply` for applying.
 */
export const breezyCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: true, upload: true, submit: true, reconcile: false,
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});

export function normalizeBreezy(entry: unknown, config: SourceConfig): PostingInput {
  const job = record(entry);
  const externalId = text(job["id"]);
  const url = text(job["url"]);
  const title = text(job["name"]);
  if (!externalId || !url || !title) throw new SourceError("malformed_posting", "Breezy position is missing id, url or name", false);
  const locations = (Array.isArray(job["locations"]) && job["locations"].length ? job["locations"] : [job["location"]])
    .map(location => { const l = record(location); return text(l["name"]) ?? (l["is_remote"] === true ? "Remote" : null); })
    .filter((l): l is string => Boolean(l));
  const html = text(job["description"]);
  const pay = text(job["salary"]);
  const body = html ? htmlToText(html) : "";
  return {
    externalId,
    originalUrl: url,
    canonicalUrl: url,
    company: config.companyName,
    title,
    location: locations.length ? [...new Set(locations)].join(" / ") : null,
    descriptionText: pay ? `${body}\n\nCompensation: ${pay}`.trim() : body,
    descriptionHtml: html,
    department: text(job["department"]),
    employmentType: text(record(job["type"])["name"]),
    postedAt: text(job["published_date"]),
  };
}

export class BreezyAdapter implements SourceAdapter {
  readonly id = "breezy";
  readonly version = "1";
  readonly capabilities = breezyCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput { return normalizeBreezy(entry, config); }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    if (!/^[a-z0-9-]{1,100}$/i.test(config.boardId ?? "")) throw new SourceError("invalid_source", "A Breezy company name is required (the part before .breezy.hr)", false);
    // verbose=true includes each position's description.
    const response = await context.http.get(`https://${config.boardId.toLowerCase()}.breezy.hr/json?verbose=true`, { accept: "application/json" });
    if (response.status === 429) throw new SourceError("rate_limited", "Breezy rate limited the request", true, retryAfterMs(response.headers));
    if (response.status === 404) throw new SourceError("invalid_source", `Breezy has no company named ${config.boardId}`, false);
    if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `Breezy returned HTTP ${response.status}`, response.status >= 500);
    let parsed: unknown;
    try { parsed = JSON.parse(response.body); } catch { throw new SourceError("malformed_response", "Breezy response was not JSON (is the company name right?)", false); }
    if (!Array.isArray(parsed)) throw new SourceError("malformed_response", "Breezy response was not a list of positions", false);
    const all = parsed.map(job => normalizeBreezy(job, config));
    const checkpoint = record(context.checkpoint);
    const offset = typeof checkpoint["offset"] === "number" && checkpoint["offset"] >= 0 ? Math.floor(checkpoint["offset"]) : 0;
    const limit = context.cap && context.cap > 0 ? context.cap : all.length;
    const postings = all.slice(offset, offset + limit);
    const next = offset + postings.length;
    return { postings, checkpoint: next < all.length ? { offset: next } : null, complete: next >= all.length, listed: all.map(posting => posting.externalId) };
  }
}

/** The form's markup, read from a live Breezy form (an AngularJS page, now rendered by React with the same markup). */
export const BREEZY_FORM: SiteProfile = {
  // Questionnaire and EEO questions: an `li.question` titled by its `h3`. Optional ones carry a hidden marker.
  question: { container: "li.question", label: "h3", requiredMarker: ".required:not(.ng-hide)" },
  // The multi-step form keeps ng-click="apply()"; the one-page React form has a plain submit
  // button in li.apply-button (beside it, only on a consent page, the consent buttons).
  submit: "button[ng-click='apply()'], li.apply-button > button[type='submit']:not([ng-click^='consent']), li.apply-button > button.polygot",
  confirmation: { selector: ".confirmation-container:not(.ng-hide) .application-confirmed:not(.red)", url: "/(?:success|thank-?you|confirmation)(?:[/?#].*)?$", text: "application (?:has been |was )?(?:successfully )?(?:submitted|received|sent)|thank(?:s| you) for (?:applying|your application)" },
};
const BREEZY_HOST = /^[a-z0-9-]+\.breezy\.hr$/i;
/** A position URL (`<company>.breezy.hr/p/<position>`) applies at `/apply`. */
export function breezyFormUrl(url: string): string {
  const parsed = new URL(url);
  if (BREEZY_HOST.test(parsed.hostname) && /^\/p\/[^/]+\/?$/.test(parsed.pathname)) parsed.pathname = parsed.pathname.replace(/\/?$/, "/apply");
  return parsed.toString();
}

registerSourceAdapter("breezy", () => new BreezyAdapter());
registerApplicationAdapter("breezy", () => new BrowserFormAdapter("breezy", "1", BREEZY_FORM, breezyFormUrl), url => BREEZY_HOST.test(url.hostname));
