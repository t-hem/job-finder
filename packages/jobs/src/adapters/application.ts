import { AppError, SourceError } from "../errors.js";
import type { HttpClient } from "../net.js";

/**
 * Application-form adapter contract, on the same registry pattern as spawners and sources.
 * Preparing local materials never authorizes transmitting them: `submit` is a separate
 * capability, and step 9 never performs it. A real adapter drives a dedicated supervised
 * browser (see README); the fixture adapter is deterministic and network-free
 * unless a context HTTP client is supplied.
 */
export type ApplicationCapabilities = { prepare: boolean; fill: boolean; upload: boolean; submit: boolean; reconcile: boolean };
/** `radio` and `checkboxes` are groups of inputs sharing one name; `checkboxes` takes a JSON list of options. */
export type FormFieldType = "text" | "email" | "tel" | "url" | "textarea" | "select" | "radio" | "checkbox" | "checkboxes" | "file" | "hidden";
export type FormField = { name: string; label: string; type: FormFieldType; required: boolean; options?: string[]; accept?: string[] };
/**
 * `captcha` means a challenge is visibly waiting for a person (a checkbox or puzzle). An
 * invisible challenge that scores the browser in the background is only named in `challenge`:
 * most applications pass it without anyone noticing.
 */
export type FormInspection = { formUrl: string; finalUrl: string; fields: FormField[]; captcha: boolean; automationForbidden: boolean; challenge?: string | null };
/**
 * How one site lays out its form, for what the generic reader cannot infer. Every selector is
 * the site's own markup; nothing here is a workaround for a site's protections.
 */
export type SiteProfile = {
  /** The application form, when the page holds other controls (a cookie banner's switches). */
  form?: string;
  /** Attributes to key fields by, before `name`, when a site generates names afresh on each load. */
  keys?: string[];
  /**
   * One question's container and the element holding its text; `requiredMarker` inside it marks
   * a required question. Several are tried in order, the most specific first.
   */
  question?: QuestionLayout | QuestionLayout[];
  /**
   * "Choose all that apply" questions whose checkboxes each carry their own name (Ashby names
   * every box after its option): the group's container and its title, whose `for` attribute
   * keys the whole group as one question.
   */
  checkboxGroup?: { container: string; title: string };
  /**
   * Radio groups whose inputs are named afresh on each load (Ashby prefixes each name with a
   * per-load id): the group's container and its title, whose `for` attribute keys the group and
   * whose text is its question.
   */
  radioGroup?: { container: string; title: string };
  /** Questions answered by clicking one of the site's buttons over a hidden input (Ashby's Yes/No): the group and its buttons. */
  choiceButtons?: { group: string; option: string };
  /**
   * The site's dropdown widget (React-Select and the like): its text input, its options once
   * opened, the widget around the input, and the elements showing what is chosen (`value` for a
   * single choice, `values` for each of several). Every field whose input matches is answered
   * by typing and picking the matching option.
   */
  combobox?: { input: string; option: string; container: string; value: string; values?: string };
  /** Text fields whose answer must be one of the site's own suggestions, by field name: the suggestion elements. */
  autocomplete?: Record<string, { option: string }>;
  /** Text fields whose answer must be one of the site's suggestions, by their input (any question that uses the site's place box). */
  suggestedInput?: { input: string; option: string };
  /** The site's submit control, when it is not an ordinary form submit button (it may be `type="button"`). */
  submit?: string;
  /**
   * How the site shows that it received the application: a URL pattern, an element, and/or a
   * pattern for the page's text (regular expressions, case-insensitive for text). Any one is enough.
   */
  confirmation?: { url?: string; selector?: string; text?: string };
  /**
   * A code the site emails you before it accepts the form (Greenhouse, when its bot check is
   * unsure): the code's inputs (one per character, or one for all) and the element showing
   * the site's error for a wrong or expired code. The form is sent only once the code is in
   * and submit is pressed again.
   */
  emailCode?: { inputs: string; error?: string };
  /** A field's error message ("This field is required"): shown after submit, the form was refused before it was sent. */
  formError?: string;
};
export type QuestionLayout = { container: string; label: string; requiredMarker?: string };
export type FileUpload = { field: string; /** SHA-256 of the bytes, as 64 hex characters. */ hash: string; filename: string; mimeType: string; /** Local file the browser must upload (a copy under data/uploads); absent for in-process adapters. */ localPath?: string };
export type PreparedForm = { filled: { field: string; value: string }[]; uploads: FileUpload[]; missing: string[]; note?: string;
  /** The filled page, top to bottom, as WebP images (as many as its height needs). */
  screenshots?: Uint8Array[];
  /** Questions that appeared while filling (revealed by an earlier answer), answered or not. */
  discovered?: FormField[];
  /** Required questions that appeared while filling and have no answer: the form is not ready. */
  unanswered?: string[];
  /** File fields that could each take the résumé, with nothing to choose between them: the form is not ready. */
  resumeUnplaced?: string[] };
/** Answers for questions that appeared while filling; `unanswered` names the required ones still without one. */
export type AnswerMore = (fields: FormField[]) => { answers: Record<string, string>; unanswered: string[] };

/** What the page actually shows after filling: evidence, not the values the adapter intended. */
export type UploadedFile = { field: string; fileName: string; sizeBytes: number };
export type ObservedForm = { finalUrl: string; filled: { field: string; value: string }[]; uploads: UploadedFile[] };
export type SubmitConfirmation = { finalUrl: string; confirmationText: string | null; externalId: string | null; /** The site's own verdict, if it states one. */ result: string | null;
  /** What the site answered to what the page posted after the press ("POST host/path → 200: …"), when it was heard. */ answered?: string[] };
/**
 * The result of a send. `unknown` is the honest answer when the site's response cannot be
 * read reliably: never report success from an assumption. A pre-send failure throws.
 */
export type SubmitOutcome = { outcome: "submitted" | "rejected" | "unknown"; confirmationText?: string | null;
  confirmationImage?: Uint8Array | null; externalId?: string | null; detail?: string };

/**
 * Browser seam. A real implementation drives the supervised browser; unit tests supply a
 * fake. `clickPreview` must target the site's own non-submitting validation control and
 * must never press submit — submission is a separate, later capability.
 */
export interface FormSession {
  open(url: string, options: { allowPrivate: boolean; timeoutMs: number; site?: SiteProfile }): Promise<FormInspection & { pageUrl: string }>;
  fill(field: string, value: string): Promise<void>;
  uploadFile(field: string, filePath: string): Promise<void>;
  observe(): Promise<ObservedForm>;
  clickPreview(): Promise<boolean>;
  /**
   * Presses the site's real submit control. Called only by the submission service. Throw
   * `NothingSentError` only for a failure known to precede the press.
   */
  submitForm(options?: { challenge?: ChallengeHandoff; code?: CodeHandoff }): Promise<SubmitConfirmation>;
  screenshot(): Promise<Uint8Array>;
  /** The whole page, top to bottom, in as many WebP images as its height needs. */
  pageScreenshots?(): Promise<Uint8Array[]>;
  /** Questions the page shows now that it did not before (revealed by an earlier answer). */
  newFields?(): Promise<FormField[]>;
  close(): Promise<void>;
}
/**
 * A puzzle the submit press brought up, handed to a person at the browser window. `waiting`
 * is called once when the session starts waiting (the window is brought forward); `done` once
 * when it stops, solved or not. With `waitMs` 0 nobody is asked and nothing waits.
 */
/** The code of a send you ended while it waited on a puzzle: you apply to that one yourself. */
export const STOPPED_BY_YOU = "not_sent_apply_yourself";
export type ChallengeHandoff = { waitMs: number; waiting(): void; done(solved: boolean): void;
  /** Why you said it was not sent (the site flagged it, say), once you have: the wait ends then. */
  stopped?(): string | null };
/**
 * Asks you for a code the site emailed you, while the send waits. `ask` resolves with the code
 * you enter, or null when none came within `waitMs`; `error` is the site's message about the
 * last code tried. The code is typed into the page and never stored.
 */
export type CodeHandoff = { waitMs: number; ask(error: string | null): Promise<string | null>; done(sent: boolean): void };
export type ApplicationContext = { http: HttpClient; allowPrivate: boolean; session?: FormSession; challenge?: ChallengeHandoff; code?: CodeHandoff };

export interface ApplicationAdapter {
  readonly id: string;
  readonly version: string;
  readonly capabilities: ApplicationCapabilities;
  inspect(formUrl: string, context: ApplicationContext): Promise<FormInspection>;
  prepare(input: { inspection: FormInspection; answers: Record<string, string>; resume: FileUpload; answerMore?: AnswerMore }, context: ApplicationContext): Promise<PreparedForm>;
  /**
   * Performs the external send. Adapters whose `capabilities.submit` is false must refuse.
   * Report `unknown` when the site's response cannot be read reliably (a crash or timeout
   * after the send began is genuinely ambiguous); throw only when nothing was sent. For
   * session-backed adapters the service enforces this: a throw after `submitForm` was called
   * is recorded as unknown unless it is a `NothingSentError`. An adapter that sends without
   * the session must classify its own failures.
   */
  submit(input: { attemptId: string; formUrl: string; idempotencyKey: string; answers: Record<string, string>; resume: FileUpload }, context: ApplicationContext): Promise<SubmitOutcome>;
}

/** Manual handoff: it never pretends to fill a form. */
export class ManualApplicationAdapter implements ApplicationAdapter {
  readonly id = "manual";
  readonly version = "1";
  readonly capabilities: ApplicationCapabilities = { prepare: false, fill: false, upload: false, submit: false, reconcile: false };
  async inspect(): Promise<FormInspection> { throw new AppError("unsupported_capability", "Manual handoff has no form automation", 409); }
  async prepare(): Promise<PreparedForm> { throw new AppError("unsupported_capability", "Manual handoff has no form automation", 409); }
  async submit(): Promise<SubmitOutcome> { throw new AppError("unsupported_capability", "A manual handoff never sends anything", 409); }
}

const DEFAULT_FIELDS: FormField[] = [
  { name: "name", label: "Full name", type: "text", required: true },
  { name: "email", label: "Email", type: "email", required: true },
  { name: "phone", label: "Phone", type: "tel", required: false },
  { name: "linkedin", label: "LinkedIn", type: "url", required: false },
  { name: "resume", label: "Resume", type: "file", required: true, accept: ["application/pdf", "text/plain"] },
  { name: "coverLetter", label: "Cover letter", type: "textarea", required: false },
];

/** Deterministic fixture: fields and fault flags come from options, not the network. */
export class FixtureApplicationAdapter implements ApplicationAdapter {
  readonly id = "fixture";
  readonly version = "1";
  readonly capabilities: ApplicationCapabilities = { prepare: true, fill: true, upload: true, submit: false, reconcile: false };
  constructor(private readonly options: { fields?: FormField[]; captcha?: boolean; automationForbidden?: boolean; finalUrl?: string;
    /** The form refuses an answer while filling, as a site does (no such option, no matching suggestion). */
    refuse?: { code: string; message: string; retryable?: boolean } } = {}) {}
  async inspect(formUrl: string): Promise<FormInspection> {
    return {
      formUrl, finalUrl: this.options.finalUrl ?? formUrl,
      fields: this.options.fields ?? DEFAULT_FIELDS,
      captcha: this.options.captcha === true,
      automationForbidden: this.options.automationForbidden === true,
    };
  }
  async prepare(input: { inspection: FormInspection; answers: Record<string, string>; resume: FileUpload }): Promise<PreparedForm> {
    if (this.options.refuse) throw new SourceError(this.options.refuse.code, this.options.refuse.message, this.options.refuse.retryable === true);
    const filled: PreparedForm["filled"] = [];
    const uploads: FileUpload[] = [];
    const missing: string[] = [];
    for (const field of input.inspection.fields) {
      if (field.type === "hidden") continue;
      if (field.type === "file") {
        if (field.name === input.resume.field) { uploads.push(input.resume); continue; }
        if (field.required) missing.push(field.name);
        continue;
      }
      const raw = input.answers[field.name];
      if (raw === undefined || raw === "") { if (field.required) missing.push(field.name); continue; }
      const value = fillValue(field, raw);
      if (value === null) { missing.push(field.name); continue; }
      filled.push({ field: field.name, value });
    }
    return { filled, uploads, missing };
  }
  async submit(): Promise<SubmitOutcome> { throw new AppError("unsupported_capability", "The fixture adapter prepares in process and never sends", 409); }
}

/**
 * A checkbox answer as the page must show it: "true" or "false". Anything else is not a
 * readable yes/no and is left unfilled rather than guessed.
 */
export function checkboxValue(raw: string): "true" | "false" | null {
  const value = raw.trim().toLowerCase();
  if (["true", "yes", "y", "1", "on", "checked"].includes(value)) return "true";
  if (["false", "no", "n", "0", "off", "unchecked"].includes(value)) return "false";
  return null;
}
function listChecked(raw: string): "true" | "false" | null {
  try { const chosen: unknown = JSON.parse(raw); return Array.isArray(chosen) ? (chosen.length ? "true" : "false") : null; } catch { return null; }
}
/** The value to fill for a field, or null when the answer cannot satisfy it. */
function fillValue(field: FormField, raw: string): string | null {
  if (field.type === "select" || field.type === "radio") return field.options && !field.options.includes(raw) ? null : raw;
  if (field.type === "checkboxes") {
    let chosen: unknown;
    try { chosen = JSON.parse(raw); } catch { return null; }
    if (!Array.isArray(chosen) || chosen.some(item => typeof item !== "string" || (field.options && !field.options.includes(item)))) return null;
    return field.required && !chosen.length ? null : JSON.stringify(chosen);
  }
  if (field.type !== "checkbox") return raw;
  // A box the site also calls a choice with one option is answered with a list: ticked when chosen.
  const checked = raw.trim().startsWith("[") ? listChecked(raw) : checkboxValue(raw);
  // A required checkbox (a consent, say) answered "no" cannot produce a valid form.
  return checked === null || (field.required && checked === "false") ? null : checked;
}

/** File fields plainly asking for something other than the résumé. */
const OTHER_FILE = /cover|letter|transcript|portfolio|writing|sample|certificat|reference|photo|headshot|picture|avatar|image/i;

/** Whether a file field's accept list (if it has one) admits this file: by type, type family or extension. */
export function acceptsFile(field: FormField, file: { mimeType: string; filename: string }): boolean {
  if (!field.accept?.length) return true;
  const mime = file.mimeType.toLowerCase(), name = file.filename.toLowerCase();
  return field.accept.some(raw => {
    const entry = raw.trim().toLowerCase();
    if (!entry) return false;
    if (entry.startsWith(".")) return name.endsWith(entry);
    if (entry === "*/*" || entry === "*") return true;
    if (entry.endsWith("/*")) return mime.startsWith(entry.slice(0, -1));
    return mime === entry;
  });
}
/** What to say when the résumé could not be placed. */
export function resumeUnplacedDetail(fields: string[]): string {
  return `The résumé could not be placed: no single file field both is for it and takes its file type (${fields.join(", ")})`;
}

type Factory = (options?: Record<string, unknown>) => ApplicationAdapter;
/** Fills a live form from the recorded answers, uploading the resume by its verified path. */
async function fillLiveForm(session: FormSession, fields: FormField[], answers: Record<string, string>, resume: FileUpload): Promise<PreparedForm> {
  const intended: PreparedForm = { filled: [], uploads: [], missing: [] };
  // Files first: sites that read the uploaded résumé fill fields from it, and the recorded
  // answers must be what is left in those fields, not what the site guessed.
  const ordered = [...fields.filter(field => field.type === "file"), ...fields.filter(field => field.type !== "file")];
  // The résumé goes in the field of that name, else the file field the form labels as the résumé,
  // else the form's only file field that is not plainly for something else (a plain
  // "Attachments", say). A field whose accept list refuses the résumé's type is never a fallback.
  // Several such fields and no way to tell: the résumé is unplaced and the form is not ready,
  // never sent without it.
  const files = fields.filter(field => field.type === "file");
  const named = (field: FormField) => field.name === resume.field;
  const labelled = (field: FormField) => /r[ée]sum[ée]|\bcv\b/i.test(field.label);
  // Fields that could be for the résumé: named or labelled for it, or not plainly for something else.
  const candidates = files.filter(field => named(field) || labelled(field) || !OTHER_FILE.test(`${field.label} ${field.name}`));
  const fitting = candidates.filter(field => acceptsFile(field, resume));
  const resumeField = fitting.find(named) ?? fitting.find(labelled) ?? (fitting.length === 1 ? fitting[0] : undefined);
  // A form with somewhere for the résumé but no one place it fits (none takes its type, or
  // several could) is not ready; only a form whose file fields are all for other things passes.
  if (!resumeField && candidates.length) intended.resumeUnplaced = candidates.map(field => field.name);
  for (const field of ordered) {
    if (field.type === "hidden") continue;
    if (field.type === "file") {
      if (field === resumeField) {
        if (!resume.localPath) { intended.missing.push(field.name); continue; }
        await session.uploadFile(field.name, resume.localPath);
        intended.uploads.push({ ...resume, field: field.name });
      } else if (field.required && !intended.resumeUnplaced?.includes(field.name)) intended.missing.push(field.name);
      continue;
    }
    const raw = answers[field.name];
    if (raw === undefined || raw === "") { if (field.required) intended.missing.push(field.name); continue; }
    const value = fillValue(field, raw);
    if (value === null) { intended.missing.push(field.name); continue; }
    await session.fill(field.name, value);
    intended.filled.push({ field: field.name, value });
  }
  return intended;
}

/**
 * A browser-backed adapter over an injected `FormSession`; it needs the supervised browser.
 * Site adapters are this with their own id, URL rule and `SiteProfile`.
 */
export class BrowserFormAdapter implements ApplicationAdapter {
  readonly capabilities: ApplicationCapabilities = { prepare: true, fill: true, upload: true, submit: true, reconcile: false };
  constructor(readonly id: string, readonly version: string, private readonly site: SiteProfile = {},
    /** The form's own URL, from a posting URL the site also accepts (Lever postings apply at `/apply`). */
    private readonly formUrlOf: (url: string) => string = url => url,
    /**
     * What the site says about its questions beyond the page (Greenhouse's dropdown options are
     * only in the page once opened, and in its public questions API). Used when preparing, so the
     * answer bank asks with the right type and options; never needed to send.
     */
    private readonly describe?: (fields: FormField[], formUrl: string, context: ApplicationContext) => Promise<FormField[]>) {}
  async inspect(formUrl: string, context: ApplicationContext): Promise<FormInspection> {
    const session = requireSession(context);
    const url = this.formUrlOf(formUrl);
    const opened = await session.open(url, { allowPrivate: context.allowPrivate, timeoutMs: 30_000, site: this.site });
    const fields = this.describe ? await this.describe(opened.fields, opened.pageUrl, context).catch(() => opened.fields) : opened.fields;
    return { formUrl: url, finalUrl: opened.pageUrl, fields, captcha: opened.captcha, automationForbidden: opened.automationForbidden, challenge: opened.challenge ?? null };
  }
  async prepare(input: { inspection: FormInspection; answers: Record<string, string>; resume: FileUpload; answerMore?: AnswerMore }, context: ApplicationContext): Promise<PreparedForm> {
    const session = requireSession(context);
    const intended = await fillLiveForm(session, input.inspection.fields, input.answers, input.resume);
    // A partial form is never presented as ready, and a preview is never triggered for one.
    if (intended.missing.length || intended.resumeUnplaced?.length) return intended;
    // An answer can reveal another question (Greenhouse asks for race once "Hispanic/Latino" is
    // "No"): the page is read again and new questions are answered, a few rounds at most.
    const discovered: FormField[] = [];
    for (let round = 0; round < 4 && session.newFields; round++) {
      const seen = (await session.newFields().catch(() => [])).filter(field => field.type !== "hidden");
      if (!seen.length) break;
      // What the site says about them (a dropdown's options) is added, as for the first questions.
      const fresh = this.describe ? await this.describe(seen, input.inspection.finalUrl || input.inspection.formUrl, context).catch(() => seen) : seen;
      discovered.push(...fresh);
      const more = input.answerMore ? input.answerMore(fresh) : { answers: {}, unanswered: fresh.filter(field => field.required).map(field => field.name) };
      const filled = await fillLiveForm(session, fresh.filter(field => field.type !== "file"), more.answers, input.resume);
      intended.filled.push(...filled.filled);
      const unanswered = [...new Set([...more.unanswered, ...filled.missing])];
      if (unanswered.length) {
        // Not ready: what the page shows now is kept, and the new questions wait for answers.
        const screenshots = session.pageScreenshots ? await session.pageScreenshots().catch(() => []) : [];
        return { ...intended, missing: [], discovered, unanswered, ...(screenshots.length ? { screenshots } : {}) };
      }
    }
    const observed = await session.observe(); // report what the page shows, not what we typed
    await session.clickPreview();             // the site's own validation control, never submit
    // What you approve is what the page showed: the filled form, every part of it.
    const screenshots = session.pageScreenshots ? await session.pageScreenshots().catch(() => []) : [];
    return { filled: observed.filled, uploads: intended.uploads, missing: [], ...(screenshots.length ? { screenshots } : {}), ...(discovered.length ? { discovered } : {}) };
  }
  /** The only code path that presses submit, and only the submission service calls it. */
  async submit(input: { attemptId: string; formUrl: string; idempotencyKey: string; answers: Record<string, string>; resume: FileUpload }, context: ApplicationContext): Promise<SubmitOutcome> {
    const session = requireSession(context);
    // Sending is a fresh, complete submission: fill the live form again, then press submit.
    const opened = await session.open(this.formUrlOf(input.formUrl), { allowPrivate: context.allowPrivate, timeoutMs: 30_000, site: this.site });
    // A site that now blocks automation is a pre-send refusal: nothing was sent.
    if (opened.captcha) throw new SourceError("submit_blocked", "The site now presents a CAPTCHA; nothing was sent", false);
    if (opened.automationForbidden) throw new SourceError("submit_blocked", "The site now forbids automation; nothing was sent", false);
    // A form that has not drawn is never submitted empty; the send can be tried again.
    if (!opened.fields.some(field => field.type !== "hidden")) throw new SourceError("form_unavailable", "The form showed no questions; nothing was sent", true);
    const intended = await fillLiveForm(session, opened.fields, input.answers, input.resume);
    if (intended.resumeUnplaced?.length) throw new SourceError("resume_unplaced", `${resumeUnplacedDetail(intended.resumeUnplaced)}; nothing was sent`, false);
    if (intended.missing.length) throw new SourceError("unsupported_required_fields", `Required fields could not be filled: ${intended.missing.join(", ")}`, false);
    // Questions an answer reveals are filled from the approved answers too; one without an answer stops the send.
    for (let round = 0; round < 4 && session.newFields; round++) {
      const fresh = (await session.newFields().catch(() => [])).filter(field => field.type !== "hidden" && field.type !== "file");
      if (!fresh.length) break;
      const more = await fillLiveForm(session, fresh, input.answers, input.resume);
      if (more.missing.length) throw new SourceError("unsupported_required_fields", `A question appeared that the approved answers do not cover: ${more.missing.join(", ")}`, false);
    }
    const confirmation = await session.submitForm({ challenge: context.challenge, code: context.code });
    // The whole confirmation page, like a posting capture; the visible part only if that fails.
    const image = (session.pageScreenshots ? (await session.pageScreenshots().catch(() => []))[0] : undefined) ?? await session.screenshot().catch(() => null);
    const text = confirmation.confirmationText?.trim() ?? null;
    // No readable confirmation is not a success: it is an unknown the operator must resolve.
    if (!text && !confirmation.externalId) return { outcome: "unknown", confirmationText: null, confirmationImage: image, detail: `The site showed no readable confirmation of the send${unconfirmedDetail(confirmation)}` };
    // A site that says it rejected the application is believed.
    const rejected = confirmation.result?.toLowerCase() === "rejected";
    return { outcome: rejected ? "rejected" : "submitted", confirmationText: text, confirmationImage: image, externalId: confirmation.externalId,
      detail: rejected ? "The site reported the submission was rejected" : undefined };
  }
}
/** After an unconfirmed send, what the site answered once submit was pressed: the one thing that can say whether it arrived. */
export function unconfirmedDetail(confirmation: SubmitConfirmation): string {
  if (!confirmation.answered) return "";
  // Only what was heard is said: a post to a host not watched (a third-party form processor) is not seen.
  if (!confirmation.answered.length) return ". Submit was pressed; no post to the form's own site was seen afterwards";
  return `. Submit was pressed; the site answered: ${confirmation.answered.join(" | ")}`;
}
function requireSession(context: ApplicationContext): FormSession {
  if (!context.session) throw new AppError("session_unavailable", "This adapter needs the supervised browser session", 409);
  return context.session;
}

const factories = new Map<string, Factory>();
const matchers = new Map<string, (url: URL) => boolean>();
/** `matches` says which form URLs this adapter handles, so a posting's own URL picks its adapter. */
export function registerApplicationAdapter(id: string, factory: Factory, matches?: (url: URL) => boolean): void {
  factories.set(id, factory);
  if (matches) matchers.set(id, matches);
}
/** The adapter registered for a form URL's site, or null when no site adapter claims it. */
export function applicationAdapterForUrl(formUrl: string): string | null {
  let url: URL;
  try { url = new URL(formUrl); } catch { return null; }
  for (const [id, matches] of matchers) if (matches(url)) return id;
  return null;
}
export function applicationAdapterIds(): string[] { return [...factories.keys()].sort(); }
export function createApplicationAdapter(id: string, options?: Record<string, unknown>): ApplicationAdapter {
  const factory = factories.get(id);
  if (!factory) throw new AppError("unknown_adapter", `No application adapter is registered as ${id}`);
  return factory(options);
}
registerApplicationAdapter("manual", () => new ManualApplicationAdapter());
registerApplicationAdapter("fixture", options => new FixtureApplicationAdapter(options as ConstructorParameters<typeof FixtureApplicationAdapter>[0]));
registerApplicationAdapter("fixture-form", () => new BrowserFormAdapter("fixture-form", "1"));
