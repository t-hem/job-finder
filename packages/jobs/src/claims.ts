/**
 * Deterministic checks on one rewritten bullet against its approved prose. They catch what
 * can be caught mechanically (numbers, qualifiers, attribution, named terms, ownership and
 * status words); they cannot prove a rewrite means the same thing, so anything uncertain is
 * flagged for the operator rather than passed as verified.
 *
 * `refused` findings make the edit invalid: the agent must drop or fix it. `flagged` findings
 * let it through, but the résumé then needs the operator's review before it is used.
 */
export type ClaimCheck = { refused: string[]; flagged: string[] };

const lower = (value: string): string => value.toLowerCase();
const NUMBER = /\d+(?:[.,]\d+)*(?:\s*[–-]\s*\d+(?:[.,]\d+)*)?\s*(?:%|k\b|b\b|gb\b|mb\b|ms\b|s\b|seconds?\b|hours?\b|months?\b|years?\b|x\b)?/gi;
const QUALIFIERS = ["approximately", "approx.", "about", "around", "roughly", "nearly", "up to", "typical", "typically", "~", "estimated", "in the project’s workload", "in the project's workload", "on the same"];
const OWNERSHIP = ["led", "lead", "leading", "architected", "spearheaded", "headed", "directed", "managed", "oversaw", "owned", "drove", "founded", "pioneered", "sole", "solely"];
const STATUS_HELD = ["in development", "developing", "designing", "prototype", "in progress", "private", "under senior technical oversight", "contributed"];
const STATUS_RAISED = ["production", "production-ready", "deployed", "launched", "released", "shipped", "public", "enterprise-grade", "at scale", "validated"];
const TITLES = ["senior", "staff", "principal", "lead", "manager", "head of", "director", "architect", "chief"];
const COMMON = new Set(["a", "an", "the", "and", "or", "for", "to", "of", "in", "on", "with", "by", "from", "into", "across", "using", "via", "as", "at", "that", "this", "its", "their", "while", "without", "within"]);

const words = (value: string): Set<string> => new Set(lower(value).match(/[\p{L}\p{N}][\p{L}\p{N}.+#/-]*/gu) ?? []);
const hasPhrase = (value: string, phrase: string): boolean =>
  new RegExp(`(?<![\\p{L}\\p{N}])${phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(value);
const numbers = (value: string): string[] => (value.match(NUMBER) ?? []).map(entry => lower(entry).replace(/\s+/g, "").replace(/-/g, "–"));

/**
 * Named terms a rewrite introduces: capitalised words, acronyms, and words carrying digits or
 * dots (Kubernetes, AWS, Node.js, GPT-4), other than at the start of the sentence.
 */
function namedTerms(value: string): string[] {
  const tokens = value.match(/[\p{L}\p{N}][\p{L}\p{N}.+#/-]*/gu) ?? [];
  return tokens.filter((token, index) => index > 0 && !COMMON.has(lower(token)) &&
    (/^\p{Lu}/u.test(token) || /\d/.test(token) || /\.\p{L}/u.test(token))).map(token => token.replace(/[.,;:]+$/, ""));
}

export function checkRewrite(before: string, after: string, sourceName: string | null): ClaimCheck {
  const refused: string[] = [], flagged: string[] = [];
  if (sourceName) {
    const prefix = new RegExp(`^${sourceName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[—–-]\\s*`, "u");
    if (prefix.test(before) && !prefix.test(after)) refused.push(`changes its source label: it must still begin "${sourceName} —"`);
  }
  const was = numbers(before), now = numbers(after);
  const added = now.filter(entry => !was.includes(entry)), dropped = was.filter(entry => !now.includes(entry));
  if (added.length) refused.push(`adds or changes figures: ${added.join(", ")}`);
  if (dropped.length) refused.push(`drops or changes figures: ${dropped.join(", ")}`);
  for (const qualifier of QUALIFIERS) if (hasPhrase(before, qualifier) && !hasPhrase(after, qualifier)) refused.push(`drops the qualifier "${qualifier}"`);

  const beforeWords = words(before);
  // The sentence starts after the source label, so its first word is not a name.
  const body = sourceName ? after.replace(new RegExp(`^${sourceName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[—–-]\\s*`, "u"), "") : after;
  const introduced = [...new Set(namedTerms(body).filter(term => !beforeWords.has(lower(term)) && !hasPhrase(before, term)))];
  if (introduced.length) flagged.push(`introduces terms not in the approved bullet: ${introduced.join(", ")}`);
  for (const word of OWNERSHIP) if (hasPhrase(after, word) && !hasPhrase(before, word)) flagged.push(`claims more ownership ("${word}")`);
  for (const word of STATUS_HELD) if (hasPhrase(before, word) && !hasPhrase(after, word)) flagged.push(`drops the status "${word}"`);
  for (const word of STATUS_RAISED) if (hasPhrase(after, word) && !hasPhrase(before, word)) flagged.push(`raises the status ("${word}")`);
  for (const word of TITLES) if (hasPhrase(after, word) && !hasPhrase(before, word)) flagged.push(`adds a title or seniority word ("${word}")`);
  return { refused, flagged };
}
