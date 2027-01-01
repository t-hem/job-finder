import { htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { BOARD_LISTING, retryAfterMs } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";
import { BrowserFormAdapter, registerApplicationAdapter, type SiteProfile } from "./application.js";

/**
 * Ashby: the public job board API (no key) for discovery, and its hosted form at
 * `jobs.ashbyhq.com/<board>/<posting>/application` for applying. Ashby's applicationForm.submit
 * API needs the employer's key, so applications go through the form like a person's would.
 */
const API = "https://api.ashbyhq.com/posting-api/job-board";

export const ashbyCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: true, upload: true, submit: true, reconcile: false,
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});
/** Ashby's employment types are identifiers (`FullTime`); show them as words. */
const EMPLOYMENT: Record<string, string> = { FullTime: "Full-time", PartTime: "Part-time", Intern: "Internship", Contract: "Contract", Temporary: "Temporary" };

/**
 * A posting's place as the board states it, with what the board says separately added when
 * the place text leaves it out: that it is remote, and its country. Never a guess.
 */
export function placeWithArrangement(place: string | null, remote: boolean, country: string | null): string | null {
  const parts = place ? [place] : [];
  if (remote && !/\bremote\b/i.test(place ?? "")) parts.push("Remote");
  if (country && !(place ?? "").toLowerCase().includes(country.toLowerCase())) parts.push(country);
  return parts.length ? parts.join(", ") : null;
}

export function normalizeAshby(entry: unknown, config: SourceConfig): PostingInput {
  const job = record(entry);
  const externalId = text(job["id"]);
  const jobUrl = text(job["jobUrl"]);
  const title = text(job["title"]);
  if (!externalId || !jobUrl || !title) throw new SourceError("malformed_posting", "Ashby posting is missing id, jobUrl or title", false);
  const secondary = Array.isArray(job["secondaryLocations"]) ? job["secondaryLocations"].map(item => text(record(item)["location"])).filter((l): l is string => Boolean(l)) : [];
  const locations = [text(job["location"]), ...secondary].filter((l): l is string => Boolean(l));
  const html = text(job["descriptionHtml"]);
  // The pay range, when the employer publishes it, is part of what the posting says.
  const pay = text(record(job["compensation"])["compensationTierSummary"]);
  const body = html ? htmlToText(html) : text(job["descriptionPlain"]) ?? "";
  const employment = text(job["employmentType"]);
  return {
    externalId,
    originalUrl: jobUrl,
    canonicalUrl: jobUrl,
    company: config.companyName,
    title,
    location: placeWithArrangement(locations.join(" / ") || null,
      job["isRemote"] === true || /^remote$/i.test(text(job["workplaceType"]) ?? ""),
      text(record(record(job["address"])["postalAddress"])["addressCountry"])),
    descriptionText: pay ? `${body}\n\nCompensation: ${pay}` : body,
    descriptionHtml: html,
    department: text(job["team"]) ?? text(job["department"]),
    employmentType: employment ? EMPLOYMENT[employment] ?? employment : null,
    postedAt: text(job["publishedAt"]),
  };
}

export class AshbyAdapter implements SourceAdapter {
  readonly id = "ashby";
  readonly version = "1";
  readonly capabilities = ashbyCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput { return normalizeAshby(entry, config); }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(config.boardId ?? "")) throw new SourceError("invalid_source", "An Ashby job board name is required (the part after jobs.ashbyhq.com/)", false);
    const response = await context.http.get(`${API}/${encodeURIComponent(config.boardId)}?includeCompensation=true`, { accept: "application/json", ...BOARD_LISTING });
    if (response.status === 429) throw new SourceError("rate_limited", "Ashby rate limited the request", true, retryAfterMs(response.headers));
    if (response.status === 404) throw new SourceError("invalid_source", `Ashby has no job board named ${config.boardId}`, false);
    if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `Ashby returned HTTP ${response.status}`, response.status >= 500);
    let parsed: unknown;
    try { parsed = JSON.parse(response.body); } catch { throw new SourceError("malformed_response", "Ashby response was not JSON", false); }
    const jobs = record(parsed)["jobs"];
    if (!Array.isArray(jobs)) throw new SourceError("malformed_response", "Ashby response had no jobs list", false);
    // Unlisted postings are reachable by link only; the board does not advertise them.
    const all = jobs.filter(job => record(job)["isListed"] !== false).map(job => normalizeAshby(job, config));
    // The board comes whole; a cap turns it into ordered pages.
    const checkpoint = record(context.checkpoint);
    const offset = typeof checkpoint["offset"] === "number" && checkpoint["offset"] >= 0 ? Math.floor(checkpoint["offset"]) : 0;
    const limit = context.cap && context.cap > 0 ? context.cap : all.length;
    const postings = all.slice(offset, offset + limit);
    const next = offset + postings.length;
    return { postings, checkpoint: next < all.length ? { offset: next } : null, complete: next >= all.length, listed: all.map(posting => posting.externalId) };
  }
}

/** The form's markup, read from live Ashby forms. */
export const ASHBY_FORM: SiteProfile = {
  question: [
    // The phone consent radios each have their own small heading ("SMS") inside the Phone question.
    { container: "li[class*='consentRadioGroupItem']", label: "p" },
    { container: ".ashby-application-form-field-entry", label: "label", requiredMarker: "label[class*='_required_']" },
    // Radio questions (the EEOC survey, custom choice questions) are a fieldset whose title is a
    // label, not a legend, outside any field-entry container.
    { container: "fieldset", label: ".ashby-application-form-question-title", requiredMarker: ".ashby-application-form-question-title[class*='_required_']" },
  ],
  // A "choose all that apply" question names each box after its option ("Yes", "Woman"): the
  // boxes are one question, keyed by the id its title is for.
  checkboxGroup: { container: "fieldset.ashby-application-form-input-checkbox-group", title: ".ashby-application-form-question-title" },
  radioGroup: { container: "fieldset.ashby-application-form-input-radio-group", title: ".ashby-application-form-question-title" },
  // Yes/No questions are two buttons over a hidden checkbox.
  choiceButtons: { group: ".ashby-application-form-input-yesno", option: "button[data-option]" },
  // "Where do you plan on working from" takes one of Ashby's own place suggestions.
  autocomplete: { _systemfield_location: { option: ".ashby-application-form-input-autocomplete-popup-result" } },
  // A form's own location question (ElevenLabs' "Location") uses the same place box under its own id.
  suggestedInput: { input: ".ashby-application-form-input-autocomplete", option: ".ashby-application-form-input-autocomplete-popup-result" },
  submit: ".ashby-application-form-submit-button",
  // Ashby confirms in place, without a new URL.
  confirmation: { selector: "[class*='ashby-application-form-success']", text: "application (?:has been |was )?(?:successfully )?(?:submitted|received)|thanks? (?:you )?for applying" },
};
const ASHBY_HOST = /^jobs\.ashbyhq\.com$/;
/** A posting URL (`jobs.ashbyhq.com/<board>/<id>`) applies at `/application`. */
export function ashbyFormUrl(url: string): string {
  const parsed = new URL(url);
  if (ASHBY_HOST.test(parsed.hostname) && /^\/[^/]+\/[0-9a-f-]{36}\/?$/i.test(parsed.pathname)) {
    parsed.pathname = parsed.pathname.replace(/\/?$/, "/application");
  }
  return parsed.toString();
}

registerSourceAdapter("ashby", () => new AshbyAdapter());
registerApplicationAdapter("ashby", () => new BrowserFormAdapter("ashby", "1", ASHBY_FORM, ashbyFormUrl), url => ASHBY_HOST.test(url.hostname));
