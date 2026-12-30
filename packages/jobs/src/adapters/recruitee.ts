import { htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { retryAfterMs } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";
import { BrowserFormAdapter, registerApplicationAdapter, type SiteProfile } from "./application.js";

/**
 * Recruitee: each company's public offers list (`<company>.recruitee.com/api/offers/`, no key)
 * for discovery, and its hosted form at `/o/<slug>/c/new` for applying, on recruitee.com or on
 * the company's own careers domain.
 */
export const recruiteeCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: true, upload: true, submit: true, reconcile: false,
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : typeof value === "number" ? String(value) : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

const EMPLOYMENT: Record<string, string> = {
  fulltime: "Full-time", fulltime_permanent: "Full-time, permanent", fulltime_fixed_term: "Full-time, fixed term", parttime: "Part-time",
  parttime_permanent: "Part-time, permanent", parttime_fixed_term: "Part-time, fixed term", freelance: "Freelance", internship: "Internship",
  traineeship: "Traineeship", volunteer: "Volunteer", temporary: "Temporary", other: "Other",
};

function pay(salary: unknown): string | null {
  const s = record(salary), low = text(s["min"]), high = text(s["max"]);
  const figure = low && high ? `${low}–${high}` : low ?? high;
  if (!figure) return null;
  const period = text(s["period"]);
  return [text(s["currency"]), figure].filter(Boolean).join(" ") + (period ? ` / ${period}` : "");
}

export function normalizeRecruitee(entry: unknown, config: SourceConfig): PostingInput {
  const offer = record(entry);
  const externalId = text(offer["id"]);
  const url = text(offer["careers_url"]);
  const title = text(offer["title"]);
  if (!externalId || !url || !title) throw new SourceError("malformed_posting", "Recruitee offer is missing id, careers_url or title", false);
  const listed = Array.isArray(offer["locations"]) ? offer["locations"].map(record) : [];
  const places = (listed.length ? listed : [offer]).map(place => text(place["name"]) ?? text(place["location"]) ?? ([text(place["city"]), text(place["country"])].filter(Boolean).join(", ") || null))
    .filter((place): place is string => Boolean(place));
  if (offer["remote"] === true) places.push("Remote");
  const sections = [text(offer["description"]), text(offer["requirements"])].filter((part): part is string => Boolean(part));
  const html = sections.length ? sections.join("\n") : null;
  const compensation = pay(offer["salary"]);
  const body = html ? htmlToText(html) : "";
  const kind = text(offer["employment_type_code"]);
  return {
    externalId,
    originalUrl: url,
    canonicalUrl: url,
    company: config.companyName,
    title,
    location: places.length ? [...new Set(places)].join(" / ") : null,
    descriptionText: compensation ? `${body}\n\nCompensation: ${compensation}`.trim() : body,
    descriptionHtml: html,
    department: text(offer["department"]),
    employmentType: kind ? EMPLOYMENT[kind] ?? kind : null,
    postedAt: text(offer["published_at"]),
  };
}

export class RecruiteeAdapter implements SourceAdapter {
  readonly id = "recruitee";
  readonly version = "1";
  readonly capabilities = recruiteeCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput { return normalizeRecruitee(entry, config); }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    if (!/^[a-z0-9-]{1,100}$/i.test(config.boardId ?? "")) throw new SourceError("invalid_source", "A Recruitee company name is required (as in <company>.recruitee.com)", false);
    const response = await context.http.get(`https://${config.boardId.toLowerCase()}.recruitee.com/api/offers/`, { accept: "application/json" });
    if (response.status === 429) throw new SourceError("rate_limited", "Recruitee rate limited the request", true, retryAfterMs(response.headers));
    if (response.status === 404) throw new SourceError("invalid_source", `Recruitee has no company named ${config.boardId}`, false);
    if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `Recruitee returned HTTP ${response.status}`, response.status >= 500);
    let parsed: unknown;
    try { parsed = JSON.parse(response.body); } catch { throw new SourceError("malformed_response", "Recruitee response was not JSON", false); }
    const offers = record(parsed)["offers"];
    if (!Array.isArray(offers)) throw new SourceError("malformed_response", "Recruitee response has no offers list", false);
    const all = offers.filter(offer => (text(record(offer)["status"]) ?? "published") === "published").map(offer => normalizeRecruitee(offer, config));
    const checkpoint = record(context.checkpoint);
    const offset = typeof checkpoint["offset"] === "number" && checkpoint["offset"] >= 0 ? Math.floor(checkpoint["offset"]) : 0;
    const limit = context.cap && context.cap > 0 ? context.cap : all.length;
    const postings = all.slice(offset, offset + limit);
    const next = offset + postings.length;
    return { postings, checkpoint: next < all.length ? { offset: next } : null, complete: next >= all.length, listed: all.map(posting => posting.externalId) };
  }
}

/** The form's markup, read from a live Recruitee form (React); the generic reader handles the rest. */
export const RECRUITEE_FORM: SiteProfile = {
  submit: "[data-testid='submit-application-form-button'], #offer-application-form button[type='submit']",
  confirmation: { url: "/(?:success|thank-?you|confirmation)(?:[/?#].*)?$", text: "thank(?:s| you) for (?:your )?appl(?:ying|ication)|application (?:has been |was )?(?:successfully )?(?:submitted|received|sent)" },
};
const RECRUITEE_HOST = /^[a-z0-9-]+\.recruitee\.com$/i;
/** An offer URL (`/o/<slug>`) applies at `/o/<slug>/c/new`. */
export function recruiteeFormUrl(url: string): string {
  const parsed = new URL(url);
  if (/^\/o\/[^/]+\/?$/.test(parsed.pathname)) parsed.pathname = parsed.pathname.replace(/\/?$/, "/c/new");
  return parsed.toString();
}

registerSourceAdapter("recruitee", () => new RecruiteeAdapter());
// A company's own careers domain is known from the job's source instead.
registerApplicationAdapter("recruitee", () => new BrowserFormAdapter("recruitee", "1", RECRUITEE_FORM, recruiteeFormUrl), url => RECRUITEE_HOST.test(url.hostname) && url.hostname.toLowerCase() !== "api.recruitee.com");
