import { htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { retryAfterMs, type HttpClient } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";

/**
 * SmartRecruiters: each company's public postings (`api.smartrecruiters.com/v1/companies/<company>/postings`,
 * no key) list postings without their text; each posting's own endpoint has the job ad.
 *
 * Discovery only. Its hosted form (`jobs.smartrecruiters.com/oneclick-ui/…`) is built from web
 * components inside shadow DOM, spans two pages (the screening questions appear only after the
 * first page is filled), and is behind DataDome, which refuses headless Chrome. The screening
 * questions are not public without the employer's API key. So applying goes through the manual
 * handoff for now.
 */
export const smartRecruitersCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: false, upload: false, submit: false, reconcile: false,
};

const API = "https://api.smartrecruiters.com/v1/companies";
/** Postings read per discovery page; each costs one request for its job ad. */
const PAGE = 25;
/** The job ad's sections, in the order a person reads them. */
const SECTIONS = ["companyDescription", "jobDescription", "qualifications", "additionalInformation"];

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

export function normalizeSmartRecruiters(detail: unknown, config: SourceConfig): PostingInput {
  const job = record(detail);
  const id = text(job["id"]), title = text(job["name"]);
  const url = text(job["postingUrl"]) ?? (id ? `https://jobs.smartrecruiters.com/${encodeURIComponent(config.boardId)}/${id}` : null);
  if (!id || !title || !url) throw new SourceError("malformed_posting", "SmartRecruiters posting is missing id, name or URL", false);
  const sections = record(record(job["jobAd"])["sections"]);
  const html = SECTIONS.map(key => record(sections[key]))
    .filter(section => text(section["text"]))
    .map(section => `${text(section["title"]) ? `<h2>${text(section["title"])}</h2>` : ""}${text(section["text"])}`)
    .join("\n") || null;
  const place = record(job["location"]);
  const where = text(place["fullLocation"])?.replace(/,\s*,/g, ",") ?? [text(place["city"]), text(place["region"]), text(place["country"])?.toUpperCase()].filter(Boolean).join(", ");
  const location = [where || null, place["remote"] === true ? "Remote" : place["hybrid"] === true ? "Hybrid" : null].filter(Boolean).join(" / ") || null;
  return {
    externalId: id,
    originalUrl: url,
    canonicalUrl: url,
    company: config.companyName,
    title,
    location,
    descriptionText: html ? htmlToText(html) : "",
    descriptionHtml: html,
    department: text(record(job["department"])["label"]) ?? text(record(job["function"])["label"]),
    employmentType: text(record(job["typeOfEmployment"])["label"]),
    postedAt: text(job["releasedDate"]),
  };
}

async function getJson(http: HttpClient, url: string, what: string): Promise<unknown> {
  const response = await http.get(url, { accept: "application/json" });
  if (response.status === 429) throw new SourceError("rate_limited", "SmartRecruiters rate limited the request", true, retryAfterMs(response.headers));
  if (response.status === 404) throw new SourceError("invalid_source", `SmartRecruiters has no ${what}`, false);
  if (response.status < 200 || response.status >= 300) throw new SourceError("source_http", `SmartRecruiters returned HTTP ${response.status}`, response.status >= 500);
  try { return JSON.parse(response.body); } catch { throw new SourceError("malformed_response", "SmartRecruiters response was not JSON", false); }
}

export class SmartRecruitersAdapter implements SourceAdapter {
  readonly id = "smartrecruiters";
  readonly version = "1";
  readonly capabilities = smartRecruitersCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput { return normalizeSmartRecruiters(entry, config); }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(config.boardId ?? ""))
      throw new SourceError("invalid_source", "A SmartRecruiters company identifier is required (as in jobs.smartrecruiters.com/<company>)", false);
    const company = encodeURIComponent(config.boardId);
    const checkpoint = record(context.checkpoint);
    const offset = typeof checkpoint["offset"] === "number" && checkpoint["offset"] >= 0 ? Math.floor(checkpoint["offset"]) : 0;
    const take = Math.min(PAGE, context.cap && context.cap > 0 ? context.cap : PAGE);
    const page = record(await getJson(context.http, `${API}/${company}/postings?limit=${take}&offset=${offset}`, `company named ${config.boardId}`));
    const listed = Array.isArray(page["content"]) ? page["content"] : null;
    const total = typeof page["totalFound"] === "number" ? page["totalFound"] : null;
    if (!listed || total === null) throw new SourceError("malformed_response", "SmartRecruiters response was not a postings page", false);
    // An unknown company is an empty list, not a 404: say so instead of "nothing new".
    if (total === 0 && offset === 0 && !await this.#companyExists(context.http, company))
      throw new SourceError("invalid_source", `SmartRecruiters has no company named ${config.boardId}`, false);
    const postings: PostingInput[] = [];
    for (const entry of listed) {
      const id = text(record(entry)["id"]);
      if (!id) continue;
      const detail = await getJson(context.http, `${API}/${company}/postings/${encodeURIComponent(id)}`, `posting ${id}`).catch(error => {
        if (error instanceof SourceError && error.code === "invalid_source") return null; // closed since the list was read
        throw error;
      });
      if (detail && record(detail)["active"] !== false) postings.push(normalizeSmartRecruiters(detail, config));
    }
    const next = offset + listed.length;
    const complete = listed.length === 0 || next >= total;
    return { postings, checkpoint: complete ? null : { offset: next }, complete };
  }
  /**
   * The API lists nothing for an unknown company and for one with no openings alike. A real
   * company's career page stays at its own address; an unknown one redirects to the home page.
   */
  async #companyExists(http: HttpClient, company: string): Promise<boolean> {
    try {
      const response = await http.get(`https://careers.smartrecruiters.com/${company}`, { accept: "text/html" });
      return response.status >= 200 && response.status < 300 && new URL(response.url).pathname.replace(/\/$/, "").toLowerCase() === `/${company.toLowerCase()}`;
    } catch { return true; } // unreachable: don't call a real company unknown
  }
}

registerSourceAdapter("smartrecruiters", () => new SmartRecruitersAdapter());
