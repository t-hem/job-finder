import { htmlToText } from "../html.js";
import { SourceError } from "../errors.js";
import { BOARD_LISTING, retryAfterMs } from "../net.js";
import type { DiscoverResult, PostingInput, SourceAdapter, SourceCapabilities, SourceConfig, SourceContext } from "./source.js";
import { registerSourceAdapter } from "./source.js";
import { BrowserFormAdapter, registerApplicationAdapter, type ApplicationContext, type FormField, type SiteProfile } from "./application.js";

const BOARD_URL = "https://boards-api.greenhouse.io/v1/boards";

/**
 * Public, unauthenticated board API for discovery. Greenhouse's own apply API needs the
 * employer's key, so applications go through the hosted form like a person's would.
 */
export const greenhouseCapabilities: SourceCapabilities = {
  discover: true, fetch: true, capture: true, fill: true, upload: true, submit: true, reconcile: false,
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});

/**
 * Some boards name only the arrangement ("Hybrid", "Distributed") and put the city in the
 * posting's offices. Then the offices are added, so a place filter has a place to read.
 */
export function placeWithOffices(place: string | null, offices: unknown): string | null {
  const names = Array.isArray(offices) ? offices.map(office => text(record(office)["name"])).filter((name): name is string => Boolean(name)) : [];
  if (!names.length || (place && !/^\W*(hybrid|distributed|remote|on-?site|in[- ]office|flexible|multiple locations?)\W*$/i.test(place))) return place;
  return [place, names.join(" / ")].filter(Boolean).join(": ");
}

export function normalizeGreenhouse(entry: unknown, config: SourceConfig): PostingInput {
  const job = record(entry);
  const id = job["id"];
  const externalId = typeof id === "number" || typeof id === "string" ? String(id) : "";
  const absoluteUrl = text(job["absolute_url"]);
  const title = text(job["title"]);
  if (!externalId || !absoluteUrl || !title) throw new SourceError("malformed_posting", "Greenhouse job is missing id, absolute_url or title", false);
  // Greenhouse escapes its HTML content once (`&lt;p&gt;`); decode, then derive display text.
  const decoded = text(job["content"]) ?? "";
  const contentHtml = decoded.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
  const departments = Array.isArray(job["departments"]) ? job["departments"].map(item => text(record(item)["name"])).filter((name): name is string => Boolean(name)) : [];
  return {
    externalId,
    originalUrl: absoluteUrl,
    canonicalUrl: absoluteUrl,
    company: config.companyName,
    title,
    location: placeWithOffices(text(record(job["location"])["name"]), job["offices"]),
    descriptionText: contentHtml ? htmlToText(contentHtml) : "",
    descriptionHtml: contentHtml || null,
    department: departments.length ? departments.join(", ") : null,
    employmentType: null,
    postedAt: text(job["first_published"]) ?? text(job["updated_at"]),
  };
}

export class GreenhouseAdapter implements SourceAdapter {
  readonly id = "greenhouse";
  readonly version = "1";
  readonly capabilities = greenhouseCapabilities;
  normalize(entry: unknown, config: SourceConfig): PostingInput { return normalizeGreenhouse(entry, config); }
  async discover(config: SourceConfig, context: SourceContext): Promise<DiscoverResult> {
    if (!config.boardId) throw new SourceError("invalid_source", "A Greenhouse board token is required", false);
    const url = `${BOARD_URL}/${encodeURIComponent(config.boardId)}/jobs?content=true`;
    const response = await context.http.get(url, { accept: "application/json", ...BOARD_LISTING });
    if (response.status === 429) {
      // Honour the server's own backoff instead of guessing one.
      throw new SourceError("rate_limited", "Greenhouse rate limited the request", true, retryAfterMs(response.headers));
    }
    if (response.status < 200 || response.status >= 300) {
      throw new SourceError("source_http", `Greenhouse returned HTTP ${response.status}`, response.status >= 500);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(response.body); }
    catch { throw new SourceError("malformed_response", "Greenhouse response was not JSON", false); }
    const jobs = record(parsed)["jobs"];
    if (!Array.isArray(jobs)) throw new SourceError("malformed_response", "Greenhouse response had no jobs array", false);
    const all = jobs.map(entry => normalizeGreenhouse(entry, config));
    // The board API returns the whole board; a cap turns one response into ordered pages.
    const checkpoint = record(context.checkpoint);
    const offset = typeof checkpoint["offset"] === "number" && checkpoint["offset"] >= 0 ? Math.floor(checkpoint["offset"]) : 0;
    const limit = context.cap && context.cap > 0 ? context.cap : all.length;
    const postings = all.slice(offset, offset + limit);
    const next = offset + postings.length;
    return { postings, checkpoint: next < all.length ? { offset: next } : null, complete: next >= all.length, listed: all.map(posting => posting.externalId) };
  }
}

registerSourceAdapter("greenhouse", () => new GreenhouseAdapter());

/** The form's markup, read from live Greenhouse (job-boards.greenhouse.io) forms. */
export const GREENHOUSE_FORM: SiteProfile = {
  // Dropdowns are React-Select widgets: options exist only once opened.
  combobox: { input: "input.select__input[role='combobox']", option: ".select__menu .select__option", container: ".select__control",
    value: ".select__single-value", values: ".select__multi-value__label" },
  submit: "#application-form button[type='submit']",
  // When its bot check is unsure, Greenhouse emails an 8-character code and posts the form only with it.
  emailCode: { inputs: "input[id^='security-input-']", error: "#email-verification-error" },
  // A required answer the site found missing: its form was never posted.
  formError: ".helper-text--error:not(#email-verification-error)",
  confirmation: { url: "/confirmation(?:[?#].*)?$", text: "thank you for applying|application (?:has been |was )?(?:successfully )?(?:submitted|received)" },
};
const GREENHOUSE_HOST = /^(job-boards|boards)(\.eu)?\.greenhouse\.io$/;

/** The board and posting a form URL belongs to: `/<board>/jobs/<id>`, or an embed's `for` and `token`. */
export function greenhousePosting(url: string): { board: string; jobId: string } | null {
  const parsed = new URL(url);
  const path = parsed.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/);
  if (path) return { board: path[1]!, jobId: path[2]! };
  const board = parsed.searchParams.get("for"), jobId = parsed.searchParams.get("token") ?? parsed.searchParams.get("gh_jid");
  return board && jobId && /^\d+$/.test(jobId) ? { board, jobId } : null;
}

type ApiField = { name?: unknown; type?: unknown; values?: unknown; /** The question's own wording. */ question?: string };
/**
 * Greenhouse's public questions API names every field's type and, for dropdowns, its options;
 * the page shows them only once a dropdown is opened. The answer bank asks with these.
 */
export async function describeGreenhouse(fields: FormField[], formUrl: string, context: ApplicationContext, api = "https://boards-api.greenhouse.io"): Promise<FormField[]> {
  const posting = greenhousePosting(formUrl);
  if (!posting) return fields;
  const response = await context.http.get(`${api}/v1/boards/${encodeURIComponent(posting.board)}/jobs/${posting.jobId}?questions=true`, { accept: "application/json" });
  if (response.status !== 200) return fields;
  const job = record(JSON.parse(response.body));
  // Questions, location questions and the voluntary demographic (compliance) questions.
  const groups = [job["questions"], job["location_questions"], ...(Array.isArray(job["compliance"]) ? job["compliance"].map(c => record(c)["questions"]) : []),
    record(job["demographic_questions"])["questions"]];
  const byName = new Map<string, ApiField>();
  for (const group of groups) for (const question of Array.isArray(group) ? group : []) {
    const entry = record(question);
    const wording = text(entry["label"]) ?? undefined;
    for (const field of Array.isArray(entry["fields"]) ? entry["fields"] as ApiField[] : []) {
      if (typeof field.name === "string") byName.set(field.name, { ...field, question: wording });
    }
    // A demographic question has no fields: the page names its input by the question's id, and
    // its choices are `answer_options`.
    if (!Array.isArray(entry["fields"]) && (typeof entry["id"] === "number" || typeof entry["id"] === "string") && Array.isArray(entry["answer_options"]))
      byName.set(String(entry["id"]), { name: String(entry["id"]), type: entry["type"], values: entry["answer_options"], question: wording });
  }
  return fields.map(field => {
    const api = byName.get(field.name);
    const options = Array.isArray(api?.values) ? api.values.map(value => text(record(value)["label"])).filter((label): label is string => Boolean(label)) : [];
    // A lone box ("I acknowledge") is labelled on the page by its own text, not its question: the
    // question is asked as Greenhouse words it whenever the page shows only an option, or nothing.
    const plain = (value: string) => value.replace(/\s*\*\s*$/, "").trim().toLowerCase();
    const asked = api?.question && (!plain(field.label) || options.some(option => plain(option) === plain(field.label)))
      ? { label: api.question } : {};
    if (api?.type === "multi_value_single_select" && options.length) return { ...field, ...asked, type: "select", options };
    if (api?.type === "multi_value_multi_select" && options.length) return { ...field, ...asked, type: "checkboxes", options };
    return { ...field, ...asked };
  });
}

registerApplicationAdapter("greenhouse", options => new BrowserFormAdapter("greenhouse", "1", GREENHOUSE_FORM, url => url,
  // Only the local fixtures may point the questions API elsewhere.
  (fields, formUrl, context) => describeGreenhouse(fields, formUrl, context,
    context.allowPrivate && typeof options?.["questionsApi"] === "string" ? options["questionsApi"] : undefined)),
  url => GREENHOUSE_HOST.test(url.hostname));
