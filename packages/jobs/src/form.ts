import type { SupervisedBrowser } from "./browser.js";
import { NothingSentError, SourceError } from "./errors.js";
import { assertImportableUrl } from "./net.js";
import { guardBrowserRequests } from "./browser-network.js";
import { webpScreenshot } from "./screenshots.js";
import { STOPPED_BY_YOU, type ChallengeHandoff, type CodeHandoff, type FormField, type FormInspection, type FormSession, type ObservedForm, type SiteProfile, type SubmitConfirmation } from "./adapters/application.js";
type Page = import("puppeteer-core").Page;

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
    // An invisible check, or hCaptcha's helper frames (its "enclave", full-page sized but never a
    // puzzle anyone sees), is not a puzzle on screen.
    if (/[?&]size=invisible|hcaptcha-enclave/.test(frame.src || "")) return false;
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

/** Field keys come from the page, so they are validated before use in a CSS selector. */
function safeKey(key: string): string {
  if (!/^[A-Za-z0-9_.\-[\]]{1,200}$/.test(key)) throw new SourceError("unsupported_field", `Field ${JSON.stringify(key)} cannot be targeted safely`, false);
  return key.replace(/'/g, "\\'");
}
function nameSelector(name: string): string { return `[name='${safeKey(name)}']`; }

/**
 * How one field is found again on the page: by its name, else its id, else the question
 * container's `data-field-path` (React forms often leave controls unnamed). `buttons` is a
 * question answered by clicking one of the site's choice buttons (Ashby's Yes/No).
 */
type Target = { selector: string; type: string; control: "input" | "buttons" | "combobox" | "listbox"; /** Options are offered by their visible labels. */ byLabel?: boolean };

/**
 * A cookie or consent manager's banner and settings panel, whichever site draws it: by the words
 * "cookie" or the common consent tools' own names (OneTrust, Cookiebot, TrustArc, Osano, Didomi,
 * Usercentrics, iubenda, Quantcast, Termly). Not a bare "consent", which application forms use
 * for their own questions ("I consent to the processing of my data").
 */
export const CONSENT_MANAGER = ["[id*='cookie' i]", "[class*='cookie' i]", "[data-ui*='cookie' i]", "[aria-label*='cookie' i]",
  "[id^='onetrust' i]", "[class*='onetrust' i]", "[id^='ot-sdk' i]", "[class*='ot-sdk' i]", "[id*='cookiebot' i]", "[id*='truste' i]",
  "[class*='truste' i]", "[class*='osano' i]", "[id*='didomi' i]", "[id*='usercentrics' i]", "[id*='iubenda' i]", "[class*='qc-cmp' i]",
  "[id*='termly' i]"].join(", ");

/**
 * Runs in the page with the site profile. Reads every question: its key, text, type, options and
 * whether it is required. Plain JavaScript, so nothing here depends on Node's types.
 */
const READ_FORM = String.raw`(profile) => {
  const questions = profile.question ? [].concat(profile.question) : [];
  // "Question *", "Question*Required" (a screen-reader word after the star), "Required. Question".
  const marked = text => /[✱*]\s*(?:\(?required\)?\.?)?\s*$/i.test((text || "").trim()) || /^\s*(?:required\.?\s|[✱*])/i.test(text || "");
  // An element's text as read, without an icon's fallback text ("SVGs not supported").
  const textOf = el => {
    if (!el) return "";
    if (!el.querySelector("svg, script, style, template")) return el.textContent || "";
    const copy = el.cloneNode(true);
    for (const skip of copy.querySelectorAll("svg, script, style, template")) skip.remove();
    return copy.textContent || "";
  };
  // The text of the elements an aria-labelledby names.
  const labelledBy = el => {
    const ids = (el && el.getAttribute("aria-labelledby") || "").split(/\s+/).filter(Boolean);
    return ids.map(id => textOf(document.getElementById(id))).join(" ").trim();
  };
  const clean = text => (text || "").replace(/\s+/g, " ").replace(/\s*[✱*]\s*(?:\(?required\)?\.?)?\s*$/i, "").replace(/^\s*required\.?\s*/i, "").replace(/^\s*[✱*]\s*/, "").trim();
  // The nearest of the site's question containers, with its text and required marker.
  const question = el => {
    for (const q of questions) {
      const container = el.closest(q.container);
      if (!container) continue;
      const label = container.querySelector(q.label);
      if (!label) continue;
      // innerText: what a person sees, so a hidden "*" on an optional question does not count.
      const seen = label.innerText || label.textContent || "";
      const flagged = q.requiredMarker ? container.querySelector(q.requiredMarker) !== null : false;
      return { text: seen, required: flagged || marked(seen) };
    }
    return null;
  };
  // Words a widget uses for itself, not the question it asks.
  const generic = text => /^\s*(?:search|select\.*|select an option…?|choose\.*|textbox|type here|please select)\s*$/i.test(text || "");
  const labelOf = el => {
    const aria = el.getAttribute("aria-label"); if (aria && !generic(aria)) return aria;
    const named = labelledBy(el); if (named) return named;
    if (el.id) { const explicit = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (explicit && textOf(explicit).trim()) return textOf(explicit); }
    // The site's own question text, when it names one: a wrapping label can also hold status
    // text ("Analyzing resume.") or a whole question with its controls.
    const asked = question(el); if (asked && asked.text.trim()) return asked.text;
    const wrapped = el.closest("label"); if (wrapped && textOf(wrapped).trim()) return textOf(wrapped);
    const placeholder = el.getAttribute("placeholder");
    const key = keyOf(el);
    return precedingHeading(el) || (placeholder && !generic(placeholder) ? placeholder : "") || humanize((key && key.key) || el.getAttribute("name") || el.id || "");
  };
  // Last resort, a field's name as words: "eeoc.veteran_status" is asked as "Veteran status".
  function humanize(name) {
    // A site's ids are not words: "<uuid>__systemfield_eeoc_gender" is asked as "Gender".
    const plain = name.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "").replace(/\b_*systemfield_(eeoc_)?/i, "").replace(/^[_-]+|[_-]+$/g, "") || name;
    const words = plain.split(/[.[\]]/).filter(Boolean).pop() || plain;
    const spaced = words.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim().toLowerCase();
    return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : name;
  }
  // A heading or label just before the field (or just before its wrapper): "<h3>Cover Letter</h3><textarea>".
  function precedingHeading(el) {
    for (let node = el, depth = 0; node && depth < 3; node = node.parentElement, depth++) {
      for (let before = node.previousElementSibling, steps = 0; before && steps < 3; before = before.previousElementSibling, steps++) {
        if (before.matches("input, select, textarea") || before.querySelector("input, select, textarea")) break;
        const heading = before.matches("h1, h2, h3, h4, h5, h6, label, legend, [class*='label'], [class*='title'], [class*='header']");
        if (heading && before.innerText.trim() && before.innerText.trim().length <= 150) return before.innerText;
      }
    }
    return "";
  }
  // What a person reads next to one radio or checkbox: its own label.
  const optionLabel = el => {
    const explicit = el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
    const text = (explicit && textOf(explicit)) || (el.closest("label") && textOf(el.closest("label"))) || "";
    return clean(text);
  };
  // A field no person can see is a trap for bots (a honeypot): it is never read, so never filled.
  // Only text-like fields: sites often hide a styled radio or checkbox's native input on purpose.
  const concealed = el => {
    for (let e = el; e && e !== document.body; e = e.parentElement) {
      if (e.getAttribute("aria-hidden") === "true") return true;
      const style = getComputedStyle(e);
      if (Number(style.opacity) === 0) return true;
      if (e !== el && style.overflow === "hidden" && (e.offsetHeight < 2 || e.offsetWidth < 2)) return true;
    }
    const box = el.getBoundingClientRect();
    return box.right + scrollX <= 0 || box.bottom + scrollY <= 0 || box.width < 2 || box.height < 2;
  };
  // A site whose names are generated afresh on each load names its own stable attributes to key by
  // (Rippling's data-testid): on the control or a wrapper holding only it, and unique on the page.
  const controlsIn = node => [...node.querySelectorAll("input, select, textarea")].filter(c => (c.getAttribute("type") || "").toLowerCase() !== "hidden");
  // An attribute selector for a value read from the page, escaped so a quote or other character in a
  // field's name or id still makes a valid selector.
  const byAttr = (attr, value) => "[" + attr + "=\"" + CSS.escape(value) + "\"]";
  // The group a box or radio belongs to, where the site names it by its title: the title, and the
  // stable id its "for" gives (the inputs' own names may change on each load). Ashby ends a
  // "choose all that apply" id with [] (question_7511624007[]); the selector escapes it.
  const titledGroup = el => {
    const group = el.matches("input[type='checkbox']") ? profile.checkboxGroup : el.matches("input[type='radio']") ? profile.radioGroup : null;
    const box = group && el.closest(group.container), title = box && box.querySelector(group.title);
    const id = title && title.getAttribute("for");
    return id && /^[\w.:-]+(?:\[\])?$/.test(id) ? { id, title, selector: group.container + ":has(" + group.title + byAttr("for", id) + ") input[type='" + el.type + "']" } : null;
  };
  function keyOf(el) {
    // A box in a "choose all that apply" group, or a radio in a titled group, is keyed by the group.
    const titled = titledGroup(el);
    if (titled) return { key: titled.id, selector: titled.selector };
    for (const attr of profile.keys || []) {
      for (let node = el, depth = 0; node && node !== document.body && depth < 8; node = node.parentElement, depth++) {
        const value = node.getAttribute(attr);
        if (!value || /undefined|null/.test(value) || !/^[\w.:-]+$/.test(value)) continue;
        if (document.querySelectorAll("[" + attr + "='" + value + "']").length !== 1) continue;
        if (node !== el && controlsIn(node).length !== 1) continue;
        const scoped = "[" + attr + "='" + value + "']";
        return { key: value.replace(/^input-/, ""), selector: node === el ? scoped : scoped + " input:not([type='hidden']), " + scoped + " select, " + scoped + " textarea" };
      }
    }
    if (el.getAttribute("name")) return { key: el.getAttribute("name"), selector: byAttr("name", el.getAttribute("name")) };
    // A site's own stable hook before an id, which React forms often generate afresh each load.
    const ui = el.getAttribute("data-ui");
    if (ui && /^[\w.-]+$/.test(ui) && document.querySelectorAll("[data-ui='" + ui + "']").length === 1) return { key: ui, selector: "[data-ui='" + ui + "']" };
    if (el.id) return { key: el.id, selector: byAttr("id", el.id) };
    const path = el.closest("[data-field-path]");
    if (path) { const p = byAttr("data-field-path", path.getAttribute("data-field-path")); return { key: path.getAttribute("data-field-path"), selector: p + " input, " + p + " select, " + p + " textarea" }; }
    return null;
  }
  const shown = el => { const style = getComputedStyle(el); return style.display !== "none" && style.visibility !== "hidden"; };
  const choiceInputs = new Set();
  const fields = [];
  // Questions answered with the site's own buttons; the input behind them is hidden.
  if (profile.choiceButtons) for (const group of document.querySelectorAll(profile.choiceButtons.group)) {
    const input = group.querySelector("input");
    const key = input && keyOf(input);
    if (!key) continue;
    choiceInputs.add(input);
    const asked = question(group);
    fields.push({ name: key.key, selector: key.selector, control: "buttons", type: "radio", label: clean(asked ? asked.text : key.key),
      required: !!(asked && asked.required), options: [...group.querySelectorAll(profile.choiceButtons.option)].map(b => b.textContent.trim()).filter(Boolean) });
  }
  const controls = [...document.querySelectorAll("input, select, textarea")].filter(el => !choiceInputs.has(el));
  const read = controls.map(el => {
    const tagName = el.tagName.toLowerCase(), declared = (el.getAttribute("type") || "text").toLowerCase();
    const type = tagName === "select" ? "select" : tagName === "textarea" ? "textarea" : declared;
    // A file input is often hidden behind the site's drop zone, and is still the field.
    if (type !== "file" && !shown(el)) return null;
    // A search box (the phone widget's country search, say) is not a question, nor is a button.
    if (["search", "submit", "button", "reset", "image"].includes(type)) return null;
    // Only the application form, when the site names it: not a cookie banner's switches.
    if (profile.form && !el.closest(profile.form)) return null;
    // A cookie dialog's switches are never questions, whichever site draws it.
    if (el.closest(${JSON.stringify(CONSENT_MANAGER)})) return null;
    if (!["radio", "checkbox", "file", "select", "hidden"].includes(type) && concealed(el)) return null;
    const key = keyOf(el);
    if (!key) return null;
    const combobox = profile.combobox && el.matches(profile.combobox.input);
    // A pick-only dropdown (role=combobox, read-only, with its own listbox): options are read by opening it.
    const listbox = !combobox && el.getAttribute("role") === "combobox" && el.readOnly && (el.getAttribute("aria-controls") || el.getAttribute("aria-owns"));
    const choices = tagName === "select" ? [...el.querySelectorAll("option")].filter(o => o.getAttribute("value")) : [];
    // A dropdown is offered by the text a person reads ("A1 (Beginner)", not "opt_a1_beginner").
    const texts = choices.map(o => clean(o.textContent));
    const selectByText = choices.length > 0 && texts.every(Boolean) && new Set(texts).size === texts.length;
    const options = selectByText ? texts : choices.map(o => o.getAttribute("value"));
    const accept = type === "file" ? (el.getAttribute("accept") || "").split(",").map(v => v.trim()).filter(Boolean) : [];
    let label = labelOf(el); const asked = question(el);
    // Fields in a labelled group ("Name *" over "First" and "Last") are asked with the group's text.
    const fieldset = !["radio", "checkbox"].includes(type) && el.closest("[role='group'][aria-labelledby]");
    const groupText = fieldset ? labelledBy(fieldset) : "";
    if (groupText && clean(groupText) && !clean(label).toLowerCase().includes(clean(groupText).toLowerCase())) label = clean(groupText) + ": " + clean(label) + (marked(groupText) ? " *" : "");
    const set = el.closest("fieldset"), legend = set && set.querySelector("legend");
    const group = el.closest("[role='radiogroup'], [role='group']");
    return { name: key.key, selector: key.selector, control: combobox ? "combobox" : listbox ? "listbox" : "input", label: clean(label), type: listbox ? "select" : type, listbox: listbox || undefined,
      // A dropdown widget the page has already set (Rippling's phone country, "+1 US") is not a
      // question to answer; a text box holding only a dialling code still is.
      required: !(el.getAttribute("role") === "combobox" && el.value) && (el.required || el.getAttribute("aria-required") === "true" || marked(label) || !!(asked && asked.required)),
      options: options.length ? options : undefined, accept: accept.length ? accept : undefined,
      // A group's question: its fieldset legend, else the site's question text.
      groupLabel: clean(legend && textOf(legend)) || clean(titledGroup(el) && textOf(titledGroup(el).title)) || clean(labelledBy(group)) || clean(asked && asked.text), value: el.getAttribute("value") || "on",
      optionLabel: type === "radio" || type === "checkbox" ? optionLabel(el) : "", byLabel: selectByText || undefined };
  }).filter(Boolean);
  // Radio buttons, and checkboxes sharing a name, are one question with options.
  const seen = new Map();
  for (const field of read) {
    const several = (field.type === "radio" || field.type === "checkbox") && read.filter(o => o.name === field.name && o.type === field.type).length > 1;
    if (!(field.type === "radio" || several)) { fields.push(field); continue; }
    const existing = seen.get(field.name);
    if (existing) { existing.options.push(field.value); existing.labels.push(field.optionLabel); existing.required = existing.required || field.required; continue; }
    const group = { ...field, type: field.type === "radio" ? "radio" : "checkboxes", label: field.groupLabel || humanize(field.name), options: [field.value], labels: [field.optionLabel] };
    seen.set(field.name, group); fields.push(group);
  }
  // Options are offered as a person reads them, when every one has a label; a label listed twice
  // is offered once, and choosing it chooses each option it names. Options whose values do not
  // tell them apart (radios with no value each read "on") are offered by the labels they have:
  // one with no label is nothing a person could choose by name.
  for (const group of seen.values()) {
    const alike = new Set(group.options).size < group.options.length;
    if (group.labels.every(Boolean) || (alike && group.labels.some(Boolean))) { group.options = [...new Set(group.labels.filter(Boolean))]; group.byLabel = true; }
  }
  return fields.map(({ groupLabel, value, optionLabel, labels, ...field }) => field);
}`;

/** Runs in the page: sets one field the way a person's input would, so frameworks see it. */
const FILL = String.raw`({ selector, control, value, option, byLabel }) => {
  const optionLabel = el => {
    const explicit = el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
    return ((explicit && explicit.textContent) || (el.closest("label") && el.closest("label").textContent) || "").replace(/\s+/g, " ").replace(/\s*[✱*]\s*$/, "").trim();
  };
  const answerOf = el => byLabel ? optionLabel(el) : (el.getAttribute("value") || "on");
  // A hidden input sharing the name (Rails sends "0" for an unticked box) is not the field.
  const all = [...document.querySelectorAll(selector)].filter(el => el.type !== "hidden");
  const el = all[0];
  if (!el) return false;
  if (control === "buttons") {
    const group = el.parentElement;
    const choice = [...group.querySelectorAll(option)].find(b => b.textContent.trim().toLowerCase() === value.toLowerCase());
    if (!choice) return false;
    if (choice.getAttribute("aria-pressed") !== "true") choice.click();
    return true;
  }
  const tagName = el.tagName.toLowerCase(), type = (el.getAttribute("type") || "").toLowerCase();
  // A click is what a person does, and what frameworks (React) listen for.
  if (tagName === "input" && type === "radio") {
    const choice = all.find(o => answerOf(o) === value);
    if (!choice) return false;
    if (!choice.checked) choice.click();
    return choice.checked;
  }
  if (tagName === "input" && type === "checkbox") {
    // A group's answer is a JSON list of values; a single box's is "true" or "false", or a list
    // when the site calls the box a choice with one option (Greenhouse's "Acknowledge/Confirm"):
    // the box is ticked when that one option is chosen.
    const wanted = value.trim().startsWith("[") ? JSON.parse(value) : null;
    for (const box of all) {
      const on = wanted ? (all.length > 1 ? wanted.includes(answerOf(box)) : wanted.length > 0) : value === "true";
      if (box.checked !== on) box.click();
    }
    return true;
  }
  if (tagName === "select" && byLabel) {
    const option = [...el.options].find(o => o.textContent.replace(/\s+/g, " ").replace(/\s*[✱*]\s*$/, "").trim() === value);
    if (!option) return false;
    value = option.value;
  }
  // The native setter, then input/change: React ignores a plain .value assignment.
  const proto = tagName === "textarea" ? HTMLTextAreaElement.prototype : tagName === "select" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value").set.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`;

/** Presses a cookie banner's decline/reject control, if there is one; returns whether it did. */
const DECLINE_COOKIES = String.raw`(async () => {
  const banner = ${JSON.stringify(CONSENT_MANAGER + ", [id*='consent' i], [class*='consent' i], [data-ui*='consent' i]")};
  const text = el => (el.textContent || "").replace(/\s+/g, " ").trim();
  const find = pattern => [...document.querySelectorAll("button, [role='button'], a")].find(el => el.closest(banner) && el.getClientRects().length
    && pattern.test(text(el)) && !/(?:accept|allow) all/i.test(text(el)));
  const decline = /^(?:decline|reject|refuse|deny)(?: all| optional| non-essential)?(?: cookies)?$|^(?:use |allow |accept )?(?:only )?(?:strictly )?(?:necessary|essential)(?: cookies)?(?: only)?$/i;
  let button = find(decline);
  if (button) { button.click(); return true; }
  // No decline on the first screen (Cookiebot): open its preferences, leave only what is
  // required ticked, and save that selection.
  const manage = find(/^(?:manage|customi[sz]e|cookie settings|settings|preferences|more options|show details)/i);
  if (!manage) return false;
  manage.click();
  await new Promise(resolve => setTimeout(resolve, 600));
  button = find(decline);
  if (button) { button.click(); return true; }
  for (const box of document.querySelectorAll("input[type='checkbox']")) {
    if (box.closest(banner) && box.getClientRects().length && box.checked && !box.disabled) box.click();
  }
  const save = find(/^(?:allow|save|confirm|accept)(?: my)? (?:selection|choices|preferences|settings)$/i);
  if (!save) return false;
  save.click();
  return true;
})()`;

/**
 * Runs in the page on one control: brings it to the middle of the view and, if another layer
 * (a site's notice or dialog) sits over it, presses that layer's close control. Returns whether
 * the control is now the thing a click there would reach.
 */
const UNCOVER = String.raw`async (el) => {
  const reached = () => {
    el.scrollIntoView({ block: "center", inline: "center" });
    const box = el.getBoundingClientRect();
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return top ? (top === el || el.contains(top) || top.contains(el) ? true : top) : true;
  };
  const closer = /^(?:×|✕|✖|x|close|dismiss|got it|ok|okay|understood|i understand)$/i;
  for (let tries = 0; tries < 3; tries++) {
    const top = reached();
    if (top === true) return true;
    let close = null;
    for (let layer = top; layer && layer !== document.body && !close; layer = layer.parentElement) {
      close = [...layer.querySelectorAll("button, [role='button'], a")].find(b => b.getClientRects().length && !b.contains(el)
        && (closer.test((b.textContent || "").replace(/\s+/g, " ").trim()) || /^(?:close|dismiss)/i.test(b.getAttribute("aria-label") || "")));
    }
    if (!close) return false;
    close.click();
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  return reached() === true;
}`;

/** Runs in the page: what each known field shows now. A group reports once. */
const OBSERVE = String.raw`({ targets, option, combobox }) => {
  const filled = [], uploads = [];
  const optionLabel = el => {
    const explicit = el.id && document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
    return ((explicit && explicit.textContent) || (el.closest("label") && el.closest("label").textContent) || "").replace(/\s+/g, " ").replace(/\s*[✱*]\s*$/, "").trim();
  };
  for (const [field, target] of targets) {
    const all = [...document.querySelectorAll(target.selector)].filter(el => el.type !== "hidden");
    if (!all.length) continue;
    if (target.control === "buttons") {
      const pressed = [...all[0].parentElement.querySelectorAll(option)].find(b => b.getAttribute("aria-pressed") === "true");
      if (pressed) filled.push({ field, value: pressed.textContent.trim() });
      continue;
    }
    if (target.control === "listbox") { if (all[0].value) filled.push({ field, value: all[0].value }); continue; }
    if (target.control === "combobox") {
      // The widget shows what was chosen; its input is empty once an option is picked.
      const widget = all[0].closest(combobox.container);
      const texts = selector => widget && selector ? [...widget.querySelectorAll(selector)].map(el => el.textContent.trim()).filter(Boolean) : [];
      const several = texts(combobox.values), one = texts(combobox.value);
      if (several.length) filled.push({ field, value: JSON.stringify(several) });
      else if (one.length) filled.push({ field, value: one[0] });
      continue;
    }
    if (target.type === "file") {
      const input = all.find(el => el.type === "file"), file = input && input.files && input.files[0];
      if (file) uploads.push({ field, fileName: file.name, sizeBytes: file.size });
      continue;
    }
    const answerOf = el => target.byLabel ? optionLabel(el) : (el.getAttribute("value") || "on");
    if (target.type === "radio") { const on = all.find(el => el.checked); if (on) filled.push({ field, value: answerOf(on) }); continue; }
    if (target.type === "checkboxes") { filled.push({ field, value: JSON.stringify(all.filter(el => el.checked).map(answerOf)) }); continue; }
    if (target.type === "checkbox") { filled.push({ field, value: all[0].checked ? "true" : "false" }); continue; }
    if (target.byLabel && all[0].tagName === "SELECT") { const chosen = all[0].selectedOptions[0]; if (chosen && chosen.value) filled.push({ field, value: chosen.textContent.replace(/\s+/g, " ").trim() }); continue; }
    if (all[0].value !== "") filled.push({ field, value: all[0].value });
  }
  return { filled, uploads };
}`;

/** Real browser session over the supervised browser. It fills and previews; only `submitForm` presses submit. */
const US_STATES: Record<string, string> = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut",
  DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas",
  KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri",
  MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina",
  ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota",
  TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming" };
/** The ways an answer can be written in a site's suggestions, lowercased: as given, then with a US state written out. */
export function suggestionWordings(value: string): string[] {
  const plain = value.replace(/\s+/g, " ").trim();
  const state = /^(.+?),\s*([A-Za-z]{2})$/.exec(plain);
  const full = state ? US_STATES[state[2]!.toUpperCase()] : undefined;
  return [plain, ...(full ? [`${state![1]}, ${full}`] : [])].map(text => text.toLowerCase());
}

/** A required field's own error message, the same on most forms, for a site that names no error element. */
const REQUIRED_ERROR = String(/^(?:this (?:field|question) is required|(?:this )?field is required|required field|please (?:fill (?:in|out)|complete) this field)\.?$/i);
const REQUIRED_ERROR_ELEMENTS = "div, span, p, small, li, label";
/**
 * The visible field errors on the page, each with its question (the field's label, a few levels
 * up): the site's own error elements, or (generic) leaf elements whose whole text is a required
 * field's message. Called with the selector and whether it is generic.
 */
const FORM_ERRORS_SCRIPT = `((selector, generic) => [...document.querySelectorAll(selector)]
  .filter(el => el.offsetParent !== null && el.innerText.trim() && (!generic || (!el.children.length && ${REQUIRED_ERROR}.test(el.textContent.trim()))))
  .map(el => {
    let at = el, label = null;
    for (let up = 0; up < 4 && at && !label; up++) { at = at.parentElement; label = at?.querySelector("label")?.innerText?.replace(/\\*\\s*$/, "").trim() || null; }
    return (label ? label + ": " : "") + el.innerText.trim();
  }))`;

export class PuppeteerFormSession implements FormSession {
  private page: import("puppeteer-core").Page | null = null;
  private site: SiteProfile = {};
  private targets = new Map<string, Target>();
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
    // A cookie dialog can cover the form (Workable's sits over a backdrop that takes every click):
    // its decline control is pressed, never accept. Without one, the page is left as it is.
    if (await page.evaluate(DECLINE_COOKIES).catch(() => false)) await new Promise(resolve => setTimeout(resolve, 400));
    // A site notice over the form (Channable's scam warning) is closed now, before anything is filled.
    if (this.site.submit) {
      const submit = await page.$(this.site.submit).catch(() => null);
      if (submit) { await this.#uncover(page, submit); await submit.dispose().catch(() => undefined); }
    }
    this.targets = new Map();
    const fields = await this.#readFields(page);
    const flags = await page.evaluate(`({ captcha: document.querySelector(${JSON.stringify(CAPTCHA_SELECTOR)}) !== null, forbidden: document.querySelector(${JSON.stringify(FORBIDDEN_SELECTOR)}) !== null })`) as { captcha: boolean; forbidden: boolean };
    const challenge = await page.evaluate(CHALLENGE_SCRIPT) as { vendor: string | null; visible: boolean };
    return { formUrl: url, finalUrl: page.url(), pageUrl: page.url(), fields, captcha: flags.captcha || challenge.visible,
      automationForbidden: flags.forbidden, challenge: challenge.vendor };
  }

  /**
   * Reads the form's questions and remembers how to reach each one. Only questions not already
   * known are returned (all of them on the first read).
   */
  async #readFields(page: import("puppeteer-core").Page): Promise<FormField[]> {
    const read = await page.evaluate(`(${READ_FORM})(${JSON.stringify(this.site)})`) as (FormField & { selector: string; control: Target["control"]; byLabel?: boolean; listbox?: string })[];
    const fields: FormField[] = [];
    for (const { selector, control, byLabel, listbox, ...field } of read) {
      if (this.targets.has(field.name)) continue; // one question per key
      this.targets.set(field.name, { selector, type: field.type, control, byLabel });
      // A pick-only dropdown lists its options only while open: opened to read them, then closed.
      if (control === "listbox" && listbox) field.options = await this.#listOptions(page, selector, listbox).catch(() => undefined);
      if (control === "listbox" && !field.options?.length) { field.type = "text"; delete field.options; }
      fields.push(field);
    }
    return fields;
  }

  /** Questions the page shows now that it did not when opened (one an earlier answer revealed). */
  async newFields(): Promise<FormField[]> {
    const page = this.requirePage();
    await page.waitForNetworkIdle({ idleTime: 300, timeout: 3000 }).catch(() => undefined);
    return this.#readFields(page);
  }

  /** The field as `open` found it; a name it did not report is looked up by name. */
  #target(field: string): Target {
    // A field read from the page carries its own escaped selector; only a name it never listed is
    // turned into one here, and that name must be safe to put in a selector.
    const known = this.targets.get(field);
    if (known) return known;
    return { selector: nameSelector(field), type: "text", control: "input" };
  }

  async fill(field: string, value: string): Promise<void> {
    const page = this.requirePage();
    const target = this.#target(field);
    const suggestions = this.site.autocomplete?.[field] ?? await this.#suggestedInput(page, target.selector);
    if (suggestions) return this.#pickSuggestion(page, field, target.selector, value, suggestions.option);
    if (target.control === "listbox") return this.#pickListOption(page, field, target.selector, value);
    if (target.control === "combobox" && this.site.combobox) {
      // A multiple choice is a JSON list: each option is picked in turn.
      const chosen = value.trim().startsWith("[") ? JSON.parse(value) as string[] : [value];
      for (const one of chosen) await this.#pickSuggestion(page, field, target.selector, one, this.site.combobox.option);
      return;
    }
    const ok = await page.evaluate(`(${FILL})(${JSON.stringify({ selector: target.selector, control: target.control, value, option: this.site.choiceButtons?.option ?? "button", byLabel: target.byLabel === true })})`);
    if (!ok) throw new SourceError("field_missing", `The form has no ${JSON.stringify(value)} for ${field}`, true);
  }

  /** The site's suggestion list for a field whose input is the site's place box, whatever its question is named. */
  async #suggestedInput(page: import("puppeteer-core").Page, selector: string): Promise<{ option: string } | undefined> {
    const by = this.site.suggestedInput;
    if (!by) return undefined;
    const matches = await page.$eval(selector, (el, input) => el.matches(input), by.input).catch(() => false);
    return matches ? { option: by.option } : undefined;
  }

  /** Opens a dropdown as a keyboard user does (focus, then Arrow Down); a click if that does not. */
  async #openList(input: import("puppeteer-core").ElementHandle): Promise<void> {
    await input.focus();
    await input.press("ArrowDown");
    if (await input.evaluate(el => el.getAttribute("aria-expanded") === "true")) return;
    await input.click().catch(() => undefined);
  }

  /** Opens a pick-only dropdown, reads its options' text and closes it again; nothing is chosen. */
  async #listOptions(page: import("puppeteer-core").Page, selector: string, listbox: string): Promise<string[]> {
    const input = await page.$(selector);
    if (!input) return [];
    try {
      await this.#openList(input);
      const options = `[id='${listbox.replace(/'/g, "")}'] [role='option']`;
      await page.waitForFunction(`document.querySelectorAll(${JSON.stringify(options)}).length > 0`, { timeout: 3000 }).catch(() => undefined);
      const texts = await page.evaluate(String.raw`[...document.querySelectorAll(${JSON.stringify(options)})].map(el => el.textContent.replace(/\s+/g, " ").trim()).filter(Boolean)`) as string[];
      await page.keyboard.press("Escape");
      return [...new Set(texts)];
    } finally { await input.dispose().catch(() => undefined); }
  }

  /** Opens a pick-only dropdown and clicks the option whose text is the answer. */
  async #pickListOption(page: import("puppeteer-core").Page, field: string, selector: string, value: string): Promise<void> {
    const input = await page.$(selector);
    if (!input) throw new SourceError("field_missing", `The form no longer has a field named ${field}`, true);
    try {
      const listbox = await input.evaluate(el => el.getAttribute("aria-controls") || el.getAttribute("aria-owns") || "");
      await this.#openList(input);
      const options = `[id='${listbox.replace(/'/g, "")}'] [role='option']`;
      await page.waitForFunction(`document.querySelectorAll(${JSON.stringify(options)}).length > 0`, { timeout: 5000 }).catch(() => undefined);
      const result = await page.evaluate(String.raw`((options, wanted) => {
        const items = [...document.querySelectorAll(options)];
        const texts = items.map(el => el.textContent.replace(/\s+/g, " ").trim());
        const index = texts.findIndex(text => text.toLowerCase() === wanted);
        if (index >= 0) items[index].click();
        return { texts, clicked: index >= 0 };
      })(${JSON.stringify(options)}, ${JSON.stringify(value.replace(/\s+/g, " ").trim().toLowerCase())})`) as { texts: string[]; clicked: boolean };
      if (!result.clicked) {
        await page.keyboard.press("Escape");
        throw new SourceError("field_missing", `${JSON.stringify(value)} is not one of the options for ${field}: ${result.texts.slice(0, 6).join("; ")}`, false);
      }
    } finally { await input.dispose().catch(() => undefined); }
  }

  /**
   * Types the answer like a person and picks the site's own suggestion that matches it: the one
   * whose text is the answer, else the only one that starts with it (a US state written as its
   * two letters also counts written out: "Iowa City, IA" picks "Iowa City, Iowa, United States"). Anything else is left for
   * the answer to be made exact; a suggestion is never guessed.
   */
  async #pickSuggestion(page: import("puppeteer-core").Page, field: string, selector: string, value: string, option: string): Promise<void> {
    const input = await page.$(selector);
    if (!input) throw new SourceError("field_missing", `The form no longer has a field named ${field}`, true);
    try {
      // The suggestions come from the site's search as you type; a slow or dropped search shows
      // none, and a list can close again before its answer is picked. Either way the answer is
      // typed again (which searches again) before deciding the site has nothing.
      const wanted = suggestionWordings(value);
      let texts: string[] = [];
      let everShown = false;
      for (let typing = 0; typing < 3; typing++) {
        if (typing) { await page.keyboard.press("Escape").catch(() => undefined); await new Promise(resolve => setTimeout(resolve, 1500 * typing)); }
        await input.click({ count: 3 });
        await page.keyboard.press("Backspace");
        await input.type(value, { delay: 40 });
        // A suggestion with words in it: an empty placeholder (the list opening while it searches) is not one.
        const shown = await page.waitForFunction(`[...document.querySelectorAll(${JSON.stringify(option)})].some(el => el.getClientRects().length && el.textContent.trim())`, { timeout: 15_000 })
          .then(() => true, () => false);
        if (!shown) continue;
        everShown = true;
        // Suggestion lists redraw as they filter: the match is found and clicked in one step in
        // the page, by its text at that moment, and tried again if the list was still changing.
        for (let attempt = 0; attempt < 5; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 250));
          const result = await page.evaluate(String.raw`((option, wanted) => {
            const items = [...document.querySelectorAll(option)].filter(el => el.getClientRects().length);
            const texts = items.map(el => el.textContent.replace(/\s+/g, " ").trim());
            let index = -1;
            // Each way of writing the answer in turn ("Iowa City, IA", then "Iowa City, Iowa").
            for (const want of wanted) {
              index = texts.findIndex(text => text.toLowerCase() === want);
              if (index < 0) { const starts = texts.flatMap((text, i) => text.toLowerCase().startsWith(want) ? [i] : []); if (starts.length === 1) index = starts[0]; }
              if (index >= 0) break;
            }
            if (index >= 0) items[index].click();
            return { texts, clicked: index >= 0 };
          })(${JSON.stringify(option)}, ${JSON.stringify(wanted)})`) as { texts: string[]; clicked: boolean };
          texts = result.texts.filter(Boolean);
          if (result.clicked) return;
        }
        // Suggestions that are there and none of them the answer: typing again would show the same.
        if (texts.length) break;
      }
      if (!everShown) throw new SourceError("autocomplete_no_match", `The site suggested nothing for ${field} = ${JSON.stringify(value)} (typed 3 times)`, false);
      if (!texts.length) throw new SourceError("autocomplete_no_match", `The site's suggestions for ${field} closed each time before ${JSON.stringify(value)} could be picked (typed 3 times)`, false);
      throw new SourceError("autocomplete_no_match", `${JSON.stringify(value)} is not one of the site's suggestions for ${field}: ${texts.slice(0, 6).join("; ")}`, false);
    } finally { await input.dispose().catch(() => undefined); }
  }

  async uploadFile(field: string, filePath: string): Promise<void> {
    const page = this.requirePage();
    const handles = await page.$$(this.#target(field).selector);
    let input: UploadHandle | null = null;
    for (const handle of handles) if (!input && await handle.evaluate(el => (el as unknown as { type: string }).type === "file")) input = handle as unknown as UploadHandle;
    if (!input) throw new SourceError("field_missing", `The form has no file input named ${field}`, true);
    await input.uploadFile(filePath);
    // Sites that read the résumé fill fields from it; let that finish before anything is filled.
    await page.waitForNetworkIdle({ idleTime: 600, timeout: 15_000 }).catch(() => undefined);
  }

  /** Whether a click on this control would reach it, after closing any notice over it. */
  async #uncover(page: import("puppeteer-core").Page, control: unknown): Promise<boolean> {
    const uncover = await page.evaluateHandle(`(${UNCOVER})`);
    try { return await page.evaluate((fn, el) => (fn as unknown as (el: unknown) => Promise<boolean>)(el), uncover, control as never) as boolean; }
    catch { return true; } // unable to tell: the press goes ahead as before
    finally { await uncover.dispose().catch(() => undefined); }
  }

  async observe(): Promise<ObservedForm> {
    const page = this.requirePage();
    const observed = await page.evaluate(`(${OBSERVE})(${JSON.stringify({ targets: [...this.targets], option: this.site.choiceButtons?.option ?? "button", combobox: this.site.combobox ?? null })})`) as
      { filled: { field: string; value: string }[]; uploads: { field: string; fileName: string; sizeBytes: number }[] };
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
    // A site notice over the control would take the click: it is closed first, or nothing is pressed.
    if (!await this.#uncover(page, control)) {
      await control.dispose().catch(() => undefined);
      throw new NothingSentError("submit_covered", "Something on the page covers the submit control and has no close button; nothing was sent", false);
    }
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
  async submitForm(options: { challenge?: ChallengeHandoff; code?: CodeHandoff } = {}): Promise<SubmitConfirmation> {
    const page = this.requirePage();
    const control = await this.#submitControl(page);
    if (!control) throw new NothingSentError("submit_control_missing", "The form has no submit control; nothing was sent", false);
    const timeout = Math.min(this.options.timeoutMs ?? 20_000, 15_000);
    // A native form navigates after the click, while a script-driven one updates in place.
    // Listen for navigation before clicking so a fast one is not missed.
    const navigated = page.waitForNavigation({ waitUntil: "load", timeout }).then(() => true, () => false);
    // Whether the page was ever left after a press: watched for the whole send, not just the first
    // seconds, so a press after a code typed in minutes later is seen too.
    let left = false;
    const pressedAt = page.url();
    const onNavigated = (frame: unknown) => { if (frame === page.mainFrame()) left = true; };
    page.on("framenavigated", onNavigated);
    // The field errors already showing before the press (left by checks as fields were filled):
    // only one the press brings up says the site refused the form.
    const formErrors = `${FORM_ERRORS_SCRIPT}(${JSON.stringify(this.site.formError ?? REQUIRED_ERROR_ELEMENTS)}, ${!this.site.formError})`;
    const before = new Set(this.site.confirmation ? await page.evaluate(formErrors).catch(() => []) as string[] : []);
    // What the site answered to what the page posted after the press: when no confirmation shows,
    // this is what tells an accepted send from a refused one (spam, a limit on applications).
    // The form's own site is the page's host, or a frame's (a company page with the form embedded).
    // A form that posts to another host (its action) is heard there too.
    const actions = await page.evaluate(`[...document.forms].map(form => form.action).filter(Boolean)`).catch(() => []) as string[];
    const heard = new SiteAnswers([pressedAt, ...page.frames().map(frame => frame.url()), ...actions]);
    page.on("response", heard.listener);
    const answered = async (found: SubmitConfirmation): Promise<SubmitConfirmation> => ({ ...found, answered: await heard.read() });
    try {
    try { await control.click(); } finally { await control.dispose().catch(() => undefined); }
    await Promise.race([navigated, page.waitForNetworkIdle({ idleTime: 600, timeout }).catch(() => undefined)]);
    const confirmed = this.site.confirmation;
    if (confirmed) {
      // The site's own confirmation: its thank-you URL or element. While neither shows, a
      // challenge puzzle the press brought up means the form was never posted.
      let deadline = Date.now() + timeout;
      const handoff = options.challenge && options.challenge.waitMs > 0 ? options.challenge : null;
      const codes = this.site.emailCode && options.code ? options.code : null;
      let asked = false, codeTries = 0, codeAsked = false;
      const finish = (solved: boolean) => { if (asked) { asked = false; handoff!.done(solved); } };
      const finishCode = (sent: boolean) => { if (codeAsked) { codeAsked = false; codes!.done(sent); } };
      try { for (;;) {
        const state = await page.evaluate(`(() => ({ confirmed: ${confirmed.url ? `new RegExp(${JSON.stringify(confirmed.url)}).test(location.href)` : "false"}
          || ${confirmed.selector ? `document.querySelector(${JSON.stringify(confirmed.selector)}) !== null` : "false"}
          || ${confirmed.text ? `new RegExp(${JSON.stringify(confirmed.text)}, "i").test(document.body?.innerText ?? "")` : "false"},
          text: (${confirmed.selector ? `document.querySelector(${JSON.stringify(confirmed.selector)})` : "null"} || document.querySelector("main") || document.body)?.innerText?.trim().slice(0, 2000) ?? null,
          challenge: ${CHALLENGE_SCRIPT}.visible,
          code: ${this.site.emailCode ? `[...document.querySelectorAll(${JSON.stringify(this.site.emailCode.inputs)})].filter(el => el.offsetParent !== null).length` : "0"},
          codeError: ${this.site.emailCode?.error ? `document.querySelector(${JSON.stringify(this.site.emailCode.error)})?.innerText?.trim() || null` : "null"},
          // Each visible field error with its question: the field's label, a few levels up. A site
          // that names no error element is read for the words every form uses ("This field is required").
          formErrors: ${formErrors} }))()`).catch(() => null) as
          { confirmed: boolean; text: string | null; challenge: boolean; code: number; codeError: string | null; formErrors: string[] } | null;
        if (state?.confirmed) { finish(true); finishCode(true); return await answered({ finalUrl: page.url(), confirmationText: state.text || null, externalId: null, result: null }); }
        // Only on the page that was pressed: after a navigation the form was posted, and a
        // challenge on the next page says nothing about whether it arrived.
        const unsent = !left && page.url() === pressedAt;
        // Once submit was pressed again with a code, a script-driven form may have been posted
        // without leaving the page: what shows then cannot prove nothing was sent, so the outcome
        // stays unknown (checked by hand) rather than retried.
        const unposted = unsent && codeTries === 0;
        // The site emailed you a code: it is asked for here, typed in, and submit pressed again.
        // The first time it shows, and again after a code the site said was wrong or expired.
        if (state && state.code > 0 && unsent && (codeTries === 0 || state.codeError)) {
          if (!codes) throw new NothingSentError("email_code_requested", "The site emailed a code to confirm the application and this send cannot ask for it; nothing was sent", false);
          if (codeTries >= 3) throw new NothingSentError("email_code_rejected", `The site refused the code three times (${state.codeError}); nothing was sent`, false);
          codeAsked = true;
          const code = await codes.ask(codeTries === 0 ? null : state.codeError);
          if (!code) throw new NothingSentError("email_code_missing", `No code was entered within ${Math.round(codes.waitMs / 60000)} minutes; nothing was sent`, false);
          await this.#typeCode(page, this.site.emailCode!.inputs, code);
          const again = await this.#submitControl(page);
          if (!again) throw new NothingSentError("submit_control_missing", "The submit control went away after the code was entered; nothing was sent", false);
          try { await again.click(); } finally { await again.dispose().catch(() => undefined); }
          codeTries++;
          await page.waitForNetworkIdle({ idleTime: 600, timeout }).catch(() => undefined);
          deadline = Date.now() + timeout;
          continue;
        }
        // The site's own validation stopped the form on this page: it was never posted.
        const refused = (state?.formErrors ?? []).filter(error => !before.has(error)).slice(0, 5);
        if (refused.length && unposted && !state!.code && !state!.challenge)
          throw new NothingSentError("form_invalid", `The site refused the form before sending it: ${refused.join("; ")}`, false);
        if (state?.challenge && unsent && !asked) {
          if (!handoff) {
            if (!unposted) return await answered({ finalUrl: page.url(), confirmationText: null, externalId: null, result: null });
            throw new NothingSentError("challenge_presented", "The site asked for a CAPTCHA puzzle before sending; nothing was sent", false);
          }
          // A person solves it in this window; the site posts the form once it is solved.
          asked = true;
          handoff.waiting();
          await page.bringToFront().catch(() => undefined);
          deadline = Date.now() + handoff.waitMs;
        }
        // You said it was not sent (the site flagged it as spam, say): the wait ends now. Still on
        // the pressed page, nothing was posted; past it, what happened is for you to confirm.
        const stopped = asked ? handoff!.stopped?.() : null;
        if (stopped) {
          finish(false);
          if (unposted) throw new NothingSentError(STOPPED_BY_YOU, `You said it was not sent: ${stopped}`, false);
          return await answered({ finalUrl: page.url(), confirmationText: null, externalId: null, result: null });
        }
        if (Date.now() > deadline) {
          if (asked && unposted) {
            finish(false);
            throw new NothingSentError("challenge_presented", `The CAPTCHA puzzle was not solved within ${Math.round(handoff!.waitMs / 60000)} minutes; nothing was sent`, false);
          }
          finish(false);
          return await answered({ finalUrl: page.url(), confirmationText: null, externalId: null, result: null });
        }
        await new Promise(resolve => setTimeout(resolve, 400));
      } } finally { finish(false); finishCode(false); }
    }
    return await answered(await this.#readConfirmation(page, navigated));
    } finally { page.off("framenavigated", onNavigated); page.off("response", heard.listener); }
  }

  /** Types a code into the site's code inputs: a character per input when there is one for each, else all in the first. */
  async #typeCode(page: Page, selector: string, code: string): Promise<void> {
    const inputs = (await page.$$(selector)).filter(Boolean);
    try {
      const each = inputs.length > 1 && inputs.length >= code.length;
      for (const [index, input] of (each ? inputs : inputs.slice(0, 1)).entries()) {
        // Whatever an earlier try left is cleared first.
        await input.click();
        await input.evaluate(element => { (element as unknown as { value: string }).value = ""; });
        await page.keyboard.press("End"); await page.keyboard.press("Backspace");
        const part = each ? code[index] ?? "" : code;
        if (part) await input.type(part);
      }
    } finally { await Promise.all(inputs.map((input: import("puppeteer-core").ElementHandle) => input.dispose().catch(() => undefined))); }
  }

  /** The control that submits the form: the site's own, else a marked one, else the main form's submit button. */
  async #submitControl(page: Page): Promise<ClickHandle | null> {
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
    if (!control) { await handle.dispose(); return null; }
    return control;
  }

  /** The confirmation a site without its own confirmation profile renders: marked elements only, nothing inferred. */
  async #readConfirmation(page: Page, navigated: Promise<boolean>): Promise<SubmitConfirmation> {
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

  /** The whole filled page as one WebP image, like a posting capture (cut off only past WebP's size limit). */
  async pageScreenshots(): Promise<Uint8Array[]> {
    return [(await webpScreenshot(this.requirePage())).image];
  }
  private requirePage(): import("puppeteer-core").Page {
    if (!this.page) throw new SourceError("session_closed", "The browser session is not open", false);
    return this.page;
  }
}

type SiteResponse = { url(): string; status(): number; text(): Promise<string>; request(): { method(): string } };
/**
 * The site's answers to what a page posts: each non-GET request to the form's own site, the page's
 * or a frame's (or a sibling host of it, api.example.com for jobs.example.com), as "POST host/path → 200: body",
 * the body cut short and any email address masked. The latest handful, in the order they came.
 */
export class SiteAnswers {
  readonly #sites: Set<string>;
  readonly #seen: Promise<string | null>[] = [];
  #dropped = 0;
  constructor(urls: string[]) {
    this.#sites = new Set(urls.flatMap(url => { try { const host = new URL(url).hostname; return !host ? [] : /^[\d.]+$|:/.test(host) ? [host] : [host.split(".").slice(-2).join(".")]; } catch { return []; } }));
  }
  readonly listener = (response: SiteResponse): void => {
    const method = response.request().method();
    if (["GET", "HEAD", "OPTIONS"].includes(method)) return;
    let url: URL;
    try { url = new URL(response.url()); } catch { return; }
    if (![...this.#sites].some(site => url.hostname === site || url.hostname.endsWith(`.${site}`))) return;
    // The latest few are kept: a submit's answer comes after any earlier chatter (autosaves, heartbeats).
    if (this.#seen.length >= 6) { this.#seen.shift(); this.#dropped++; }
    this.#seen.push(response.text().catch(() => "").then(body => {
      const said = body.replace(/\s+/g, " ").trim().replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]");
      return `${method} ${url.host}${url.pathname}${url.search.slice(0, 80)} → ${response.status()}${said ? `: ${said.slice(0, 300)}${said.length > 300 ? "…" : ""}` : ""}`;
    }, () => null));
  };
  /** What was heard so far, bodies read (a slow one is left out after a few seconds). */
  async read(): Promise<string[]> {
    const late = new Promise<null>(resolve => setTimeout(() => resolve(null), 3000).unref?.());
    const bodies = await Promise.all(this.#seen.map(seen => Promise.race([seen, late])));
    const said = bodies.filter((line): line is string => Boolean(line));
    return this.#dropped ? [`(${this.#dropped} earlier left out)`, ...said] : said;
  }
}
