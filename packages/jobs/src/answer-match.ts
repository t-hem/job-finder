import type { Answer, Question } from "./questions.js";

/**
 * Answers a new question from ones already answered, without a model: the same fact asked in
 * other words ("Phone", "Phone Number", "Mobile") or the same self-identification question on
 * another site ("Gender", "Voluntary Self-Identification: What is your Gender?").
 *
 * Two questions match when their wording names the same concept below. The answer is copied
 * when the new question takes free text; a choice question takes it only when one of its own
 * options is that answer (same words, or the answer's words starting the option, as "White" and
 * "White (Not Hispanic or Latino)"). Anything less certain is left for the model's suggestion,
 * which waits for you.
 */

const TEXT_TYPES = new Set(["text", "textarea", "email", "tel", "url", "number"]);

/** A question's wording with a site's field plumbing removed (UUIDs, Ashby's "systemfield", "eeoc"). */
export function plainWording(question: string): string {
  return question.toLowerCase()
    .replace(/\b[0-9a-f]{8}[\s_-][0-9a-f]{4}[\s_-][0-9a-f]{4}[\s_-][0-9a-f]{4}[\s_-][0-9a-f]{12}\b/g, " ")
    .replace(/\b(systemfield|eeoc|voluntary self[- ]identification)\b:?/g, " ")
    .replace(/[\s*:?.!]+$/u, "").replace(/\s+/g, " ").trim();
}

/**
 * Concepts, most specific first: [name, applies to the wording, which answer types it fits].
 * "text": copied between free-text questions only (a URL, a name). "choice": a yes/no kind of
 * fact, given only to choice questions (not to a follow-up "if so, please explain" text box).
 */
const CONCEPTS: [string, RegExp, "text" | "choice" | "any"][] = [
  ["transgender", /^(are you |do you identify as |i identify as )?transgender$|\b(identify as|are you|person of) transgender\b|\btransgender experience\b/, "choice"],
  ["sexual_orientation", /\bsexual orientation\b/, "any"],
  ["hispanic", /^(are you )?hispanic( \/ |\/| or )latin[oax]+$|\bare you hispanic\b/, "choice"],
  ["gender", /^(gender|sex|gender identity)$|\b(what is your|describe your|identify).{0,20}\bgender\b|\(gender identity\)|\bgender identity\b/, "any"],
  ["race", /^(race|ethnicity|race( \/ |\/| or | and )ethnicity)$|\bidentify your race\b|\bracial\b|\(race\/ethnicity\)|\bethnicities\b/, "any"],
  ["veteran", /^(protected )?veteran status$|\bwhat is your veteran status\b/, "any"],
  ["disability", /^disability( status)?$|\bwhat is your disability status\b/, "any"],
  ["pronouns", /^(your )?pronouns$/, "any"],
  ["linkedin", /\blinkedin\b/, "text"],
  ["github", /\bgithub\b/, "text"],
  ["portfolio", /^(personal )?(website|portfolio|portfolio url|website url|personal website)$|\bpersonal website or online portfolio\b/, "text"],
  ["email", /^(e-?mail|e-?mail address|your e-?mail)$/, "text"],
  ["phone", /^(phone|phone number|mobile|mobile phone|mobile number|cell|cell phone|telephone|telephone number)$/, "text"],
  ["first_name", /^(legal |preferred )?first name$/, "text"],
  ["last_name", /^(legal )?(last name|surname|family name)$/, "text"],
  ["full_name", /^(full name|name|your name|first and last name|full legal name|what is your full name)$/, "text"],
  ["country", /^country( of residence)?$/, "text"],
  ["location", /^(current )?location$/, "text"],
  ["notice", /^(what is your )?notice period$/, "text"],
  ["over_18", /\b(at least|over) 18( years)?( of age| years old)?\b/, "choice"],
  ["work_authorized", /\b(legally )?(authorized|eligible) to work\b/, "choice"],
  ["sponsorship", /\b(require|need)\b.{0,60}\bsponsorship\b/, "choice"],
];

export function concept(question: string, answerType: string): string | null {
  const wording = plainWording(question);
  for (const [name, pattern, types] of CONCEPTS) {
    if (!pattern.test(wording)) continue;
    // A URL or a name is only copied between free-text questions.
    if (types === "text" && !TEXT_TYPES.has(answerType)) return null;
    if (types === "choice" && TEXT_TYPES.has(answerType)) return null;
    return name;
  }
  return null;
}

const words = (text: string) => text.toLowerCase().replace(/[’']/g, "").match(/[a-z0-9+]+/g) ?? [];
/** Options a person would treat as the same answer. */
const SYNONYMS: Record<string, string[]> = { male: ["man"], man: ["male"], female: ["woman"], woman: ["female"] };

/** The one option that is this answer, or null when none is, or more than one could be. */
export function matchOption(answer: string, options: string[]): string | null {
  const want = words(answer);
  if (!want.length) return null;
  const same = options.filter(option => words(option).join(" ") === want.join(" "));
  if (same.length === 1) return same[0]!;
  const alternatives = want.length === 1 ? SYNONYMS[want[0]!] ?? [] : [];
  const synonym = options.filter(option => { const w = words(option); return w.length === 1 && alternatives.includes(w[0]!); });
  if (synonym.length === 1) return synonym[0]!;
  // The answer's words start the option ("No" and "No, I am not a protected veteran").
  const starts = options.filter(option => { const w = words(option); return w.length > want.length && want.every((word, i) => w[i] === word); });
  return starts.length === 1 ? starts[0]! : null;
}

/** The answer, in this question's own terms, from one answer given to the same concept elsewhere. */
function translate(target: Question, answer: Answer): Answer | null {
  const type = target.answerType;
  if (TEXT_TYPES.has(type)) return Array.isArray(answer) ? (answer.length === 1 ? answer[0]! : null) : answer;
  if (type === "checkbox") return answer === "true" || answer === "false" ? answer : null;
  const given = Array.isArray(answer) ? answer : [answer];
  if (type === "checkboxes") {
    const mapped = given.map(item => matchOption(item, target.options));
    return mapped.length && mapped.every(Boolean) ? [...new Set(mapped as string[])] : null;
  }
  if (type === "select" || type === "radio") return given.length === 1 ? matchOption(given[0]!, target.options) : null;
  return null;
}

/**
 * An answer for `target` from the answered questions of the same concept, when they agree, with
 * the questions it came from; else null. Only questions that hold everywhere are used.
 */
export function inferAnswer(target: Question, answered: Question[]): { answer: Answer; from: number[] } | null {
  if (target.scope !== "everywhere" || target.answer !== null) return null;
  const name = concept(target.question, target.answerType);
  if (!name) return null;
  const results = new Map<string, { answer: Answer; from: number[] }>();
  for (const other of answered) {
    if (other.id === target.id || other.answer === null || other.scope !== "everywhere") continue;
    if (concept(other.question, other.answerType) !== name && concept(other.question, "text") !== name && concept(other.question, "select") !== name) continue;
    const translated = translate(target, other.answer);
    if (translated === null) continue;
    const key = JSON.stringify(translated);
    const entry = results.get(key) ?? { answer: translated, from: [] };
    entry.from.push(other.id);
    results.set(key, entry);
  }
  // Answers that translate differently (two phone formats) are fine for free text: the one most
  // questions gave wins. A choice question needs them to agree.
  const ranked = [...results.values()].sort((a, b) => b.from.length - a.from.length);
  if (!ranked.length) return null;
  if (ranked.length > 1 && !TEXT_TYPES.has(target.answerType)) return null;
  return ranked[0]!;
}
