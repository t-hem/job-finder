import { htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { BOARD_LISTING, retryAfterMs } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";
import { placeWithArrangement } from "./ashby.js";
import { BrowserFormAdapter, registerApplicationAdapter, type SiteProfile } from "./application.js";

/**
 * Lever: the public postings API (no key) for discovery, and its hosted form at
 * `jobs.lever.co/<site>/<posting>/apply` for applying. Lever's own apply API needs the
 * employer's key, so applications go through the form like a person's would.
 */
const API = { global: "https://api.lever.co/v0/postings", eu: "https://api.eu.lever.co/v0/postings" };
const PAGE = 100;

export const leverCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: true, upload: true, submit: true, reconcile: false,
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});

export function normalizeLever(entry: unknown, config: SourceConfig): PostingInput {
  const job = record(entry);
  const externalId = text(job["id"]);
  const hostedUrl = text(job["hostedUrl"]);
  const title = text(job["text"]);
  if (!externalId || !hostedUrl || !title) throw new SourceError("malformed_posting", "Lever posting is missing id, hostedUrl or text", false);
  const categories = record(job["categories"]);
  // The description is in three parts: the opening, titled lists, and a closing section.
  const lists = Array.isArray(job["lists"]) ? job["lists"].map(record) : [];
  const html = [text(job["description"]) ?? "",
    ...lists.map(list => `<h3>${text(list["text"]) ?? ""}</h3><ul>${text(list["content"]) ?? ""}</ul>`),
    text(job["additional"]) ?? ""].filter(Boolean).join("\n");
  const created = job["createdAt"];
  const locations = Array.isArray(categories["allLocations"]) ? categories["allLocations"].map(text).filter((l): l is string => Boolean(l)) : [];
  return {
    externalId,
    originalUrl: hostedUrl,
    canonicalUrl: hostedUrl,
    company: config.companyName,
    title,
    location: placeWithArrangement(locations.length > 1 ? locations.join(" / ") : text(categories["location"]),
      /^remote$/i.test(text(job["workplaceType"]) ?? ""), text(job["country"])),
    descriptionText: html ? htmlToText(html) : text(job["descriptionPlain"]) ?? "",
    descriptionHtml: html || null,
    department: text(categories["team"]) ?? text(categories["department"]),
    employmentType: text(categories["commitment"]),
    postedAt: typeof created === "number" && Number.isFinite(created) ? new Date(created).toISOString() : null,
  };
}

export class LeverAdapter implements SourceAdapter {
  readonly id = "lever";
  readonly version = "1";
  readonly regions = ["global", "eu"] as const;
  readonly capabilities = leverCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput { return normalizeLever(entry, config); }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(config.boardId ?? "")) throw new SourceError("invalid_source", "A Lever site name is required (the part after jobs.lever.co/)", false);
    const checkpoint = record(context.checkpoint);
    let skip = typeof checkpoint["skip"] === "number" && checkpoint["skip"] >= 0 ? Math.floor(checkpoint["skip"]) : 0;
    const cap = context.cap && context.cap > 0 ? context.cap : Infinity;
    const postings: PostingInput[] = [];
    for (;;) {
      const limit = Math.min(PAGE, cap - postings.length);
      const url = `${API[config.region === "eu" ? "eu" : "global"]}/${encodeURIComponent(config.boardId)}?mode=json&skip=${skip}&limit=${limit}`;
      const response = await context.http.get(url, { accept: "application/json", ...BOARD_LISTING });
      if (response.status === 429) throw new SourceError("rate_limited", "Lever rate limited the request", true, retryAfterMs(response.headers));
      if (response.status === 404) throw new SourceError("invalid_source", `Lever has no job site named ${config.boardId}${config.region === "eu" ? " in the EU" : " (an EU site needs region: eu)"}`, false);
      if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `Lever returned HTTP ${response.status}`, response.status >= 500);
      let page: unknown;
      try { page = JSON.parse(response.body); } catch { throw new SourceError("malformed_response", "Lever response was not JSON", false); }
      if (!Array.isArray(page)) throw new SourceError("malformed_response", "Lever response was not a list of postings", false);
      postings.push(...page.map(entry => normalizeLever(entry, config)));
      skip += page.length;
      if (page.length < limit) return { postings, checkpoint: null, complete: true };
      // A cap ends the scan early and says where to resume; it never silently drops the rest.
      if (postings.length >= cap) return { postings, checkpoint: { skip }, complete: false };
    }
  }
}

/** The form's markup, read from live Lever forms. */
export const LEVER_FORM: SiteProfile = {
  question: { container: ".application-question", label: ".application-label", requiredMarker: ".required" },
  // "Current location" must be one of Lever's own suggestions ("Toronto, ON, CAN").
  autocomplete: { location: { option: ".dropdown-results .dropdown-location" } },
  // Lever's submit is a `type="button"` that runs its invisible hCaptcha, then posts the form.
  submit: "#btn-submit",
  confirmation: { url: "/thanks/?(?:[?#].*)?$", selector: "[data-qa='msg-submit-success'], .template-thank-you" },
};
const LEVER_HOST = /^jobs(\.eu)?\.lever\.co$/;
/** A posting URL (`jobs.lever.co/<site>/<id>`) applies at `/apply`. */
export function leverFormUrl(url: string): string {
  const parsed = new URL(url);
  if (LEVER_HOST.test(parsed.hostname) && /^\/[^/]+\/[0-9a-f-]{36}\/?$/i.test(parsed.pathname)) {
    parsed.pathname = parsed.pathname.replace(/\/?$/, "/apply");
  }
  return parsed.toString();
}

registerSourceAdapter("lever", () => new LeverAdapter());
registerApplicationAdapter("lever", () => new BrowserFormAdapter("lever", "1", LEVER_FORM, leverFormUrl), url => LEVER_HOST.test(url.hostname));
