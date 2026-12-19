import type { DatabaseSync } from "node:sqlite";

/**
 * A salary estimate for a posting that states none, from the postings you have discovered that
 * do. Comparable means the same seniority (from the title: entry, mid, senior, lead) and the same
 * kind of role (pega, ai, software); never a senior figure for a non-senior role. Each posting's
 * stated pay is read once and kept in posting_pay.
 */
export type Level = "entry" | "mid" | "senior" | "lead";
export type Kind = "pega" | "ai" | "software";
export type PostingPay = { low: number; high: number; period: "year" | "hour"; raw: string };
export type Comparable = { applicationId: string | null; company: string; title: string; location: string | null; low: number; high: number; period: "year" | "hour"; raw: string };
export type SalaryEstimate = {
  level: Level; kind: Kind | null; levelWhy: string;
  /** This posting's own stated pay, when it has one. */
  stated: PostingPay | null;
  /** Annual USD; hourly figures count as 2,080 hours a year. */
  suggestion: number | null; median: number | null; p25: number | null; p75: number | null;
  count: number; basis: string; widened: boolean; examples: Comparable[];
};

/** Bumped when reading changes, so every posting is read again. */
export const PAY_READER_VERSION = 1;
const HOURS_A_YEAR = 2080;

export function levelOf(title: string): { level: Level; why: string } {
  const t = ` ${title.toLowerCase().replace(/[^a-z0-9+]+/g, " ")} `;
  const hit = (pattern: RegExp) => t.match(pattern)?.[1]?.trim();
  let word: string | undefined;
  if ((word = hit(/ (intern|internship|junior|jr|entry|graduate|grad|apprentice|trainee|hire to train|new grad|associate) /))) return { level: "entry", why: `"${word}" in the title` };
  if ((word = hit(/ (lead|principal|staff|architect|distinguished|manager|director|head|iv|v) /))) return { level: "lead", why: `"${word}" in the title` };
  if ((word = hit(/ (senior|sr|iii|vice president|avp|vp) /))) return { level: "senior", why: `"${word}" in the title` };
  if ((word = hit(/ (i|1) /))) return { level: "entry", why: `level "${word}" in the title` };
  return { level: "mid", why: "no seniority word in the title" };
}

export function kindOf(title: string): Kind | null {
  const t = title.toLowerCase();
  if (/\bpega\b/.test(t)) return "pega";
  if (/\b(ai|ml|llm|llms|machine learning|genai|generative|agentic|nlp)\b/.test(t)) return "ai";
  if (/\b(engineer|developer|programmer|swe|software)\b/.test(t)) return "software";
  return null;
}

const decode = (html: string) => html
  .replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/<[^>]+>/g, " ")
  .replace(/&(mdash|#8212|ndash|#8211);/g, "–").replace(/&(nbsp|#160);/g, " ").replace(/&amp;/g, "&").replace(/&#36;/g, "$").replace(/\s+/g, " ");
const amount = (digits: string, k?: string) => Number(digits.replace(/,/g, "")) * (k ? 1000 : 1);
const plausible = (low: number, high: number, period: "year" | "hour") =>
  high >= low && (period === "hour" ? low >= 10 && high <= 500 : low >= 20_000 && high <= 1_000_000) && high <= low * 3;

/** The pay a posting states in US dollars (a range, or one figure next to a pay word); null when none. */
export function readPay(htmlOrText: string): PostingPay | null {
  const text = decode(htmlOrText);
  const money = String.raw`\$\s?(\d[\d,]*(?:\.\d+)?)\s?([kK])?`;
  const range = new RegExp(String.raw`${money}\s*(?:USD)?\s*(?:-|–|—|to)\s*${money}\s*(USD|CAD|AUD|NZD|SGD|HKD)?\s*(\/\s?(?:hr|hour|year|yr)|per (?:hour|year|annum)|hourly|an hour|annually|a year)?`, "gi");
  for (const match of text.matchAll(range)) {
    if (match[5] && match[5] !== "USD") continue;
    const before = text.slice(Math.max(0, match.index! - 60), match.index!);
    if (/canad|\bcad\b|australi|\bnz\b|singapore/i.test(before)) continue;
    const low = amount(match[1]!, match[2]), high = amount(match[3]!, match[4] ?? match[2]);
    const period: "year" | "hour" = /h(ou)?r/i.test(match[6] ?? "") || high < 500 ? "hour" : "year";
    if (plausible(low, high, period)) return { low, high, period, raw: match[0].trim() };
  }
  const single = new RegExp(String.raw`(?:salary|pay|compensation|wage|rate)[^$.]{0,40}${money}\s*(USD)?\s*(\/\s?(?:hr|hour|year|yr)|per (?:hour|year|annum)|hourly|an hour|annually|a year)?`, "gi");
  for (const match of text.matchAll(single)) {
    const value = amount(match[1]!, match[2]);
    const period: "year" | "hour" = /h(ou)?r/i.test(match[4] ?? "") || value < 500 ? "hour" : "year";
    if (plausible(value, value, period)) return { low: value, high: value, period, raw: match[0].trim().slice(-80) };
  }
  return null;
}

const annual = (pay: { low: number; high: number; period: "year" | "hour" }) => (pay.low + pay.high) / 2 * (pay.period === "hour" ? HOURS_A_YEAR : 1);
const quantile = (sorted: number[], q: number) => {
  const at = (sorted.length - 1) * q, lo = Math.floor(at), hi = Math.ceil(at);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
};

/** Reads the pay of every posting not read yet (or read by an older reader). */
export function refreshPostingPay(db: DatabaseSync, now = Date.now): number {
  const rows = db.prepare(`SELECT j.id, coalesce(json_extract(j.normalized_json,'$.descriptionHtml'), json_extract(j.normalized_json,'$.descriptionText'), '') AS body
    FROM jobs j LEFT JOIN posting_pay p ON p.job_id=j.id WHERE p.job_id IS NULL OR p.reader_version<?`).all(PAY_READER_VERSION) as { id: string; body: string }[];
  if (!rows.length) return 0;
  const put = db.prepare(`INSERT INTO posting_pay(job_id,low,high,period,raw,reader_version,read_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(job_id) DO UPDATE SET low=excluded.low,high=excluded.high,period=excluded.period,raw=excluded.raw,reader_version=excluded.reader_version,read_at=excluded.read_at`);
  const time = new Date(now()).toISOString();
  db.exec("BEGIN");
  try {
    for (const row of rows) {
      const pay = readPay(row.body);
      put.run(row.id, pay?.low ?? null, pay?.high ?? null, pay?.period ?? null, pay?.raw ?? null, PAY_READER_VERSION, time);
    }
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  return rows.length;
}

export function estimateSalary(db: DatabaseSync, applicationId: string, now = Date.now): SalaryEstimate | null {
  const app = db.prepare(`SELECT a.job_id, j.title, (SELECT json_extract(input_json,'$.target') FROM stage_runs WHERE application_id=a.id AND stage='assemble' ORDER BY created_at DESC LIMIT 1) AS target
    FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?`).get(applicationId) as { job_id: string; title: string; target: string | null } | undefined;
  if (!app) return null;
  refreshPostingPay(db, now);
  const { level, why } = levelOf(app.title);
  const kind = (["pega", "ai", "software"].includes(String(app.target)) ? app.target : kindOf(app.title)) as Kind | null;
  const own = db.prepare("SELECT low, high, period, raw FROM posting_pay WHERE job_id=? AND low IS NOT NULL").get(app.job_id) as PostingPay | undefined;
  const rows = db.prepare(`SELECT j.id AS job_id, j.company, j.title, j.location, p.low, p.high, p.period, p.raw,
      (SELECT id FROM applications WHERE job_id=j.id LIMIT 1) AS application_id
    FROM posting_pay p JOIN jobs j ON j.id=p.job_id WHERE p.low IS NOT NULL AND j.id!=?`).all(app.job_id) as Record<string, unknown>[];
  const all = rows.map(row => ({ applicationId: row["application_id"] === null ? null : String(row["application_id"]), company: String(row["company"]), title: String(row["title"]),
    location: row["location"] === null ? null : String(row["location"]), low: Number(row["low"]), high: Number(row["high"]), period: String(row["period"]) as "year" | "hour", raw: String(row["raw"]) }));
  // The same posting seen more than once (reposted, or on two sites) counts once.
  const seen = new Set<string>();
  const unique = all.filter(row => { const key = `${row.company.toLowerCase()}|${row.title.toLowerCase()}|${row.low}|${row.high}`; return !seen.has(key) && seen.add(key); });
  const sameLevel = unique.filter(row => levelOf(row.title).level === level);
  let pool = kind ? sameLevel.filter(row => kindOf(row.title) === kind) : [];
  let widened = false, basis = `${level} ${kind ?? ""} postings`.replace(/\s+/g, " ");
  // Few postings of this kind at this level: widened to software roles at the same level, never across levels.
  if (pool.length < 5) {
    const few = pool.length;
    widened = true;
    pool = sameLevel.filter(row => kindOf(row.title) !== null);
    basis = `${level} engineering postings of any kind (only ${few}${kind ? ` ${kind}` : ""} at this level)`;
  }
  const values = pool.map(annual).sort((a, b) => a - b);
  // Closest titles first, so the examples read as the ones most like this job.
  const words = new Set(app.title.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 1));
  const overlap = (title: string) => title.toLowerCase().split(/[^a-z0-9]+/).filter(word => words.has(word)).length;
  const examples = [...pool].sort((a, b) => overlap(b.title) - overlap(a.title)).slice(0, 12);
  const median = values.length ? quantile(values, 0.5) : null;
  return {
    level, kind, levelWhy: why, stated: own ?? null,
    suggestion: own ? Math.round(annual(own) / 1000) * 1000 : median === null ? null : Math.round(median / 1000) * 1000,
    median, p25: values.length ? quantile(values, 0.25) : null, p75: values.length ? quantile(values, 0.75) : null,
    count: values.length, basis, widened, examples,
  };
}
