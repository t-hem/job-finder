import type { SupervisedBrowser } from "./browser.js";
import { NothingSentError, SourceError } from "./errors.js";
import { assertImportableUrl } from "./net.js";
import { guardBrowserRequests } from "./browser-network.js";
import { webpScreenshot } from "./screenshots.js";
import type { ChallengeHandoff, FormField, FormInspection, FormSession, ObservedForm, SiteProfile, SubmitConfirmation } from "./adapters/application.js";

/** Narrow browser-side interop: these callbacks are serialized into the page, not run in Node. */
type ControlLike = {
  tagName: string; id: string; value: string; checked?: boolean; textContent: string | null;
  files?: { length: number; item(index: number): { name: string; size: number } | null } | null;
  getAttribute(name: string): string | null;
  closest(selector: string): ControlLike | null;
  querySelectorAll(selector: string): ArrayLike<unknown>;
  dispatchEvent(event: unknown): boolean;
};
type FormGlobals = {
  document: { querySelectorAll(selector: string): ArrayLike<unknown>; querySelector(selector: string): unknown };
  getComputedStyle(element: unknown): { display: string; visibility: string };
  Event: new (type: string, init?: { bubbles?: boolean }) => unknown;
};
type UploadHandle = { uploadFile(...paths: string[]): Promise<void> };
type ClickHandle = { click(): Promise<void>; dispose(): Promise<void> };
type NamedControl = ControlLike & { form: ControlLike | null };

/**
 * Candidates for a site's own non-submitting validation control. A candidate is clicked only
 * if it cannot submit a form: a `<button>` needs an explicit `type="button"` (a button with no
 * type submits its form) and an `<input>` must be `type="button"`.
 */
const PREVIEW_SELECTOR = "[data-apply-action='preview'], button[name='preview'], input[type='button'][name='preview']";
/** An explicitly marked submit control, anywhere on the page. */
const MARKED_SUBMIT_SELECTOR = "[data-apply-action='submit']";
/**
 * Otherwise, a generic submit control inside the application form (the form that owns most
 * of the named fields), never a search or newsletter form elsewhere on the page. Explicit
 * submit types win over a type-less button.
 */
const FORM_SUBMIT_SELECTORS = ["button[type='submit'], input[type='submit']", "button:not([type])"];
/** A confirmation the site actually rendered, plus any reference it printed. */
const CONFIRMATION_SELECTOR = "[data-apply-confirmation], #confirmation, [role='status'][data-apply-result]";
const REFERENCE_SELECTOR = "[data-apply-reference]";
/** A fixture's own marker for a challenge waiting on a person. Real challenges are found by `CHALLENGE_SCRIPT`. */
const CAPTCHA_SELECTOR = "[data-apply-captcha]";
/**
 * Runs in the page. Names the challenge vendor the page loads, if any, and says whether one is
 * visibly waiting for a person: a checkbox or puzzle frame that is shown. Invisible challenges
 * (reCAPTCHA `size=invisible`, a hidden hCaptcha frame, a puzzle frame not yet shown) score the
 * browser in the background and are not a block by themselves.
 */
const CHALLENGE_SCRIPT = `(() => {
  const vendors = [["recaptcha", /recaptcha/i], ["hcaptcha", /hcaptcha/i], ["turnstile", /challenges\\.cloudflare\\.com/i],
    ["datadome", /captcha-delivery/i], ["arkose", /arkoselabs|funcaptcha/i]];
  const sources = [...document.querySelectorAll("script[src], iframe")].map(el => el.src || "").concat([...document.querySelectorAll("iframe")].map(f => f.title || ""));
  const vendor = (vendors.find(([, pattern]) => sources.some(src => pattern.test(src))) || [null])[0];
  const shown = frame => {
    if (/[?&]size=invisible/.test(frame.src || "")) return false;
    const box = frame.getBoundingClientRect();
    if (box.width < 30 || box.height < 30) return false;
    for (let el = frame; el; el = el.parentElement) {
      const style = getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const frames = [...document.querySelectorAll("iframe")].filter(f => vendors.some(([, pattern]) => pattern.test(f.src || "") || pattern.test(f.title || "")));
  return { vendor, visible: frames.some(shown) || document.querySelector(${JSON.stringify("[data-apply-captcha]")}) !== null };
})()`;
const FORBIDDEN_SELECTOR = "[data-apply-automation-forbidden]";

/** Field names come from the page, so they are validated before use in a CSS selector. */
function nameSelector(name: string): string {
  if (!/^[A-Za-z0-9_.\-[\]]{1,200}$/.test(name)) throw new SourceError("unsupported_field", `Field name ${JSON.stringify(name)} cannot be targeted safely`, false);
  return `[name='${name.replace(/'/g, "\\'")}']`;
}

/** Real browser session over the supervised browser. It fills and previews; only `submitForm` presses submit. */
export class PuppeteerFormSession implements FormSession {
  private page: import("puppeteer-core").Page | null = null;
  private site: SiteProfile = {};
  constructor(private readonly browser: SupervisedBrowser, private readonly options: { timeoutMs?: number } = {}) {}

  async open(url: string, options: { allowPrivate: boolean; timeoutMs: number; site?: SiteProfile }): Promise<FormInspection & { pageUrl: string }> {
    await assertImportableUrl(url, { allowPrivate: options.allowPrivate });
    this.site = options.site ?? {};
    const browser = await this.browser.ensure();
    const page = await browser.newPage();
    this.page = page;
    await guardBrowserRequests(page, options.allowPrivate);
    await page.setViewport({ width: 1280, height: 900 });
    try { await page.goto(url, { waitUntil: "load", timeout: options.timeoutMs }); }
    catch (error) { throw new SourceError("form_unavailable", error instanceof Error && /timeout/i.test(error.message) ? "The application form timed out" : "The application form could not be loaded", true); }
    // A permitted URL may redirect into the local network; re-check the address we reached.
    await assertImportableUrl(page.url(), { allowPrivate: options.allowPrivate });
    // Client-rendered forms draw their fields after load.
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 8000 }).catch(() => undefined);
    const found = await page.evaluate((selectors: { captcha: string; forbidden: string; question: SiteProfile["question"] | null }) => {
      const g = globalThis as unknown as FormGlobals;
      const reader = (element: unknown): ControlLike => element as ControlLike;
      // A required marker (✱ or *) is part of the label's text; it is read, then dropped.
      const marked = (text: string): boolean => /[✱*]\s*$/.test(text.trim());
      const clean = (text: string | null | undefined): string => (text ?? "").replace(/\s+/g, " ").replace(/\s*[✱*]\s*$/, "").trim();
      const question = (el: ControlLike): { text: string; required: boolean } | null => {
        if (!selectors.question) return null;
        const container = el.closest(selectors.question.container);
        if (!container) return null;
        const label = reader(Array.from(container.querySelectorAll(selectors.question.label))[0] ?? null);
        if (!label) return null;
        const flagged = selectors.question.requiredMarker ? container.querySelectorAll(selectors.question.requiredMarker).length > 0 : false;
        return { text: label.textContent ?? "", required: flagged || marked(label.textContent ?? "") };
      };
      const labelOf = (el: ControlLike): string => {
        const aria = el.getAttribute("aria-label"); if (aria) return aria;
        if (el.id) { const explicit = g.document.querySelector(`label[for='${el.id}']`); if (explicit) return reader(explicit).textContent ?? el.id; }
        // The site's own question text, when it names one: a wrapping label can also hold status
        // text ("Analyzing resume.") or a whole question with its controls.
        const asked = question(el)?.text; if (asked?.trim()) return asked;
        const wrapped = el.closest("label"); if (wrapped && wrapped.textContent?.trim()) return wrapped.textContent;
        return el.getAttribute("name") || "";
      };
      const fields = Array.from(g.document.querySelectorAll("input[name], select[name], textarea[name]")).map(reader)
        .filter(el => { const style = g.getComputedStyle(el); return style.display !== "none" && style.visibility !== "hidden"; })
        .map(el => {
          const tagName = el.tagName.toLowerCase(), declared = (el.getAttribute("type") ?? "text").toLowerCase();
          const type = tagName === "select" ? "select" : tagName === "textarea" ? "textarea" : declared;
          const options = tagName === "select" ? Array.from(el.querySelectorAll("option")).map(o => reader(o).getAttribute("value") ?? "").filter(Boolean) : [];
          const accept = type === "file" ? (el.getAttribute("accept") ?? "").split(",").map(v => v.trim()).filter(Boolean) : [];
          const label = labelOf(el), asked = question(el);
          return { name: el.getAttribute("name") ?? "", label: clean(label), type,
            required: el.getAttribute("required") !== null || el.getAttribute("aria-required") === "true" || marked(label) || asked?.required === true,
            options: options.length ? options : undefined, accept: accept.length ? accept : undefined,
            // A group's question: its fieldset legend, else the site's question text.
            groupLabel: (() => { const set = el.closest("fieldset"); const legend = set ? reader(Array.from(set.querySelectorAll("legend"))[0] ?? null) : null;
              return clean(legend?.textContent) || clean(asked?.text); })(), value: el.getAttribute("value") ?? "on" };
        }).filter(field => field.name);
      // Radio buttons, and checkboxes sharing a name, are one question with options.
      const grouped: typeof fields = [];
      const seen = new Map<string, (typeof fields)[number]>();
      for (const field of fields) {
        const groupable = field.type === "radio" || field.type === "checkbox";
        const several = groupable && fields.filter(other => other.name === field.name && other.type === field.type).length > 1;
        if (!(field.type === "radio" || several)) { grouped.push(field); continue; }
        const existing = seen.get(field.name);
        if (existing) { existing.options!.push(field.value); existing.required ||= field.required; continue; }
        const group = { ...field, type: field.type === "radio" ? "radio" : "checkboxes", label: field.groupLabel || field.name, options: [field.value] };
        seen.set(field.name, group); grouped.push(group);
      }
      return { fields: grouped.map(({ groupLabel: _g, value: _v, ...field }) => field), captcha: g.document.querySelector(selectors.captcha) !== null, automationForbidden: g.document.querySelector(selectors.forbidden) !== null };
    }, { captcha: CAPTCHA_SELECTOR, forbidden: FORBIDDEN_SELECTOR, question: this.site.question ?? null });
    const challenge = await page.evaluate(CHALLENGE_SCRIPT) as { vendor: string | null; visible: boolean };
    return { formUrl: url, finalUrl: page.url(), pageUrl: page.url(), fields: found.fields as FormField[], captcha: found.captcha || challenge.visible,
      automationForbidden: found.automationForbidden, challenge: challenge.vendor };
  }

  async fill(field: string, value: string): Promise<void> {
    const page = this.requirePage();
    const suggestions = this.site.autocomplete?.[field];
    if (suggestions) return this.#pickSuggestion(page, field, value, suggestions.option);
    const ok = await page.evaluate((selector: string, val: string) => {
      const g = globalThis as unknown as FormGlobals;
      const all = Array.from(g.document.querySelectorAll(selector)) as unknown as ControlLike[];
      const el = all[0];
      if (!el) return false;
      const tagName = el.tagName.toLowerCase(), type = (el.getAttribute("type") ?? "").toLowerCase();
      // Frameworks listen for these events; setting `.value` alone is invisible to them.
      const notify = (target: ControlLike) => { target.dispatchEvent(new g.Event("input", { bubbles: true })); target.dispatchEvent(new g.Event("change", { bubbles: true })); };
      if (tagName === "input" && type === "radio") {
        const choice = all.find(option => (option.getAttribute("value") ?? "on") === val);
        if (!choice) return false;
        choice.checked = true; notify(choice); return true;
      }
      if (tagName === "input" && type === "checkbox" && all.length > 1) {
        const chosen = JSON.parse(val) as string[]; // a checkbox group's answer is a JSON list of values
        for (const option of all) { option.checked = chosen.includes(option.getAttribute("value") ?? "on"); notify(option); }
        return true;
      }
      if (tagName === "input" && type === "checkbox") el.checked = val === "true"; // the adapter normalizes checkbox answers to "true"/"false"
      else el.value = val;
      notify(el);
      return true;
    }, nameSelector(field), value);
    if (!ok) throw new SourceError("field_missing", `The form no longer has a field named ${field}`, true);
  }

  /**
   * Types the answer like a person and picks the site's own suggestion that matches it: the one
   * whose text is the answer, else the only one that starts with it. Anything else is left for
   * the answer to be made exact; a suggestion is never guessed.
   */
  async #pickSuggestion(page: import("puppeteer-core").Page, field: string, value: string, option: string): Promise<void> {
    const selector = nameSelector(field);
    const input = await page.$(selector);
    if (!input) throw new SourceError("field_missing", `The form no longer has a field named ${field}`, true);
    try {
      await input.click({ count: 3 });
      await page.keyboard.press("Backspace");
      await input.type(value, { delay: 40 });
      await page.waitForFunction(`[...document.querySelectorAll(${JSON.stringify(option)})].some(el => el.getClientRects().length)`, { timeout: 15_000 })
        .catch(() => { throw new SourceError("autocomplete_no_match", `The site suggested nothing for ${field} = ${JSON.stringify(value)}`, false); });
      const texts = await page.$$eval(option, els => els.map(el => (el as unknown as { textContent: string | null }).textContent?.replace(/\s+/g, " ").trim() ?? ""));
      const wanted = value.replace(/\s+/g, " ").trim().toLowerCase();
      let index = texts.findIndex(text => text.toLowerCase() === wanted);
      if (index < 0) { const starts = texts.flatMap((text, i) => text.toLowerCase().startsWith(wanted) ? [i] : []); if (starts.length === 1) index = starts[0]!; }
      if (index < 0) throw new SourceError("autocomplete_no_match", `${JSON.stringify(value)} is not one of the site's suggestions for ${field}: ${texts.slice(0, 6).join("; ")}`, false);
      const handles = await page.$$(option);
      await handles[index]!.click();
      await Promise.all(handles.map(handle => handle.dispose().catch(() => undefined)));
    } finally { await input.dispose().catch(() => undefined); }
  }

  async uploadFile(field: string, filePath: string): Promise<void> {
    const page = this.requirePage();
    const input: UploadHandle | null = await page.$(`${nameSelector(field)}[type='file']`);
    if (!input) throw new SourceError("field_missing", `The form has no file input named ${field}`, true);
    await input.uploadFile(filePath);
    // Sites that read the résumé fill fields from it; let that finish before anything is filled.
    await page.waitForNetworkIdle({ idleTime: 600, timeout: 15_000 }).catch(() => undefined);
  }

  async observe(): Promise<ObservedForm> {
    const page = this.requirePage();
    const observed = await page.evaluate(() => {
      const g = globalThis as unknown as FormGlobals;
      const reader = (element: unknown): ControlLike => element as ControlLike;
      const filled: { field: string; value: string }[] = [], uploads: { field: string; fileName: string; sizeBytes: number }[] = [];
      const controls = Array.from(g.document.querySelectorAll("input[name], select[name], textarea[name]")).map(reader);
      const done = new Set<string>();
      for (const el of controls) {
        const name = el.getAttribute("name") ?? ""; if (!name) continue;
        const tagName = el.tagName.toLowerCase(), type = (el.getAttribute("type") ?? "").toLowerCase();
        if (tagName === "input" && type === "file") {
          const file = el.files && el.files.length ? el.files.item(0) : null;
          if (file) uploads.push({ field: name, fileName: file.name, sizeBytes: file.size });
          continue;
        }
        if (tagName === "input" && type === "hidden") continue;
        // A radio or checkbox group reports once: the chosen value, or the list of checked values.
        const group = controls.filter(other => other.getAttribute("name") === name && (other.getAttribute("type") ?? "").toLowerCase() === type);
        if (tagName === "input" && (type === "radio" || (type === "checkbox" && group.length > 1))) {
          if (done.has(name)) continue;
          done.add(name);
          const checked = group.filter(option => option.checked).map(option => option.getAttribute("value") ?? "on");
          if (type === "radio") { if (checked.length) filled.push({ field: name, value: checked[0]! }); }
          else filled.push({ field: name, value: JSON.stringify(checked) });
          continue;
        }
        const value = tagName === "input" && (type === "checkbox" || type === "radio") ? (el.checked ? "true" : "false") : el.value;
        if (value !== "" || type === "checkbox") filled.push({ field: name, value });
      }
      return { filled, uploads };
    });
    return { finalUrl: page.url(), filled: observed.filled, uploads: observed.uploads };
  }

  /** Clicks only the site's own preview/validation control; returns false if there is none. */
  async clickPreview(): Promise<boolean> {
    const page = this.requirePage();
    const handle = await page.evaluateHandle((selector: string) => {
      const g = globalThis as unknown as FormGlobals;
      return Array.from(g.document.querySelectorAll(selector)).map(element => element as ControlLike).find(el => {
        const tagName = el.tagName.toLowerCase(), type = (el.getAttribute("type") ?? "").toLowerCase();
        // Anything that could submit or reset the form is never a preview, whatever it is named.
        if (tagName === "button" || tagName === "input") return type === "button";
        return true;
      }) ?? null;
    }, PREVIEW_SELECTOR);
    const control = handle.asElement() as unknown as ClickHandle | null;
    if (!control) { await handle.dispose(); return false; }
    try { await control.click(); } finally { await control.dispose().catch(() => undefined); }
    await page.waitForNetworkIdle({ idleTime: 400, timeout: Math.min(this.options.timeoutMs ?? 20_000, 8000) }).catch(() => undefined);
    return true;
  }

  async close(): Promise<void> {
    if (this.page) { await this.page.close().catch(() => undefined); this.page = null; }
  }
  /**
   * Presses the site's real submit control and reads whatever confirmation it renders.
   * Nothing is inferred: if the site shows no readable confirmation, both fields are null
   * and the caller must treat the send as unknown.
   */
  async submitForm(options: { challenge?: ChallengeHandoff } = {}): Promise<SubmitConfirmation> {
    const page = this.requirePage();
    const handle = this.site.submit ? await page.evaluateHandle((selector: string) => (globalThis as unknown as FormGlobals).document.querySelector(selector), this.site.submit)
      : await page.evaluateHandle((marked: string, generic: string[]) => {
      const g = globalThis as unknown as FormGlobals;
      const explicit = g.document.querySelector(marked);
      if (explicit) return explicit;
      const owners = new Map<unknown, number>();
      for (const element of Array.from(g.document.querySelectorAll("input[name], select[name], textarea[name]"))) {
        const form = (element as NamedControl).form;
        if (form) owners.set(form, (owners.get(form) ?? 0) + 1);
      }
      let best: ControlLike | null = null, most = 0;
      for (const [form, count] of owners) if (count > most) { best = form as ControlLike; most = count; }
      if (!best) return null;
      for (const selector of generic) { const found = best.querySelectorAll(selector); if (found.length) return found[0]; }
      return null;
    }, MARKED_SUBMIT_SELECTOR, FORM_SUBMIT_SELECTORS);
    const control = handle.asElement() as unknown as ClickHandle | null;
    if (!control) { await handle.dispose(); throw new NothingSentError("submit_control_missing", "The form has no submit control; nothing was sent", false); }
    const timeout = Math.min(this.options.timeoutMs ?? 20_000, 15_000);
    // A native form navigates after the click, while a script-driven one updates in place.
    // Listen for navigation before clicking so a fast one is not missed.
    const navigated = page.waitForNavigation({ waitUntil: "load", timeout }).then(() => true, () => false);
    let left = false;
    const pressedAt = page.url();
    void navigated.then(ok => { left = ok; });
    try { await control.click(); } finally { await control.dispose().catch(() => undefined); }
    await Promise.race([navigated, page.waitForNetworkIdle({ idleTime: 600, timeout }).catch(() => undefined)]);
    const confirmed = this.site.confirmation;
    if (confirmed) {
      // The site's own confirmation: its thank-you URL or element. While neither shows, a
      // challenge puzzle the press brought up means the form was never posted.
      let deadline = Date.now() + timeout;
      const handoff = options.challenge && options.challenge.waitMs > 0 ? options.challenge : null;
      let asked = false;
      const finish = (solved: boolean) => { if (asked) { asked = false; handoff!.done(solved); } };
      try { for (;;) {
        const state = await page.evaluate(`(() => ({ confirmed: ${confirmed.url ? `new RegExp(${JSON.stringify(confirmed.url)}).test(location.href)` : "false"}
          || ${confirmed.selector ? `document.querySelector(${JSON.stringify(confirmed.selector)}) !== null` : "false"},
          text: (${confirmed.selector ? `document.querySelector(${JSON.stringify(confirmed.selector)})` : "null"} || document.querySelector("main") || document.body)?.innerText?.trim().slice(0, 2000) ?? null,
          challenge: ${CHALLENGE_SCRIPT}.visible }))()`).catch(() => null) as { confirmed: boolean; text: string | null; challenge: boolean } | null;
        if (state?.confirmed) { finish(true); return { finalUrl: page.url(), confirmationText: state.text || null, externalId: null, result: null }; }
        // Only on the page that was pressed: after a navigation the form was posted, and a
        // challenge on the next page says nothing about whether it arrived.
        const unsent = !left && page.url() === pressedAt;
        if (state?.challenge && unsent && !asked) {
          if (!handoff) throw new NothingSentError("challenge_presented", "The site asked for a CAPTCHA puzzle before sending; nothing was sent", false);
          // A person solves it in this window; the site posts the form once it is solved.
          asked = true;
          handoff.waiting();
          await page.bringToFront().catch(() => undefined);
          deadline = Date.now() + handoff.waitMs;
        }
        if (Date.now() > deadline) {
          if (asked && unsent) {
            finish(false);
            throw new NothingSentError("challenge_presented", `The CAPTCHA puzzle was not solved within ${Math.round(handoff!.waitMs / 60000)} minutes; nothing was sent`, false);
          }
          finish(false);
          return { finalUrl: page.url(), confirmationText: null, externalId: null, result: null };
        }
        await new Promise(resolve => setTimeout(resolve, 400));
      } } finally { finish(false); }
    }
    const read = () => page.evaluate((selectors: { confirmation: string; reference: string }) => {
      const g = globalThis as unknown as FormGlobals;
      const read = (selector: string): { text: string | null; result: string | null } => {
        const element = g.document.querySelector(selector) as unknown as { textContent: string | null; getAttribute(name: string): string | null } | null;
        return { text: element?.textContent?.trim() ?? null, result: element?.getAttribute("data-apply-result") ?? null };
      };
      const confirmation = read(selectors.confirmation);
      return { confirmationText: confirmation.text, result: confirmation.result, externalId: read(selectors.reference).text };
    }, { confirmation: CONFIRMATION_SELECTOR, reference: REFERENCE_SELECTOR });
    let found: { confirmationText: string | null; result: string | null; externalId: string | null };
    try { found = await read(); }
    catch {
      // The page was replaced mid-read by the navigation the click started: read the new one.
      await navigated;
      try { found = await read(); }
      catch { found = { confirmationText: null, result: null, externalId: null }; } // unreadable, so the outcome is unknown
    }
    return { finalUrl: page.url(), confirmationText: found.confirmationText, externalId: found.externalId, result: found.result };
  }

  /** Evidence for whatever happened on the page, used as the submission receipt. */
  async screenshot(): Promise<Uint8Array> {
    return (await webpScreenshot(this.requirePage())).image;
  }
  private requirePage(): import("puppeteer-core").Page {
    if (!this.page) throw new SourceError("session_closed", "The browser session is not open", false);
    return this.page;
  }
}
