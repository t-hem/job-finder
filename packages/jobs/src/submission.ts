import { logProblem } from "./journal.js";
import { withdrawnFromResume } from "./resume.js";
import { enterError } from "./cases.js";
import type { DatabaseSync } from "node:sqlite";
import type { SettingsStore } from "./store.js";
import { transaction } from "./database.js";
import { event } from "./events.js";
import { AppError, NothingSentError, SourceError } from "./errors.js";
import { Reviews } from "./reviews.js";
import { reviewPolicy } from "./applications.js";
import { AUTO_REASON } from "./reviews.js";
import type { HttpClient } from "./net.js";
import { Policies, type Policy } from "./policies.js";
import { createApplicationAdapter, STOPPED_BY_YOU, type ApplicationAdapter, type ChallengeHandoff, type CodeHandoff, type FormSession, type SubmitOutcome } from "./adapters/application.js";
import { MAX_CAPTURE_AGE_MS, releaseUpload, resumeFileUpload, resumeUpload } from "./evidence.js";
import { ResumeFiles } from "./resume-pdf.js";
import type { FileUpload } from "./adapters/application.js";
import { isWebp, Screenshots, screenshotHex, screenshotKey } from "./screenshots.js";
import { enterStage, finishStage, receiptArtifact, screenshotArtifact } from "./history.js";
import { Receipts, ResumeTexts, hashKey } from "./texts.js";
import { findCode as findInboxCode, type InboxConfig } from "./inbox.js";

/** How long a `submitting` attempt may stay unresolved before it is honestly called unknown. */
export const SUBMISSION_GRACE_MS = 10 * 60 * 1000;
/** How long a send waits for a person to solve a puzzle in the visible browser. The sweep skips sends this process is running, whatever their age. */
export const CHALLENGE_WAIT_MS = 8 * 60 * 1000;
/** A send waiting on a person at the browser window right now. Lives only as long as the send. */
export type LiveChallenge = { applicationId: string; attemptId: string; company: string; title: string; formUrl: string; since: string; until: string };
/** The code of a send you ended while it waited on a puzzle (the site flagged it, say). */
export const APPLY_YOURSELF = "apply_yourself";
/** A send waiting for the code the site emailed you; `error` is the site's message about the last code tried. */
export type LiveCode = LiveChallenge & { error: string | null; /** Whether the code inbox is being read for it, and what went wrong reading it. */ inbox: { reading: boolean; error: string | null } };
/** How often a waiting send looks in the code inbox. */
export const INBOX_POLL_MS = 5000;
/** How long a send waits for you to enter an emailed code. */
export const CODE_WAIT_MS = 15 * 60_000;
export { MAX_CAPTURE_AGE_MS } from "./evidence.js";

export type Gate = { code: string; detail: string };
export type SubmitResult = { attemptId: string; state: string; outcome: string | null; receiptHash: string | null;
  externalId: string | null; blocked: Gate | null; reconciledFrom?: string };


/** Wraps a form session so the service knows whether the adapter pressed the submit control. */
function trackSubmit(inner: FormSession, beforePress: () => void): { session: FormSession; pressed: () => boolean } {
  let pressed = false;
  const session: FormSession = {
    open: (url, options) => inner.open(url, options),
    fill: (field, value) => inner.fill(field, value),
    uploadFile: (field, filePath) => inner.uploadFile(field, filePath),
    observe: () => inner.observe(),
    clickPreview: () => inner.clickPreview(),
    submitForm: options => { beforePress(); pressed = true; return inner.submitForm(options); },
    screenshot: () => inner.screenshot(),
    close: () => inner.close(),
    // The optional steps too: without newFields a question an answer reveals (Greenhouse's race
    // after "Hispanic/Latino: No") was never filled at send time, and the form was refused.
    ...(inner.newFields ? { newFields: () => inner.newFields!() } : {}),
    ...(inner.pageScreenshots ? { pageScreenshots: () => inner.pageScreenshots!() } : {}),
  };
  return { session, pressed: () => pressed };
}

/**
 * The send path. Every material precondition is rechecked from stored state immediately
 * before the external action, the attempt is claimed atomically so two clicks or two
 * workers cannot both send, and the outcome recorded is only what the site showed. A
 * timeout or crash after sending becomes `unknown` and requires explicit reconciliation;
 * nothing here ever reports success it did not observe.
 */
export class SubmissionService {
  private readonly now: () => number;
  private readonly captureAge: number;
  private readonly createAdapter: (id: string) => ApplicationAdapter;
  private readonly createSession?: () => FormSession;
  constructor(private readonly deps: { store: SettingsStore; db: DatabaseSync; dir: string; http: HttpClient;
    now?: () => number; captureAgeMs?: number; createAdapter?: (id: string) => ApplicationAdapter; createSession?: () => FormSession; graceMs?: number; allowPrivate?: boolean;
    /** 0 (headless) stops at a puzzle; otherwise how long to wait for a person to solve it. */ challengeWaitMs?: number;
    /** How long to wait for an emailed code (default CODE_WAIT_MS); it is entered in the app, so headless is fine. */ codeWaitMs?: number;
    /** The code inbox's settings, read at each send (null: none set up); `findCode` is a test seam. */
    codeInbox?: () => InboxConfig | null; findCode?: typeof findInboxCode; inboxPollMs?: number }) {
    this.now = deps.now ?? Date.now;
    this.captureAge = deps.captureAgeMs ?? MAX_CAPTURE_AGE_MS;
    this.createAdapter = deps.createAdapter ?? (id => createApplicationAdapter(id));
    this.createSession = deps.createSession;
    this.graceMs = deps.graceMs ?? SUBMISSION_GRACE_MS;
  }
  private readonly graceMs: number;

  async submit(attemptId: string, input: { actor: string }): Promise<SubmitResult> {
    const db = this.deps.db;
    this.sweepStale();
    const attempt = db.prepare("SELECT * FROM application_attempts WHERE id=?").get(attemptId) as Record<string, unknown> | undefined;
    if (!attempt) throw new AppError("attempt_missing", "Application attempt not found", 404);
    const applicationId = String(attempt["application_id"]);
    const application = db.prepare("SELECT * FROM applications WHERE id=?").get(applicationId) as Record<string, unknown>;
    const manifest = JSON.parse(String(attempt["manifest_json"])) as Record<string, unknown>;
    const formUrl = String(manifest["formUrl"] ?? "");
    const adapter = this.createAdapter(String(attempt["adapter_id"]));

    // 1. Every gate is rechecked now, not when the attempt was prepared or approved.
    const blocked = this.#gates(attempt, applicationId, formUrl, adapter, db);
    if (blocked) { this.#recordRefusal(attemptId, applicationId, blocked, input.actor); return { attemptId, state: String(attempt["state"]), outcome: null, receiptHash: null, externalId: null, blocked }; }

    // 2. The evidence is re-verified, including freshness.
    const evidence = this.#evidence(manifest, db);
    if (evidence) { this.#recordRefusal(attemptId, applicationId, evidence, input.actor); return { attemptId, state: String(attempt["state"]), outcome: null, receiptHash: null, externalId: null, blocked: evidence }; }

    // 3. Commit the intent durably before anything leaves this machine: one winner only.
    const previousState = String(attempt["state"]);
    const time = new Date(this.now()).toISOString();
    const claimed = transaction(db, () => db.prepare("UPDATE application_attempts SET state='submitting', send_started_at=? WHERE id=? AND state IN('approved','draft')").run(time, attemptId));
    if (Number(claimed.changes) !== 1) {
      const gate: Gate = { code: "already_in_progress", detail: "This attempt is already being sent or has finished; nothing was sent twice" };
      return { attemptId, state: String((db.prepare("SELECT state FROM application_attempts WHERE id=?").get(attemptId) as Record<string, unknown>)["state"]), outcome: null, receiptHash: null, externalId: null, blocked: gate };
    }
    // This process owns the send from here until it returns: the sweep leaves it alone however
    // long it waits (an emailed code can take longer than the grace period).
    this.#sending.add(attemptId);
    try {
      return await this.#send(attemptId, applicationId, attempt, manifest, formUrl, adapter, previousState, time, input);
    } finally { this.#sending.delete(attemptId); }
  }

  /** Attempts this process is sending right now. */
  readonly #sending = new Set<string>();

  async #send(attemptId: string, applicationId: string, attempt: Record<string, unknown>, manifest: Record<string, unknown>, formUrl: string,
    adapter: ApplicationAdapter, previousState: string, time: string, input: { actor: string }): Promise<SubmitResult> {
    const db = this.deps.db;
    // A reason left by an earlier try is no longer true while this one runs; a failure writes its own.
    db.prepare("UPDATE applications SET block_reason=NULL, updated_at=? WHERE id=?").run(time, applicationId);
    event(db, "application.send_started", "application", applicationId, { attemptId, actor: input.actor, idempotencyKey: attempt["idempotency_key"] }, this.now());

    // 4. Send, then record exactly what came back.
    let result: SubmitOutcome;
    let tracked: ReturnType<typeof trackSubmit> | undefined;
    let resume: FileUpload | undefined;
    try {
      tracked = this.createSession ? trackSubmit(this.createSession(), () => {
        // Preparing the browser can take time. Recheck pause/policy/evidence at the
        // actual send boundary, while keeping this attempt's atomic claim.
        if (db.prepare("SELECT state FROM application_attempts WHERE id=?").get(attemptId)?.["state"] !== "submitting")
          throw new NothingSentError("send_claim_lost", "This send no longer owns its claim", false);
        const gate = this.#gates(attempt, applicationId, formUrl, adapter, db, true) ?? this.#evidence(manifest, db);
        if (gate) throw new NothingSentError(gate.code, gate.detail, false);
      }) : undefined;
      // The PDF the review was made with, byte for byte; an older draft uploads its text.
      const fileHash = (manifest["resumeFile"] as { hash?: string } | null | undefined)?.hash;
      const stored = fileHash ? new ResumeFiles(this.deps.db, null).get(fileHash) : null;
      if (fileHash && !stored) throw new NothingSentError("corrupt_resume", "The reviewed PDF résumé is missing; nothing was sent", false);
      resume = stored ? resumeFileUpload(this.deps.dir, stored) : resumeUpload(this.deps.db, this.deps.dir, applicationId, String(manifest["resumeTextHash"]));
      result = await adapter.submit({ attemptId, formUrl, idempotencyKey: String(attempt["idempotency_key"]),
        answers: (manifest["answers"] ?? {}) as Record<string, string>, resume }, { http: this.deps.http, allowPrivate: this.deps.allowPrivate === true, session: tracked?.session,
        challenge: this.#handoff(attemptId, applicationId, formUrl), code: this.#codeHandoff(attemptId, applicationId, formUrl) });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const code = error instanceof SourceError ? error.code : "submit_failed";
      // Once the submit control was pressed, a failure (a navigation tearing down the page, a
      // crash, a timeout reading the result) says nothing about whether the site received it.
      if (tracked?.pressed() && !(error instanceof NothingSentError)) {
        return this.#recordOutcome(attemptId, applicationId, { outcome: "unknown", detail: `The send failed after submit was pressed (${code}: ${detail})` });
      }
      // Nothing was sent, so the attempt returns to where it was, not to unknown.
      transaction(db, () => {
        const restored = db.prepare("UPDATE application_attempts SET state=?, send_started_at=NULL WHERE id=? AND state='submitting'").run(previousState, attemptId);
        if (!Number(restored.changes)) return;
        db.prepare("UPDATE applications SET state=?, block_reason=?, updated_at=? WHERE id=?").run(previousState === "approved" ? "approved" : "review_required", `${code}: ${detail}`.slice(0, 500), new Date(this.now()).toISOString(), applicationId);
      });
      event(db, "application.send_failed", "application", applicationId, { attemptId, code, detail }, this.now());
      if (code === STOPPED_BY_YOU) this.#applyYourself(attemptId, applicationId, detail);
      const currentState = String(db.prepare("SELECT state FROM application_attempts WHERE id=?").get(attemptId)!["state"]);
      return { attemptId, state: currentState, outcome: null, receiptHash: null, externalId: null, blocked: { code, detail } };
    } finally {
      this.#stopped.delete(attemptId);
      await tracked?.session.close().catch(() => undefined);
      releaseUpload(resume);
    }
    return this.#recordOutcome(attemptId, applicationId, result);
  }

  /**
   * A send you ended (the site flagged it): its approval is withdrawn and the application waits
   * for you to apply on the site yourself. Nothing prepares or sends it again by itself: it is
   * not approved, and preparing skips an application that needs you.
   */
  #applyYourself(attemptId: string, applicationId: string, detail: string): void {
    const db = this.deps.db, at = this.now(), time = new Date(at).toISOString();
    // Your reason as you gave it; an adapter that ends a send itself gives only its message.
    const why = this.#stopped.get(attemptId) ?? detail;
    transaction(db, () => {
      // From a draft (sent through the API without approval) as from an approved attempt.
      if (!Number(db.prepare("UPDATE application_attempts SET state='cancelled' WHERE id=? AND state IN('approved','draft')").run(attemptId).changes)) return;
      db.prepare("UPDATE applications SET state='needs_input', block_reason=?, updated_at=? WHERE id=?").run(`${APPLY_YOURSELF}: ${why}`.slice(0, 500), time, applicationId);
      enterStage(db, { applicationId, stage: "apply_yourself", by: "you", detail: `Not sent (${why}): apply on the site yourself, then record it here`.slice(0, 500), at });
      event(db, "application.apply_yourself", "application", applicationId, { attemptId, reason: why }, at);
    });
  }

  /** Records exactly what the send produced; an unconfirmed outcome opens reconciliation. */
  #recordOutcome(attemptId: string, applicationId: string, result: SubmitOutcome): SubmitResult {
    const db = this.deps.db;
    const state = result.outcome === "submitted" ? "submitted" : result.outcome === "rejected" ? "rejected" : "unknown";
    const textHash = result.confirmationText ? new Receipts(db, this.now).put(result.confirmationText) : null;
    // A confirmation screenshot goes in the screenshots table; one that is not a usable WebP
    // image is dropped rather than failing the record of a send that already happened.
    let imageHash: string | null = null;
    if (result.confirmationImage && isWebp(result.confirmationImage)) imageHash = new Screenshots(db, this.now).put(result.confirmationImage);
    const receiptHash = textHash;
    const finishedAt = new Date(this.now()).toISOString();
    let recorded = true;
    transaction(db, () => {
      // Only the send that holds the claim records its outcome; one already called unknown or
      // reconciled by you is never overwritten.
      const updated = db.prepare("UPDATE application_attempts SET state=?, finished_at=?, outcome_json=?, receipt_hash=?, receipt_screenshot_hash=? WHERE id=? AND state='submitting'").run(state, finishedAt,
        JSON.stringify({ outcome: result.outcome, externalId: result.externalId ?? null, detail: result.detail ?? null,
          receiptTextHash: textHash, receiptImageHash: imageHash, observedAt: finishedAt, observedBy: "service" }), receiptHash === null ? null : hashKey(receiptHash), imageHash === null ? null : screenshotKey(imageHash), attemptId);
      if (!Number(updated.changes)) { recorded = false; return; }
      db.prepare("UPDATE applications SET state=?, block_reason=NULL, state_code=NULL, state_reason=NULL, updated_at=? WHERE id=?").run(state === "submitted" ? "submitted" : "error", finishedAt, applicationId);
      const stage = state === "submitted" ? "submitted" : state === "rejected" ? "send_refused" : "outcome_unknown";
      finishStage(db, { applicationId, producedBy: "browser send", outcome: state === "unknown" ? "failed" : "done", result: `Send ${stage.replace("_", " ")}`,
        // The confirmation as the site showed it: its text and its full-page screenshot.
        resultData: { attemptId, externalId: result.externalId ?? null }, artifacts: [...(receiptHash ? [receiptArtifact(receiptHash)] : []), ...(imageHash ? [screenshotArtifact(imageHash)] : [])], at: this.now() });
      enterStage(db, { applicationId, stage, by: "browser send", detail: result.detail ?? undefined, at: this.now() });
    });
    if (!recorded) {
      const current = String((db.prepare("SELECT state FROM application_attempts WHERE id=?").get(attemptId) as Record<string, unknown>)["state"]);
      event(db, "application.outcome_not_recorded", "application", applicationId, { attemptId, observed: result.outcome, detail: result.detail ?? null, current,
        why: `A send finished as ${result.outcome} after its attempt had already become ${current}; the earlier record was kept` }, this.now());
      return { attemptId, state: current, outcome: result.outcome, receiptHash, externalId: result.externalId ?? null, blocked: null };
    }
    event(db, state === "submitted" ? "application.submitted" : state === "rejected" ? "application.rejected" : "application.submission_unknown",
      "application", applicationId, { attemptId, externalId: result.externalId ?? null, receiptHash }, this.now());
    // Anything but a confirmed send is an error that waits on you, and is logged as one.
    if (state === "rejected") enterError(db, applicationId, "send_refused", `The site refused the send${result.detail ? `: ${result.detail}` : ""}`, this.now(), { attemptId, confirmationText: result.confirmationText ?? null });
    if (state === "unknown") enterError(db, applicationId, "outcome_unknown", `Outcome unknown: ${result.detail ?? "the send could not be confirmed"}`, this.now(), { attemptId });
    if (state === "unknown") this.#openReconciliation(applicationId, attemptId, result.detail ?? "The send outcome could not be confirmed", this.deps.store.current().revision);
    return { attemptId, state, outcome: result.outcome, receiptHash, externalId: result.externalId ?? null, blocked: null };
  }

  /**
   * Operator reconciliation of an unknown outcome. It requires an explicit outcome and the
   * operator's own evidence; it is recorded as operator-reported, never as machine-observed.
   */
  reconcile(attemptId: string, input: { outcome: "submitted" | "rejected"; detail: string; externalId?: string | null; receiptText?: string; actor: string; settingsRevision: number }): SubmitResult {
    const db = this.deps.db;
    const attempt = db.prepare("SELECT * FROM application_attempts WHERE id=?").get(attemptId) as Record<string, unknown> | undefined;
    if (!attempt) throw new AppError("attempt_missing", "Application attempt not found", 404);
    if (attempt["state"] !== "unknown") throw new AppError("not_unknown", `Only an unknown outcome can be reconciled; this attempt is ${String(attempt["state"])}`, 409);
    const applicationId = String(attempt["application_id"]);
    const previous = attempt["outcome_json"] === null ? {} : JSON.parse(String(attempt["outcome_json"])) as Record<string, unknown>;
    const textHash = input.receiptText ? new Receipts(db, this.now).put(input.receiptText) : null;
    const receiptHash = textHash ?? screenshotHex(attempt["receipt_hash"]);
    const time = new Date(this.now()).toISOString();
    transaction(db, () => {
      db.prepare("UPDATE application_attempts SET state=?, finished_at=?, outcome_json=?, receipt_hash=? WHERE id=? AND state='unknown'").run(input.outcome, time,
        JSON.stringify({ ...previous, outcome: input.outcome, reconciledBy: input.actor, reconciledAt: time, detail: input.detail,
          externalId: input.externalId ?? previous["externalId"] ?? null, receiptTextHash: textHash, observedBy: "operator" }), receiptHash === null ? null : hashKey(receiptHash), attemptId);
      // Submitted ends the case; not sent fills the form again (with the selected résumé) for another send.
      const sent = input.outcome === "submitted";
      db.prepare("UPDATE applications SET state=?, state_code=NULL, state_reason=NULL, block_reason=NULL, updated_at=? WHERE id=?").run(sent ? "submitted" : "review_required", time, applicationId);
      finishStage(db, { applicationId, producedBy: input.actor === "operator" ? "you" : input.actor, outcome: "done", result: sent ? "Outcome recorded: submitted" : "Outcome recorded: not sent",
        resultData: { attemptId, detail: input.detail }, artifacts: receiptHash ? [receiptArtifact(receiptHash)] : [], at: this.now() });
      enterStage(db, { applicationId, stage: sent ? "submitted" : "ready_to_prepare", by: "you", detail: sent ? input.detail : `Not sent (${input.detail}): the form is filled again`, at: this.now() });
      // The reconciliation item is closed by this decision, not by the passage of time.
      db.prepare("UPDATE attention_items SET state='resolved', version=version+1, updated_at=? WHERE subject_type='submission-reconcile' AND subject_id=? AND state='open'").run(time, applicationId);
      event(db, "application.reconciled", "application", applicationId, { attemptId, outcome: input.outcome, actor: input.actor, receiptHash }, this.now());
    });
    this.#resolveReconcileTask(applicationId);
    return { attemptId, state: input.outcome, outcome: input.outcome, receiptHash, externalId: input.externalId ?? null, blocked: null, reconciledFrom: "unknown" };
  }

  /**
   * A crash or timeout after the intent becomes an honest `unknown`, never a retry and never
   * a success. Before each send, only attempts older than the grace period that this process
   * is not sending right now are swept (a send waiting on an emailed code can be older). At startup `interrupted: true` sweeps every `submitting`
   * attempt: this process has sent nothing yet, so any of them belongs to a process that died,
   * however recently. One jobs service per data directory is assumed.
   */
  readonly #live = new Map<string, LiveChallenge>();
  /** Why you said a waiting send was not sent, by attempt: read by the send, which then ends. */
  readonly #stopped = new Map<string, string>();
  /**
   * You say a send waiting on a puzzle was not sent (the site flagged it as spam, say): it ends
   * now rather than at the end of the wait, and the application is left for you to apply to
   * yourself, out of the automation.
   */
  notSent(applicationId: string, reason: string): { stopping: true } {
    const live = [...this.#live.values()].find(entry => entry.applicationId === applicationId);
    if (!live) throw new AppError("no_challenge", "No send for this application is waiting on a puzzle", 404);
    this.#stopped.set(live.attemptId, reason.trim() || "the site did not take it");
    return { stopping: true };
  }
  /** Sends waiting right now for a person to solve a puzzle in the browser window. */
  liveChallenges(): LiveChallenge[] { return [...this.#live.values()]; }
  #handoff(attemptId: string, applicationId: string, formUrl: string): ChallengeHandoff {
    const waitMs = this.deps.challengeWaitMs ?? 0;
    return {
      waitMs,
      waiting: () => {
        const job = this.deps.db.prepare("SELECT j.company,j.title FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?").get(applicationId) as Record<string, unknown> | undefined;
        this.#live.set(attemptId, { applicationId, attemptId, company: String(job?.["company"] ?? ""), title: String(job?.["title"] ?? ""), formUrl,
          since: new Date(this.now()).toISOString(), until: new Date(this.now() + waitMs).toISOString() });
        event(this.deps.db, "application.challenge_waiting", "application", applicationId, { attemptId, waitMs }, this.now());
      },
      stopped: () => this.#stopped.get(attemptId) ?? null,
      done: solved => {
        if (!this.#live.delete(attemptId)) return;
        event(this.deps.db, "application.challenge_done", "application", applicationId, { attemptId, solved }, this.now());
      },
    };
  }

  readonly #codes = new Map<string, LiveCode & { resolve: ((code: string | null) => void) | null }>();
  /** Sends waiting right now for a code the site emailed you. */
  liveCodes(): LiveCode[] { return [...this.#codes.values()].filter(entry => entry.resolve).map(({ resolve: _resolve, ...entry }) => entry); }
  /** Your code for a waiting send: typed into the page by the send, never stored. */
  enterCode(applicationId: string, code: string): { accepted: true } {
    const entry = [...this.#codes.values()].find(candidate => candidate.applicationId === applicationId && candidate.resolve);
    if (!entry) throw new AppError("no_code_wanted", "No send for this application is waiting for a code", 404);
    const clean = code.replace(/[\s-]+/g, "");
    if (!/^[A-Za-z0-9]{4,12}$/.test(clean)) throw new AppError("invalid_code", "The code should be the letters and digits from the email", 400);
    const resolve = entry.resolve!;
    entry.resolve = null;
    event(this.deps.db, "application.code_entered", "application", applicationId, { attemptId: entry.attemptId }, this.now());
    resolve(clean);
    return { accepted: true };
  }
  #codeHandoff(attemptId: string, applicationId: string, formUrl: string): CodeHandoff {
    const waitMs = this.deps.codeWaitMs ?? CODE_WAIT_MS;
    // Codes already typed: a refused one is never read from the inbox again.
    const tried: string[] = [];
    let firstAsked: number | null = null;
    return {
      waitMs,
      ask: error => new Promise(resolve => {
        const job = this.deps.db.prepare("SELECT j.company,j.title FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?").get(applicationId) as Record<string, unknown> | undefined;
        const company = String(job?.["company"] ?? "");
        firstAsked ??= this.now();
        const inbox = this.deps.codeInbox?.() ?? null;
        let poll: ReturnType<typeof setTimeout> | null = null;
        const timer = setTimeout(() => { const entry = this.#codes.get(attemptId); if (entry?.resolve) { entry.resolve = null; if (poll) clearTimeout(poll); resolve(null); } }, waitMs);
        const entry: LiveCode & { resolve: ((code: string | null) => void) | null } = { applicationId, attemptId, company, title: String(job?.["title"] ?? ""), formUrl, error,
          since: new Date(this.now()).toISOString(), until: new Date(this.now() + waitMs).toISOString(), inbox: { reading: inbox !== null, error: null },
          resolve: code => { clearTimeout(timer); if (poll) clearTimeout(poll); if (code) tried.push(code); resolve(code); } };
        this.#codes.set(attemptId, entry);
        event(this.deps.db, "application.code_waiting", "application", applicationId, { attemptId, waitMs, retry: error !== null, inbox: inbox !== null }, this.now());
        // The code inbox is read alongside: whichever comes first, it or you, is typed in.
        if (inbox) {
          const find = this.deps.findCode ?? findInboxCode;
          // From a minute before the code was first asked for: the email follows the press, and clocks differ.
          const since = new Date(firstAsked - 60_000);
          const look = async (): Promise<void> => {
            if (!entry.resolve) return;
            try {
              const found = await find(inbox, { since, company, exclude: tried });
              entry.inbox.error = null;
              if (found && entry.resolve) {
                const take = entry.resolve;
                entry.resolve = null;
                event(this.deps.db, "application.code_from_inbox", "application", applicationId, { attemptId, messageUid: found.uid, subject: found.subject.slice(0, 200) }, this.now());
                take(found.code);
                return;
              }
            } catch (problem) { entry.inbox.error = problem instanceof Error ? problem.message : String(problem); logProblem("error", "code-inbox", `Reading the code inbox failed: ${entry.inbox.error}`, { applicationId, attemptId }); }
            if (entry.resolve) poll = setTimeout(() => void look(), this.deps.inboxPollMs ?? INBOX_POLL_MS);
          };
          void look();
        }
      }),
      done: sent => {
        const entry = this.#codes.get(attemptId);
        if (!entry) return;
        entry.resolve?.(null);
        this.#codes.delete(attemptId);
        event(this.deps.db, "application.code_done", "application", applicationId, { attemptId, sent }, this.now());
      },
    };
  }

  sweepStale(options: { interrupted?: boolean } = {}): { swept: number } {
    const db = this.deps.db;
    const stale = (options.interrupted
      ? db.prepare("SELECT id,application_id,send_started_at FROM application_attempts WHERE state='submitting'").all()
      : db.prepare("SELECT id,application_id,send_started_at FROM application_attempts WHERE state='submitting' AND (send_started_at IS NULL OR send_started_at < ?)")
        .all(new Date(this.now() - this.graceMs).toISOString())) as Record<string, unknown>[];
    const revision = this.deps.store.current().revision;
    for (const row of stale.filter(candidate => !this.#sending.has(String(candidate["id"])))) {
      const attemptId = String(row["id"]), applicationId = String(row["application_id"]);
      const time = new Date(this.now()).toISOString();
      transaction(db, () => {
        db.prepare("UPDATE application_attempts SET state='unknown', finished_at=?, outcome_json=? WHERE id=? AND state='submitting'").run(time,
          JSON.stringify({ outcome: "unknown", detail: "The service stopped after the send began; the outcome is unconfirmed", interruptedAt: row["send_started_at"], observedBy: "service" }), attemptId);
        enterStage(db, { applicationId, stage: "outcome_unknown", by: "system", detail: "The service stopped after the send began", at: this.now() });
        enterError(db, applicationId, "outcome_unknown", "Outcome unknown: the service stopped after the send began", this.now(), { attemptId });
      });
      event(db, "application.submission_unknown", "application", applicationId, { attemptId, swept: true }, this.now());
      this.#openReconciliation(applicationId, attemptId, "The service stopped after the send began; confirm the outcome before another attempt", revision);
    }
    return { swept: stale.filter(candidate => !this.#sending.has(String(candidate["id"]))).length };
  }

  #gates(attempt: Record<string, unknown>, applicationId: string, formUrl: string, adapter: ApplicationAdapter, db: DatabaseSync, claimed = false): Gate | null {
    const application = db.prepare("SELECT state,selected_resume_id FROM applications WHERE id=?").get(applicationId);
    if (!application || application["state"] === "submitted" ||
        db.prepare("SELECT 1 FROM application_attempts WHERE application_id=? AND state='submitted' LIMIT 1").get(applicationId))
      return { code: "application_finished", detail: "This application already has a recorded outcome; nothing is sent again" };
    // One job listed twice must not be applied to twice: an undecided pair holds the send of both
    // listings (a pair is stored once, newer job first, so both sides are looked at), while the
    // other listing is still alive; one cancelled or excluded will never be sent, so it holds
    // nothing. Once decided the same, the application you skipped is cancelled and the other may
    // go; until that cancellation exists, neither does.
    const duplicate = db.prepare(`SELECT m.state FROM job_matches m JOIN applications a ON a.job_id IN(m.job_id,m.other_job_id)
      LEFT JOIN applications o ON o.job_id=CASE WHEN m.job_id=a.job_id THEN m.other_job_id ELSE m.job_id END
      WHERE a.id=? AND ((m.state='open' AND o.state IS NOT 'cancelled' AND o.state IS NOT 'excluded') OR (m.state='same' AND o.state IS NOT 'cancelled')) ORDER BY m.state='same' DESC LIMIT 1`).get(applicationId) as Record<string, unknown> | undefined;
    if (duplicate?.["state"] === "same") return { code: "duplicate_job", detail: "This was decided to be the same job as another application; nothing is sent" };
    if (duplicate) return { code: "possible_duplicate", detail: "This may be the same job as another application; decide on its page before sending" };
    const withdrawn = application["selected_resume_id"] ? withdrawnFromResume(db, String(application["selected_resume_id"])) : [];
    if (withdrawn.length) return { code: "resume_withdrawn", detail: `The résumé uses bullets since withdrawn from your library (${withdrawn.join(", ")}); tailor again` };
    if (application["selected_resume_id"] !== attempt["resume_id"])
      return { code: "resume_changed", detail: "The selected resume changed; prepare and review a new attempt before sending" };
    const settings = this.deps.store.current().value;
    if (!settings.enabled) return { code: "jobs_disabled", detail: "Jobs are disabled; no submission is sent" };
    if (settings.paused) return { code: "jobs_paused", detail: "Jobs are paused; no submission is sent" };
    if (settings.mode === "draft") return { code: "mode_draft_only", detail: "Draft-only mode never sends; switch to review or automatic explicitly" };
    if (!adapter.capabilities.submit) return { code: "adapter_cannot_submit", detail: `The ${adapter.id} adapter never sends; use a manual completion instead` };
    const policy: Policy | null = new Policies(db, this.now).effective(String(attempt["adapter_id"]), formUrl);
    if (!policy) return { code: "policy_missing", detail: "No site policy governs this target; review one before sending" };
    if (policy.capabilities.submit !== true) return { code: "policy_forbids_submission", detail: `Site policy revision ${policy.revision} does not permit submission` };

    const state = String(attempt["state"]);
    if (state === "unknown") return { code: "submission_unknown", detail: "Reconcile the previous unknown outcome before another attempt" };
    if (state === "submitting") return { code: "already_in_progress", detail: "This attempt is already being sent" };
    if (state !== "approved" && state !== "draft") return { code: "attempt_not_submittable", detail: `An attempt in ${state} cannot be sent` };
    // The gate that first sends must be an explicit approval, unless automatic sending is on.
    const requiresApproval = settings.mode === "review" || reviewPolicy(db, settings, applicationId, "application") === "required";
    if (state === "approved") {
      const decision = db.prepare(`SELECT subject_version,reason FROM review_decisions WHERE subject_type='application-attempt' AND subject_id=? AND decision='approve'
        ORDER BY created_at DESC LIMIT 1`).get(String(attempt["id"])) as Record<string, unknown> | undefined;
      const manifestHash = String((JSON.parse(String(attempt["manifest_json"])) as Record<string, unknown>)["manifestHash"]);
      if (!decision || String(decision["subject_version"]) !== manifestHash) return { code: "approval_missing", detail: "The recorded approval does not match this manifest" };
      // An approval made by policy is unattended sending: the site must allow that too.
      if (decision["reason"] === AUTO_REASON && policy.restrictions.autoSubmit !== true)
        return { code: "automatic_not_enabled", detail: "This attempt was auto-approved, but automatic submission is not enabled for this site; approve it yourself or enable it" };
    } else if (requiresApproval) {
      return { code: "approval_required", detail: "The submission review gate is on: approve this exact manifest before sending" };
    } else if (policy.restrictions.autoSubmit !== true) {
      return { code: "automatic_not_enabled", detail: "Automatic submission is not enabled for this site; approve or enable it explicitly" };
    }
    // Nothing newer may have been prepared, and no other attempt may be in flight.
    const latest = db.prepare("SELECT id FROM application_attempts WHERE application_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(applicationId) as Record<string, unknown>;
    if (String(latest["id"]) !== String(attempt["id"])) return { code: "superseded_attempt", detail: "A newer attempt exists for this application; review and send that one" };
    const inFlight = db.prepare("SELECT count(*) AS n FROM application_attempts WHERE application_id=? AND id<>? AND state IN('submitting','unknown')").get(applicationId, String(attempt["id"])) as Record<string, unknown>;
    if (Number(inFlight["n"]) > 0) return { code: "attempt_in_progress", detail: "Another attempt for this application is sending or unconfirmed; resolve it first" };
    const cap = policy.restrictions.maxPerDay;
    if (cap !== undefined) {
      const since = new Date(this.now() - 24 * 60 * 60 * 1000).toISOString();
      const used = db.prepare(`SELECT count(*) AS n FROM application_attempts a JOIN source_policies p ON p.id=a.policy_id
        WHERE p.scope_key=? AND a.send_started_at IS NOT NULL AND a.send_started_at >= ? AND a.state IN('submitting','submitted','unknown')`).get(policy.scopeKey, since) as Record<string, unknown>;
      if (Number(used["n"]) - (claimed ? 1 : 0) >= cap) return { code: "cap_reached", detail: `The site policy allows ${cap} submission(s) per day and that is already used` };
    }
    return null;
  }

  #evidence(manifest: Record<string, unknown>, db: DatabaseSync): Gate | null {
    const snapshot = db.prepare("SELECT captured_at,completeness,content_hash,lower(hex(screenshot_hash)) AS screenshot_hash FROM job_snapshots WHERE id=?").get(String(manifest["snapshotId"])) as Record<string, unknown> | undefined;
    if (!snapshot) return { code: "missing_evidence", detail: "The posting capture for this attempt no longer exists" };
    if (String(snapshot["completeness"]) !== "complete") return { code: "missing_evidence", detail: "The posting capture is not complete" };
    // The capture is the one that was approved: same text, same screenshot, and the stored
    // screenshot's bytes still match their hash.
    if (manifest["snapshotContentHash"] !== undefined && snapshot["content_hash"] !== manifest["snapshotContentHash"])
      return { code: "evidence_changed", detail: "The posting capture's text differs from the approved one; nothing was sent" };
    const screenshot = snapshot["screenshot_hash"] === null ? null : String(snapshot["screenshot_hash"]);
    if (manifest["snapshotScreenshotHash"] !== undefined && screenshot !== manifest["snapshotScreenshotHash"])
      return { code: "evidence_changed", detail: "The posting screenshot differs from the approved one; nothing was sent" };
    if (screenshot !== null) {
      try { if (!new Screenshots(db).get(screenshot)) return { code: "missing_evidence", detail: "The posting screenshot is missing; nothing was sent" }; }
      catch { return { code: "corrupt_evidence", detail: "The posting screenshot does not match its hash; nothing was sent" }; }
    }
    const capturedAt = Date.parse(String(snapshot["captured_at"]));
    if (!Number.isFinite(capturedAt) || this.now() - capturedAt > this.captureAge) return { code: "stale_capture", detail: "The posting capture is older than the freshness window" };
    try { new ResumeTexts(this.deps.db).read(String(manifest["resumeTextHash"])); }
    catch { return { code: "corrupt_resume", detail: "The résumé text is missing or corrupt; nothing was sent" }; }
    const fileHash = (manifest["resumeFile"] as { hash?: string } | null | undefined)?.hash;
    if (fileHash) {
      try { if (!new ResumeFiles(this.deps.db, null).get(fileHash)) return { code: "corrupt_resume", detail: "The reviewed PDF résumé is missing; nothing was sent" }; }
      catch { return { code: "corrupt_resume", detail: "The reviewed PDF résumé is corrupt; nothing was sent" }; }
    }
    return null;
  }

  #recordRefusal(attemptId: string, applicationId: string, gate: Gate, actor: string): void {
    const db = this.deps.db, time = new Date(this.now()).toISOString();
    transaction(db, () => {
      db.prepare("UPDATE applications SET block_reason=?, updated_at=? WHERE id=? AND state NOT IN('submitted','error')")
        .run(`${gate.code}: ${gate.detail}`.slice(0, 500), time, applicationId);
      event(db, "application.send_refused", "application", applicationId, { attemptId, code: gate.code, detail: gate.detail, actor }, this.now());
    });
  }

  #openReconciliation(applicationId: string, attemptId: string, detail: string, settingsRevision: number): void {
    const db = this.deps.db;
    const reviews = new Reviews(db, this.now);
    if (reviews.openItem("submission-reconcile", applicationId, attemptId)) return;
    transaction(db, () => {
      reviews.open({ applicationId, subjectType: "submission-reconcile", subjectId: applicationId, subjectVersion: attemptId,
        title: "Confirm the submission outcome", detail,
        context: { applicationId, attemptId, hint: "Check the site or your email, then record what you found. Nothing is retried automatically." }, settingsRevision });
    });
  }

  #resolveReconcileTask(applicationId: string): void {
    const db = this.deps.db;
    for (const item of db.prepare("SELECT id FROM attention_items WHERE subject_type='submission-reconcile' AND subject_id=? AND state='open'").all(applicationId))
      new Reviews(db, this.now).resolve(String(item["id"]), "Outcome recorded");
  }
}
