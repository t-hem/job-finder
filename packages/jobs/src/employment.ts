/**
 * Whether a job is contract or temporary work rather than a permanent role: from the board's
 * own employment type when it gives one, else from what the posting says about itself.
 *
 * Only plain statements about the role count ("12-month contract", "contract-to-hire", "W2
 * contract", "temporary assignment"): "contract" alone is too common in other senses
 * (contract management, smart contracts, government contracts) to be read as one.
 */
export type Employment = { kind: "contract" | "contract-to-hire" | "temporary"; reason: string };

const TO_HIRE = /\b(contract|temp(orary)?)[- ]to[- ](hire|perm(anent)?)\b|\bc2h\b|\bright[- ]to[- ]hire\b/i;
const TEMPORARY = /\btemporary\s+(position|role|assignment|job|opportunity|employment|employee|worker|contract|hire)\b|\btemp\s+(position|role|assignment|job)\b|\bseasonal\s+(position|role|job|employment)\b/i;
const CONTRACT = new RegExp([
  String.raw`\b\d+\s*\+?\s*(-\s*)?(month|mo|week)s?\s+((w-?2|initial|renewable|extendable|ongoing|temporary|consulting)\s+)?(contract|assignment|engagement)\b`,
  String.raw`\b\d+\s*\+?\s*(-\s*)?years?\s+contract\b`,
  String.raw`\b(long|short)[- ]term\s+contract\b`,
  String.raw`\bcontract\s+(role|position|opportunity|assignment|engagement|job|basis|length|duration|term|rate|resource|consultant|developer|engineer)\b`,
  String.raw`\b(w-?2|1099|c2c|corp[- ]to[- ]corp)\s+(contract|only|position|role|basis|hourly)\b`,
  String.raw`\bthis is an?\s+((\w+|\d+[- ]\w+)[- ]){0,2}contract\b`,
  String.raw`\b(employment|job|position)\s+type:?\s*(contract|contractor|temporary|temp)\b`,
  String.raw`\b(contract\s+)?duration:?\s*\d+\s*\+?\s*(months?|weeks?|years?)\b`,
].join("|"), "i");
/** In a title, a marker such as "(Contract)", "- Contract", "Contractor" or a leading "Contract". */
const TITLE_CONTRACT = /\((contract|contractor|c2c|w2|1099)[^)]*\)|[-–|:]\s*contract(or)?\b|\bcontractor\b|^\s*contract\b|\bcontract\s*$/i;
const TITLE_TEMPORARY = /\((temp|temporary|seasonal)[^)]*\)|[-–|:]\s*(temp|temporary|seasonal)\b|^\s*(temp|temporary|seasonal)\b/i;

/** The words of a match, trimmed, for the reason shown beside the label. */
const quote = (match: RegExpExecArray): string => `"${match[0].trim().replace(/\s+/g, " ")}"`;

export function employmentOf(input: { title: string; descriptionText: string; employmentType?: string | null }): Employment | null {
  const type = input.employmentType?.trim() ?? "";
  const { title } = input, text = `${title}\n${input.descriptionText}`;
  let match: RegExpExecArray | null;
  // Contract-to-hire is the most specific: whichever source says it, it is that.
  if ((match = TO_HIRE.exec(type))) return { kind: "contract-to-hire", reason: `Employment type: ${type}` };
  if ((match = TO_HIRE.exec(text))) return { kind: "contract-to-hire", reason: `Says ${quote(match)}` };
  if (/\b(temp|temporary|seasonal|fixed[- ]term)\b/i.test(type)) return { kind: "temporary", reason: `Employment type: ${type}` };
  if (/\b(contract|contractor|freelance|c2c|1099|consultant)\b/i.test(type)) return { kind: "contract", reason: `Employment type: ${type}` };
  if ((match = TITLE_TEMPORARY.exec(title))) return { kind: "temporary", reason: `Title says ${quote(match)}` };
  if ((match = TITLE_CONTRACT.exec(title))) return { kind: "contract", reason: `Title says ${quote(match)}` };
  if ((match = TEMPORARY.exec(text))) return { kind: "temporary", reason: `Says ${quote(match)}` };
  if ((match = CONTRACT.exec(text))) return { kind: "contract", reason: `Says ${quote(match)}` };
  return null;
}
