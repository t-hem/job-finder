import { htmlToText } from "./html.js";

/**
 * Reading the pay a posting states, shared by screening (any currency, shown as stated) and the
 * salary estimator (US dollars, annualized). One reader, so the two never disagree on a range.
 *
 * It keeps the raw evidence, takes a complete range over its first amount, says whether the pay
 * period was stated or not, never makes up an upper end for a range that visibly lacks one, and
 * refuses a range whose two ends name different currencies.
 */
export type PayPeriod = "hour" | "day" | "week" | "month" | "year";
export type PayFinding = {
  /** The text it was read from, as the posting words it (whitespace collapsed). */
  raw: string;
  currency: string;
  min: number;
  /** Null when the range is visibly incomplete (its upper end is missing). */
  max: number | null;
  /** Only a period the posting states; null when it does not. */
  period: PayPeriod | null;
  kind: "range" | "single" | "incomplete";
};
export type PayRead =
  | { status: "found"; pay: PayFinding }
  | { status: "conflict"; raw: string; currencies: string[] }
  | { status: "none" };

/** Bumped when reading changes, so cached reads (posting_pay) and screening reasons are redone. */
export const PAY_READER_VERSION = 2;

/**
 * Posting HTML or text as plain text: entities decoded (&mdash;, &#8211;, &nbsp;…), adjacent
 * elements kept apart by a space, and whitespace collapsed (line breaks kept, so a range that
 * visibly stops at the end of a line can be told from one that carries on).
 */
export function payText(htmlOrText: string): string {
  const text = /<[a-z!/][^>]*>/i.test(htmlOrText) ? htmlToText(htmlOrText) : htmlToText(htmlOrText.replace(/</g, "&lt;"));
  return text.replace(/[^\S\n]+/g, " ").replace(/ ?\n[\s]*/g, "\n").trim();
}

// One end of a range: a code or symbol before the amount, K shorthand, a code after it.
const SYMBOL = String.raw`(?:US\$|C\$|CA\$|A\$|AU\$|NZ\$|S\$|HK\$|\$|€|£|₹)`;
const CODE = String.raw`(?:USD|CAD|AUD|NZD|SGD|HKD|EUR|GBP|INR|MXN|BRL|JPY|CHF|SEK|NOK|DKK|PLN|ILS|ZAR)`;
const AMOUNT = String.raw`(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)`;
const SIDE = String.raw`(?:\b(${CODE})\s?)?(${SYMBOL})?\s?${AMOUNT}(?:\s?([kK])\b)?(?:\s?(${CODE})\b)?`; // 5 groups
const SEPARATOR = String.raw`\s?(?:-|‐|‑|‒|–|—|―|−|\bto\b|\bthrough\b)\s?`;
const PERIOD_AFTER = String.raw`(?:\s?(?:\/\s?|per\s|an?\s|each\s)(hour|hr|day|week|wk|month|mo|year|yr|annum)\b|\s(hourly|daily|weekly|monthly|annually|yearly|p\.a\.|pa)\b)`; // 2 groups
const RANGE = new RegExp(String.raw`${SIDE}${SEPARATOR}${SIDE}${PERIOD_AFTER}?`, "giyd");
const SINGLE = new RegExp(String.raw`${SIDE}${PERIOD_AFTER}?`, "giyd");
// A first end, a separator, then nothing (the end of the line or text, or a lone currency sign).
const DANGLING = new RegExp(String.raw`${SIDE}${SEPARATOR}(?:${SYMBOL}|${CODE})?[ \t]*(?=\n|$)`, "giy");
/** Where a figure could start: a currency marker or a digit. */
const STARTS = /(?:\b(?:USD|CAD|AUD|NZD|SGD|HKD|EUR|GBP|INR|MXN|BRL|JPY|CHF|SEK|NOK|DKK|PLN|ILS|ZAR)\b|US\$|C\$|CA\$|A\$|AU\$|NZ\$|S\$|HK\$|[$€£₹]|(?<![\d,.$€£₹]\s?)\d)/gi;

const SYMBOLS: Record<string, string> = { "us$": "USD", "c$": "CAD", "ca$": "CAD", "a$": "AUD", "au$": "AUD", "nz$": "NZD", "s$": "SGD", "hk$": "HKD", "€": "EUR", "£": "GBP", "₹": "INR" };
const PERIODS: Record<string, PayPeriod> = { hour: "hour", hr: "hour", hourly: "hour", day: "day", daily: "day", week: "week", wk: "week", weekly: "week",
  month: "month", mo: "month", monthly: "month", year: "year", yr: "year", annum: "year", annually: "year", yearly: "year", "p.a.": "year", pa: "year" };
/** Words that say a figure is pay, and words that say it is something else. */
const PAY_WORD = /\b(salary|salaries|pay|paid|compensation|wage|wages|rate|base|earn|earnings|ote|range|cash)\b/gi;
const NOT_PAY_WORD = /\b(bonus|bonuses|equity|stock|rsus?|options|sign[- ]?on|signing|relocation|stipend|reimburs\w*|401\s?\(?k\)?|tuition|allowance|raised|funding|series [a-f]|valuation|valued|revenue|assets|aum|match(?:es|ing)?|budget|award|commission|quota|deal size|deals?|sales will be|contract value|acv|arr)\b/gi;
/** A dollar figure for another country's candidates is not US dollars, and with no code it is left alone. */
const OTHER_PLACE = /\b(canada|canadian|australia|new zealand|singapore|hong kong|ontario|toronto|vancouver|british columbia|quebec|alberta|sydney|melbourne|mexico|mexican)\b/i;
/** "CAN base salary range": Canada, written in capitals. */
const CAN = /\bCAN\b/;
/** On-target earnings and the like include commission: a base range is preferred when the posting gives one too. */
const TOTAL_PAY = /\b(ote|on[- ]target|total (?:targeted )?cash|total compensation|total pay)\b/gi;
const BIG_UNIT = /^\s?(?:million|billion|trillion|mm|bn|m|b)\b/i;

/** `bare`: only a "$" with no code, so it takes the code of the range's other end. */
/** Currencies written with "$". */
const DOLLAR = /^(?:USD|CAD|AUD|NZD|SGD|HKD|MXN)$/;
type Side = { currencies: string[]; value: number; k: boolean; bare: boolean };

function lastMatch(pattern: RegExp, text: string): number {
  let at = -1;
  for (const match of text.matchAll(pattern)) at = match.index! + match[0].length;
  return at;
}
/** The words just before a figure make it something other than pay (a bonus, funding…). */
function notPay(before: string): boolean {
  // "(excluding equity and bonus)", "plus bonus": those words say what the figure is not.
  before = before.replace(/\b(?:excluding|excludes|exclusive of|not including|does not include|doesn't include|plus|in addition to|on top of)\b[^.:;$]*/gi, " ");
  const notAt = lastMatch(NOT_PAY_WORD, before), payAt = lastMatch(PAY_WORD, before);
  return notAt >= 0 && notAt > payAt;
}
function side(match: RegExpExecArray, offset: number): Side {
  const [codeBefore, symbol, digits, k, codeAfter] = match.slice(offset, offset + 5);
  const found = new Set<string>();
  for (const code of [codeBefore, codeAfter]) if (code) found.add(code.toUpperCase());
  if (symbol) {
    const named = SYMBOLS[symbol.toLowerCase()];
    // A "$" is whichever dollar (or peso) its code names, US dollars when it has no code.
    if (named) found.add(named);
    else if (![...found].some(code => DOLLAR.test(code))) found.add("USD");
  }
  return { currencies: [...found], value: Number(digits!.replace(/,/g, "")), k: Boolean(k), bare: symbol === "$" && !codeBefore && !codeAfter };
}
function periodOf(match: RegExpExecArray, offset: number, before: string, lines: string): PayPeriod | null {
  const group = match[offset] !== undefined ? offset : match[offset + 1] !== undefined ? offset + 1 : null;
  // A period word on the next line is not this figure's ("$90,000 - $105,000" above "A Day in the Life").
  if (group !== null && !lines.slice(match.index, match.indices![group]![1]).includes("\n")) return PERIODS[match[group]!.toLowerCase()] ?? null;
  // Or the words leading into it: "Hourly rate: $65–$85", "Annual base salary $…".
  const lead = before.slice(-40).toLowerCase();
  if (/\b(hourly|per hour)\b/.test(lead)) return "hour";
  if (/\b(annual|annually|yearly|per year|per annum)\b/.test(lead)) return "year";
  if (/\bmonthly\b/.test(lead)) return "month";
  return null;
}
/** Tries a sticky pattern at every place a figure could start, in order; the first `accept` that returns a value wins. */
function scan<T>(pattern: RegExp, text: string, accept: (match: RegExpExecArray) => T | undefined): T | undefined {
  for (const start of text.matchAll(STARTS)) {
    pattern.lastIndex = start.index!;
    const match = pattern.exec(text);
    if (!match) continue;
    const result = accept(match);
    if (result !== undefined) return result;
  }
  return undefined;
}

/**
 * The pay stated in text (see `payText`). `salaryText` says the whole text is already known to be
 * about pay (a salary field), so a lone figure needs no pay word next to it. `currency` looks only
 * for pay in that currency (a posting listing a UK range before its US one).
 */
export function findPay(text: string, options: { salaryText?: boolean; currency?: string } = {}): PayRead {
  const lines = text.replace(/[^\S\n]+/g, " ").replace(/ ?\n\s*/g, "\n");
  // The same text on one line, index for index, so a match can be checked against the line breaks.
  const flat = lines.replace(/\n/g, " ");
  // Set inside the scans' callbacks, so read through `found()` (TypeScript cannot see those assignments).
  let conflict: { raw: string; currencies: string[] } | undefined;
  const found = () => conflict as { raw: string; currencies: string[] } | undefined;
  const before = (source: string, index: number, length = 80) => source.slice(Math.max(0, index - length), index);
  const usable = (source: string, match: RegExpExecArray, currencies: string[]) => {
    const lead = before(source, match.index);
    if (!options.salaryText && notPay(lead)) return false;
    const after = source.slice(match.index + match[0].length, match.index + match[0].length + 24);
    if (BIG_UNIT.test(after)) return false;
    // "$2000-$4000 Sign on Bonus!": what follows says it is not pay.
    if (!options.salaryText && new RegExp(`^\\s?(?:${NOT_PAY_WORD.source.slice(3, -3)})`, "i").test(after)) return false;
    if (currencies.length === 1 && currencies[0] === "USD" && !/USD|US\$/i.test(match[0]) && (OTHER_PLACE.test(lead.slice(-60)) || CAN.test(lead.slice(-60)))) return false;
    return true;
  };

  // 1. A complete range: the first one that reads as base pay (a total such as OTE only when there is no other).
  let total: PayFinding | undefined;
  const range = scan(RANGE, flat, match => {
    const low = side(match, 1), high = side(match, 6);
    // "CAD $196,800 - $270,600": a bare "$" is the dollar the other end names.
    const dollar = (one: Side, other: Side) => one.bare && other.currencies.length === 1 && DOLLAR.test(other.currencies[0]!) ? [...other.currencies] : one.currencies;
    [low.currencies, high.currencies] = [dollar(low, high), dollar(high, low)];
    // One end carries a currency ("131,440 - $164,300", "120,000 - 150,000 USD"); a stray number before
    // a range ("Level 3 - $120,000") fails the size check below.
    if (!low.currencies.length && !high.currencies.length) return undefined;
    const currencies = [...new Set([...low.currencies, ...high.currencies])];
    if (!currencies.length || !usable(flat, match, currencies)) return undefined;
    if (currencies.length > 1) { conflict ??= { raw: match[0].trim(), currencies }; return undefined; }
    if (options.currency && currencies[0] !== options.currency) return undefined;
    const lead = before(flat, match.index);
    const period = periodOf(match, 11, lead, lines);
    // Said to be pay: a pay word before it ("US Salary Range", or a list of tiers under "pay ranges are as follows"), a stated period, or a currency code ("… USD"); not "sales will be $5k to $20k".
    if (!options.salaryText && period === null && ![1, 5, 6, 10].some(group => match[group]) && lastMatch(PAY_WORD, before(flat, match.index, 1000)) < 0) return undefined;
    // K written once applies to both ends ("$120-150k"), never to a figure already in thousands.
    const k = low.k || high.k;
    const min = low.value * (low.k || (k && low.value < 1000) ? 1000 : 1), max = high.value * (high.k || (k && high.value < 1000) ? 1000 : 1);
    if (min <= 0 || max < min || max > min * 5) return undefined;
    const pay = { raw: match[0].trim(), currency: currencies[0]!, min, max, period, kind: "range" as const };
    // The nearest label decides: "the total OTE includes a base salary range of $…" is base pay.
    const label = lead.slice(-60);
    if (lastMatch(TOTAL_PAY, label) > lastMatch(/\bbase\b/gi, label)) { total ??= pay; return undefined; }
    return pay;
  });
  const chosen = range ?? (total as PayFinding | undefined);
  if (chosen) return { status: "found", pay: chosen };

  // 2. A range that visibly stops after its first end: flagged, never given an invented upper end.
  const dangling = scan(DANGLING, lines, match => {
    const low = side(match, 1);
    if (low.currencies.length !== 1 || !usable(lines, match, low.currencies) || (options.currency && low.currencies[0] !== options.currency)) return undefined;
    return { raw: match[0].trim(), currency: low.currencies[0]!, min: low.value * (low.k ? 1000 : 1), max: null, period: null, kind: "incomplete" as const };
  });
  if (dangling) return { status: "found", pay: dangling };
  // A range whose ends name different currencies is reported as such, not read as its first figure.
  const conflicting = found();
  if (conflicting) return { status: "conflict", ...conflicting };

  // 3. One figure said to be pay: by a pay word just before it, a stated period, or a salary field.
  const single = scan(SINGLE, flat, match => {
    const one = side(match, 1);
    if (one.currencies.length > 1) { conflict ??= { raw: match[0].trim(), currencies: one.currencies }; return undefined; }
    if (one.currencies.length !== 1 || !usable(flat, match, one.currencies) || (options.currency && one.currencies[0] !== options.currency)) return undefined;
    const lead = before(flat, match.index, 60);
    const period = periodOf(match, 6, lead, lines);
    if (!options.salaryText && period === null && lastMatch(PAY_WORD, lead.slice(-50)) < 0) return undefined;
    const value = one.value * (one.k ? 1000 : 1);
    if (value <= 0) return undefined;
    return { raw: match[0].trim(), currency: one.currencies[0]!, min: value, max: value, period, kind: "single" as const };
  });
  // A salary field naming two currencies is ambiguous as a whole, never one of them.
  if (options.salaryText) {
    const all = new Set<string>();
    scan(SINGLE, flat, match => { for (const code of side(match, 1).currencies) all.add(code); return undefined; });
    if (all.size > 1) return { status: "conflict", raw: flat.trim(), currencies: [...all] };
  }
  if (single) return { status: "found", pay: single };
  const late = found();
  return late ? { status: "conflict", ...late } : { status: "none" };
}

/** The pay period: stated, or else inferred from the size of the figures (and said to be inferred); null when unclear. */
export function payPeriod(pay: PayFinding): { period: "hour" | "year"; inferred: boolean } | null {
  if (pay.period === "hour" || pay.period === "year") return { period: pay.period, inferred: false };
  if (pay.period) return null; // a stated day, week or month is not turned into a year here
  const high = pay.max ?? pay.min;
  if (high <= 500) return { period: "hour", inferred: true };
  if (pay.min >= 20_000) return { period: "year", inferred: true };
  return null; // in between it could be weekly or monthly, so it is not guessed
}

const money = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 2 });
/** How screening shows a reading: the figures, the period (or that none is stated), and the posted text. */
export function describePay(pay: PayFinding): string {
  const amount = pay.kind === "incomplete" ? `${money(pay.min)}–?` : pay.max === pay.min ? money(pay.min) : `${money(pay.min)}–${money(pay.max!)}`;
  return `${pay.currency} ${amount}${pay.period ? ` per ${pay.period}` : " (period unstated)"}; posted as "${pay.raw}"`;
}
