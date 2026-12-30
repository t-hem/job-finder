import { htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { retryAfterMs } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";
import { BrowserFormAdapter, registerApplicationAdapter, type SiteProfile } from "./application.js";

/**
 * Workable: each account's public jobs list (documented as `www.workable.com/api/accounts/<sub>`,
 * which redirects to `apply.workable.com/api/v1/widget/accounts/<sub>`; no key) for discovery,
 * and its hosted form at `/<sub>/j/<shortcode>/apply/` for applying.
 */
export const workableCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: true, upload: true, submit: true, reconcile: false,
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

export function normalizeWorkable(entry: unknown, config: SourceConfig): PostingInput {
  const job = record(entry);
  const externalId = text(job["shortcode"]);
  const url = text(job["url"]) ?? text(job["shortlink"]);
  const title = text(job["title"]);
  if (!externalId || !url || !title) throw new SourceError("malformed_posting", "Workable job is missing shortcode, url or title", false);
  const listed = Array.isArray(job["locations"]) ? job["locations"].map(record).filter(place => place["hidden"] !== true) : [];
  const places = (listed.length ? listed : [{ city: job["city"], country: job["country"] }])
    .map(place => [text(place["city"]), text(place["country"])].filter(Boolean).join(", "))
    .filter(Boolean);
  if (job["telecommuting"] === true) places.push("Remote");
  const html = text(job["description"]);
  return {
    externalId,
    originalUrl: url,
    canonicalUrl: url,
    company: config.companyName,
    title,
    location: places.length ? [...new Set(places)].join(" / ") : null,
    descriptionText: html ? htmlToText(html) : "",
    descriptionHtml: html,
    department: text(job["department"]),
    employmentType: text(job["employment_type"]),
    postedAt: text(job["published_on"]) ?? text(job["created_at"]),
  };
}

export class WorkableAdapter implements SourceAdapter {
  readonly id = "workable";
  readonly version = "1";
  readonly capabilities = workableCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput { return normalizeWorkable(entry, config); }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    if (!/^[a-z0-9-]{1,100}$/i.test(config.boardId ?? "")) throw new SourceError("invalid_source", "A Workable account name is required (as in apply.workable.com/<account>)", false);
    const response = await context.http.get(`https://apply.workable.com/api/v1/widget/accounts/${config.boardId.toLowerCase()}?details=true`, { accept: "application/json" });
    if (response.status === 429) throw new SourceError("rate_limited", "Workable rate limited the request", true, retryAfterMs(response.headers));
    if (response.status === 404) throw new SourceError("invalid_source", `Workable has no account named ${config.boardId}`, false);
    if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `Workable returned HTTP ${response.status}`, response.status >= 500);
    let parsed: unknown;
    try { parsed = JSON.parse(response.body); } catch { throw new SourceError("malformed_response", "Workable response was not JSON", false); }
    const jobs = record(parsed)["jobs"];
    if (!Array.isArray(jobs)) throw new SourceError("malformed_response", "Workable response has no jobs list", false);
    const all = jobs.map(job => normalizeWorkable(job, config));
    const checkpoint = record(context.checkpoint);
    const offset = typeof checkpoint["offset"] === "number" && checkpoint["offset"] >= 0 ? Math.floor(checkpoint["offset"]) : 0;
    const limit = context.cap && context.cap > 0 ? context.cap : all.length;
    const postings = all.slice(offset, offset + limit);
    const next = offset + postings.length;
    return { postings, checkpoint: next < all.length ? { offset: next } : null, complete: next >= all.length, listed: all.map(posting => posting.externalId) };
  }
}

/**
 * The form's markup, read from a live Workable form (React). Labels come from each field's
 * aria-labelledby; the generic reader handles its pick-only dropdowns and its cookie dialog.
 */
export const WORKABLE_FORM: SiteProfile = {
  form: "form[data-ui='application-form']",
  submit: "form[data-ui='application-form'] [data-ui='apply-button']",
  confirmation: { url: "/(?:success|thank-?you|confirmation)/?(?:[?#].*)?$", text: "thank(?:s| you) for (?:your )?appl(?:ying|ication)|application (?:has been |was )?(?:successfully )?(?:submitted|received|sent)" },
};
const WORKABLE_HOST = /^(?:apply|[a-z0-9-]+)\.workable\.com$/i;
/** A job URL (`/j/<shortcode>`, with or without the account) applies at `/apply/`. */
export function workableFormUrl(url: string): string {
  const parsed = new URL(url);
  if (WORKABLE_HOST.test(parsed.hostname) && /^(?:\/[^/]+)?\/j\/[A-Z0-9]+\/?$/i.test(parsed.pathname)) parsed.pathname = parsed.pathname.replace(/\/?$/, "/apply/");
  return parsed.toString();
}

registerSourceAdapter("workable", () => new WorkableAdapter());
registerApplicationAdapter("workable", () => new BrowserFormAdapter("workable", "1", WORKABLE_FORM, workableFormUrl), url => WORKABLE_HOST.test(url.hostname) && url.hostname.toLowerCase() !== "www.workable.com");
