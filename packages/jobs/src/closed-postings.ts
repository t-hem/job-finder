import { logFailure } from "./journal.js";
import type { DatabaseSync } from "node:sqlite";
import { cancelCase, ENDED_STATES, POSTING_CLOSED, hasSend, sqlList } from "./cases.js";
import { event } from "./events.js";
import type { Services } from "./services.js";
import { rebalanceNow } from "./priority.js";
import { enterStage } from "./history.js";

/**
 * Closed postings. Discovery reads every posting on each board, every few hours, and a complete
 * scan touches each job it lists. Adapters that read the whole board on every call also report
 * every id it lists, so a known job outside a capped run's window, or left out by a narrowed title
 * filter, still counts as seen. A job missing from the last two complete scans of every board
 * it was found on has been taken down: its case is cancelled ("Job posting no longer available"),
 * held ones included. A board whose scans stopped early, or that has had fewer than two complete
 * scans since, closes nothing. When a job is on any board that is switched on, only those boards
 * count: a switched-off board's scans stopped, so they would hold the cutoff in the past for good.
 * A job whose boards are all switched off is judged by their last scans before that (a case not
 * yet started is parked as "board switched off" anyway). Sent cases are never touched.
 */
export function closedPostingCases(db: DatabaseSync): { applicationId: string; company: string; title: string }[] {
  return db.prepare(`
    WITH second AS (
      SELECT source_id, created_at FROM (SELECT source_id, created_at, row_number() OVER (PARTITION BY source_id ORDER BY created_at DESC, rowid DESC) AS rn
        FROM search_runs WHERE state='completed') WHERE rn=2),
    per_job AS (
      SELECT al.job_id, min(sc.created_at) AS cutoff, count(sc.source_id) AS scanned, count(*) AS sources
      FROM job_aliases al JOIN sources s ON s.id=al.source_id LEFT JOIN second sc ON sc.source_id=al.source_id
      WHERE s.enabled=1 OR NOT EXISTS (SELECT 1 FROM job_aliases other JOIN sources os ON os.id=other.source_id WHERE other.job_id=al.job_id AND os.enabled=1)
      GROUP BY al.job_id)
    SELECT a.id AS applicationId, j.company, j.title FROM applications a JOIN jobs j ON j.id=a.job_id JOIN per_job p ON p.job_id=j.id
    WHERE p.scanned=p.sources AND j.last_seen_at < p.cutoff AND j.discovered_at < p.cutoff
      AND a.state NOT IN(${sqlList(ENDED_STATES)}) AND a.state<>'board_off'
      AND NOT EXISTS (SELECT 1 FROM application_attempts t WHERE t.application_id=a.id AND t.state IN('submitted','submitting','unknown'))
    ORDER BY j.company, j.title`).all() as { applicationId: string; company: string; title: string }[];
}

export function cancelClosedPostings(services: Parameters<typeof cancelCase>[0]): { cancelled: number; cases: { applicationId: string; company: string; title: string }[] } {
  const found = closedPostingCases(services.db).filter(row => !hasSend(services.db, row.applicationId));
  const cases: typeof found = [];
  for (const row of found) {
    try { cancelCase(services, row.applicationId, { code: "posting_closed", reason: POSTING_CLOSED, rebalance: false }); cases.push(row); }
    catch (error) { logFailure("closed-postings", "The closed-postings check failed", error, { applicationId: row.applicationId }); }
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

/**
 * Jobs whose boards are all switched off. A case not yet started is parked as "board switched
 * off" (nothing can check its posting any more); when one of its boards is switched back on it is
 * screened again and goes wherever that puts it (the queue, held, or excluded). Runs every cycle.
 */
export function syncSwitchedOffBoards(services: Pick<Services, "db" | "screening" | "store" | "engine">): { parked: number; unparked: number } {
  const { db, screening, store, engine } = services;
  const now = engine.now(), time = new Date(now).toISOString();
  const parked = db.prepare(`SELECT a.id,(SELECT group_concat(DISTINCT s.id) FROM job_aliases al JOIN sources s ON s.id=al.source_id WHERE al.job_id=a.job_id) AS boards
    FROM applications a WHERE a.state IN('discovered','captured','screened','held')
      AND NOT EXISTS (SELECT 1 FROM stage_runs r WHERE r.application_id=a.id)
      AND EXISTS (SELECT 1 FROM job_aliases al WHERE al.job_id=a.job_id)
      AND NOT EXISTS (SELECT 1 FROM job_aliases al JOIN sources s ON s.id=al.source_id WHERE al.job_id=a.job_id AND s.enabled=1)`).all() as { id: string; boards: string }[];
  for (const row of parked) {
    const reason = `The board is switched off (${row.boards}); it is screened again when the board is switched back on`;
    db.prepare("UPDATE applications SET state='board_off', state_code='board_off', state_reason=?, block_reason=NULL, updated_at=? WHERE id=?").run(reason, time, row.id);
    enterStage(db, { applicationId: row.id, stage: "board_off", by: "system", detail: reason, at: now });
  }
  const back = db.prepare(`SELECT a.id,a.job_id FROM applications a WHERE a.state='board_off'
    AND EXISTS (SELECT 1 FROM job_aliases al JOIN sources s ON s.id=al.source_id WHERE al.job_id=a.job_id AND s.enabled=1)`).all() as { id: string; job_id: string }[];
  for (const row of back) {
    db.prepare("UPDATE applications SET state='discovered', state_code=NULL, state_reason=NULL, updated_at=? WHERE id=?").run(time, row.id);
    enterStage(db, { applicationId: row.id, stage: "new", by: "system", detail: "The board was switched back on: screened again", at: now });
    screening.screenStored(row.job_id, { settingsRevision: store.current().revision });
    // Your own "add to queue" still stands (screening does not overrule you).
    const yours = db.prepare("SELECT decision FROM screening_decisions WHERE job_id=? AND actor='operator' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(row.job_id) as { decision: string } | undefined;
    if (yours?.decision === "eligible") db.prepare("UPDATE applications SET state='screened' WHERE id=? AND state='discovered'").run(row.id);
  }
  if (parked.length || back.length) event(db, "boards.synced", "system", "boards", { parked: parked.length, unparked: back.length }, now);
  return { parked: parked.length, unparked: back.length };
}
