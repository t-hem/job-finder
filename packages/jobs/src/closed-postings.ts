import type { DatabaseSync } from "node:sqlite";
import { cancelCase, ENDED_STATES, POSTING_CLOSED, hasSend, sqlList } from "./cases.js";
import { event } from "./events.js";
import type { Services } from "./services.js";
import { rebalanceNow } from "./priority.js";

/**
 * Closed postings. Discovery reads every posting on each board, every few hours, and a complete
 * scan touches each job it lists. A job missing from the last two complete scans of every board
 * it was found on has been taken down: its case is cancelled ("Job posting no longer available"),
 * held ones included. A board whose scans stopped early, or that has had fewer than two complete
 * scans since, closes nothing. Sent cases are never touched.
 */
export function closedPostingCases(db: DatabaseSync): { applicationId: string; company: string; title: string }[] {
  return db.prepare(`
    WITH second AS (
      SELECT source_id, created_at FROM (SELECT source_id, created_at, row_number() OVER (PARTITION BY source_id ORDER BY created_at DESC, rowid DESC) AS rn
        FROM search_runs WHERE state='completed') WHERE rn=2),
    per_job AS (
      SELECT al.job_id, min(sc.created_at) AS cutoff, count(sc.source_id) AS scanned, count(*) AS sources
      FROM job_aliases al LEFT JOIN second sc ON sc.source_id=al.source_id GROUP BY al.job_id)
    SELECT a.id AS applicationId, j.company, j.title FROM applications a JOIN jobs j ON j.id=a.job_id JOIN per_job p ON p.job_id=j.id
    WHERE p.scanned=p.sources AND j.last_seen_at < p.cutoff AND j.discovered_at < p.cutoff
      AND a.state NOT IN(${sqlList(ENDED_STATES)})
      AND NOT EXISTS (SELECT 1 FROM application_attempts t WHERE t.application_id=a.id AND t.state IN('submitted','submitting','unknown'))
    ORDER BY j.company, j.title`).all() as { applicationId: string; company: string; title: string }[];
}

export function cancelClosedPostings(services: Parameters<typeof cancelCase>[0]): { cancelled: number; cases: { applicationId: string; company: string; title: string }[] } {
  const found = closedPostingCases(services.db).filter(row => !hasSend(services.db, row.applicationId));
  const cases: typeof found = [];
  for (const row of found) {
    try { cancelCase(services, row.applicationId, { code: "posting_closed", reason: POSTING_CLOSED, rebalance: false }); cases.push(row); }
    catch (error) { console.error("[closed postings]", row.applicationId, error); }
  }
  // One re-ranking at the end lets the best held jobs into the freed places.
  if (cases.length) rebalanceNow(services);
  event(services.db, "postings.closed_checked", "system", "closed-postings", { cancelled: cases.length }, services.engine.now());
  return { cancelled: cases.length, cases };
}

/** The daily check runs once a day, at the first tick after 4am local time. */
export const DAILY_CHECK_HOUR = 4;
export function closedCheckDue(db: DatabaseSync, now: number): boolean {
  const today = new Date(now);
  today.setHours(DAILY_CHECK_HOUR, 0, 0, 0);
  if (now < today.getTime()) return false;
  const last = db.prepare("SELECT max(occurred_at) AS at FROM events WHERE kind='postings.closed_checked'").get() as { at: string | null };
  return !last.at || Date.parse(last.at) < today.getTime();
}

export function dailyClosedCheck(services: Pick<Services, "db" | "engine" | "screening" | "reviews" | "store">): void {
  if (!closedCheckDue(services.db, services.engine.now())) return;
  const { cancelled } = cancelClosedPostings(services);
  if (cancelled) console.log(`[closed postings] cancelled ${cancelled} case(s) whose posting is no longer available`);
}
