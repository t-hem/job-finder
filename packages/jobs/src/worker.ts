import { logFailure } from "./journal.js";
import { isReadOnly } from "./health.js";
import type { SchedulerLease } from "./lease.js";
import type { Services } from "./services.js";
import { continueAfterAnswering } from "./answering.js";
import { continueAnswered } from "./questions-api.js";
import { prepareSelected } from "./applications-api.js";
import { autoStart } from "./start.js";
import { rebalanceNow } from "./priority.js";
import { dailyClosedCheck, syncSwitchedOffBoards } from "./closed-postings.js";
import { refreshPostingPay } from "./salary.js";
import { suggestAnswers } from "./answer-suggest.js";
import { QuestionBank } from "./questions.js";
import { drainSends } from "./send-queue.js";
import { sendAttempt } from "./submission-api.js";

/**
 * The service's background loop. It holds the scheduler lease, and each tick it runs one
 * dispatch pass (start sessions for pending stages, replace idle ones when enabled) and, on
 * its own interval, discovery. It never waits on an agent: once a session is started, the
 * agent's MCP calls move its stage forward, so any number of stages run in parallel and
 * stopping the service leaves every agent's work intact.
 */
export class JobsWorker {
  private lease: SchedulerLease | null = null;
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private tickSettled: Promise<void> = Promise.resolve();
  private discovery: Promise<unknown> | null = null;
  private continuing: Promise<unknown> | null = null;
  private suggesting: Promise<unknown> | null = null;
  private sending: Promise<unknown> | null = null;
  private filledOnce = false;
  private lastDiscovery = 0;
  private readonly stopping = new AbortController();
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly discoveryMs: number;

  constructor(private readonly services: Services, private readonly options: { owner: string; leaseMs?: number; discoveryIntervalMs?: number }) {
    this.now = services.now ?? Date.now;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.discoveryMs = options.discoveryIntervalMs ?? 60_000;
    services.scheduler.useLease(() => this.currentLease());
  }

  /** The scheduler lease this worker holds, if it is still unexpired. */
  currentLease(): SchedulerLease | null {
    return this.lease && this.lease.expiresAt > this.now() ? this.lease : null;
  }

  start(intervalMs = 2000): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(error => logFailure("worker", "The worker tick failed", error)); }, intervalMs);
    this.timer.unref?.();
    void this.tick().catch(error => logFailure("worker", "The worker tick failed", error));
  }

  /** One pass. Serialized: an overlapping timer never starts a second pass. */
  async tick(): Promise<void> {
    if (this.ticking || this.stopping.signal.aborted) return;
    this.ticking = true;
    let settle!: () => void;
    this.tickSettled = new Promise(resolve => { settle = resolve; });
    try {
      // A restored archive is inspectable only: nothing is dispatched or discovered.
      if (isReadOnly(this.services.dir) || !this.#holdLease()) return;
      await this.services.engine.dispatch();
      if (this.stopping.signal.aborted || !this.#holdLease()) return;
      // Applications whose answering stage finished are prepared again, one pass at a time.
      // and applications whose résumé was just selected are prepared with it.
      // Starting the next jobs in the queue (when switched on) runs with them: captures use the browser.
      if (!this.continuing) this.continuing = continueAfterAnswering(this.services)
        // Forms waiting on the bank, rechecked every cycle too (not only when an answer is saved).
        .then(() => continueAnswered(this.services)).then(() => prepareSelected(this.services, this.now)).then(() => autoStart(this.services, this.now))
        .catch(error => logFailure("answering", "Continuing answered applications failed", error)).finally(() => { this.continuing = null; });
      // Unanswered questions: first what the bank already answers in other words (once at start;
      // after that as forms add questions and as you save answers), then the model's suggestions
      // for the rest, a batch at a time, each question asked about once.
      // Sends queued in bulk go one at a time, each with every gate checked as it goes.
      if (!this.sending && this.services.createSession) this.sending = drainSends({ db: this.services.db, now: this.now },
        attemptId => sendAttempt(this.services, attemptId, "send job"), this.stopping.signal)
        .catch(error => logFailure("send-queue", "The send job failed", error)).finally(() => { this.sending = null; });
      if (!this.filledOnce) {
        this.filledOnce = true;
        try { new QuestionBank(this.services.db, this.now).autoFillAll(); } catch (error) { logFailure("answers", "Filling answers from the bank failed", error); }
      }
      if (!this.suggesting && this.services.config.openRouterKey) this.suggesting = suggestAnswers({ db: this.services.db, key: this.services.config.openRouterKey, now: this.now })
        .catch(error => logFailure("answer-suggest", "Suggesting answers failed", error)).finally(() => { this.suggesting = null; });
      if (!this.discovery && this.now() - this.lastDiscovery >= this.discoveryMs) {
        this.lastDiscovery = this.now();
        // Once a day (4am): cases whose posting was taken down are cancelled.
        try { dailyClosedCheck(this.services); } catch (error) { logFailure("closed-postings", "The closed-postings check failed", error); }
        // Jobs whose boards are all switched off are parked; switched back on, they are screened again.
        try { syncSwitchedOffBoards(this.services); } catch (error) { logFailure("boards", "Syncing switched-off boards failed", error); }
        // Once per pay reader: stated pay read again, for screening reasons and salary estimates.
        try {
          const refreshed = this.services.screening.refreshPayReasons(this.services.store.current().revision);
          if (refreshed) { refreshPostingPay(this.services.db, this.now); console.log("[pay] screening reasons refreshed", JSON.stringify(refreshed)); }
        } catch (error) { logFailure("pay", "Refreshing pay reasons failed", error); }
        // Each cycle: what ended frees a place for a held job, then discovery adds new ones.
        try { rebalanceNow(this.services); } catch (error) { logFailure("priority", "Rebalancing priorities failed", error); }
        this.discovery = this.services.scheduler.runOnce({ signal: this.stopping.signal })
          .then(result => { rebalanceNow(this.services); return result; })
          .catch(error => logFailure("discovery", "Discovery failed", error))
          .finally(() => { this.discovery = null; });
      }
    } finally { this.ticking = false; settle(); }
  }

  /** Test seam: resolves once the discovery cycle in flight has settled. */
  async idle(): Promise<void> { await this.discovery; await this.continuing; await this.suggesting; await this.sending; }

  async stop(): Promise<void> {
    this.stopping.abort();
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    await this.tickSettled;
    await this.idle();
    if (this.lease) {
      try { this.services.lock.release(this.lease, this.now()); } catch { /* already expired or taken */ }
      this.lease = null;
    }
  }

  #holdLease(): boolean {
    const { lock } = this.services;
    if (this.lease) {
      try { this.lease = lock.renew(this.lease, this.leaseMs, this.now()); return true; }
      catch { this.lease = null; }
    }
    this.lease = lock.acquire(this.options.owner, this.leaseMs, this.now());
    return this.lease !== null;
  }
}
