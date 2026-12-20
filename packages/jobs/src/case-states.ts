/**
 * How a case (one application) ends, or stops for you.
 *
 *   submitted  ended: it went through the whole lifecycle and was sent.
 *   cancelled  ended, always with a reason (`state_code` says which kind, `state_reason` says it in words):
 *              posting_closed — the job posting is no longer available;
 *              by_you         — "Cancelled by you: <your reason>";
 *              duplicate      — the same job as another case.
 *   excluded   ended before it began: screening excluded the job. Kept so it is never screened again.
 *   error      not ended: something went wrong that waits on you, with a reason (`state_code`:
 *              send_refused, outcome_unknown or terminal_failure). Each is logged as an error.
 *   held       not started: eligible, but behind its company's limit.
 *   board_off  not started, parked: every board the job came from is switched off.
 * Everything else is in the queue or under way.
 */
export const ENDED_STATES = ["submitted", "cancelled", "excluded"] as const;
/** States that take no place in a company's limit: never started, or ended without a send. */
export const UNSTARTED_STATES = ["discovered", "captured", "screened", "held", "board_off"] as const;
/** Not started, and parked: every board the job came from is switched off. Screened again when one is switched back on. */
export const BOARD_OFF = "board_off";
export const ENDED_UNSENT_STATES = ["cancelled", "excluded"] as const;
export const POSTING_CLOSED = "Job posting no longer available";
export type CancelCode = "posting_closed" | "by_you" | "duplicate";
export const ERROR_CODES = ["send_refused", "outcome_unknown", "terminal_failure"] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const isEnded = (state: unknown) => (ENDED_STATES as readonly string[]).includes(String(state));
/** For SQL: `'submitted','cancelled','excluded'`. Compile-time constants only. */
export const sqlList = (states: readonly string[]) => states.map(state => `'${state}'`).join(",");

/** The screening reason code each kind of cancellation is recorded under. */
export const CANCEL_REASON_CODES: Record<CancelCode, string> = { posting_closed: "posting_closed", by_you: "operator_skip", duplicate: "duplicate_job" };
export const cancelCodeOf = (reasonCode: string | undefined): CancelCode =>
  reasonCode === "posting_closed" ? "posting_closed" : reasonCode === "duplicate_job" ? "duplicate" : "by_you";

