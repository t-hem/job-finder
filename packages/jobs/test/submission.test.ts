import { AUTO_REASON } from "../src/reviews.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { SettingsStore } from "../src/store.js";
import { Library } from "../src/library.js";
import { Postings } from "../src/postings.js";
import { PreparationService } from "../src/preparation.js";
import { Applications } from "../src/applications.js";
import { SubmissionService } from "../src/submission.js";
import { Policies } from "../src/policies.js";
import { NothingSentError, SourceError } from "../src/errors.js";
import type { findCode, InboxConfig } from "../src/inbox.js";
import { STOPPED_BY_YOU, type ApplicationAdapter, type ChallengeHandoff, type CodeHandoff, type FormSession, type SubmitOutcome } from "../src/adapters/application.js";
import type { HttpClient } from "../src/net.js";
import type { Settings } from "../src/settings.js";
import { ResumeTexts, hashKey } from "../src/texts.js";
import { drainSends, queueSend, queuedSends, WAITING_ON_SEND } from "../src/send-queue.js";
import { createServices } from "../src/services.js";
import { sendAttempt } from "../src/submission-api.js";
import { ResumeFiles } from "../src/resume-pdf.js";

const offline: HttpClient = { async get() { throw new Error("fixture adapter must not use the network"); } };
const NOW = 1_800_000_000_000;
const FORM = "https://forms.example/apply";
const ANSWERS = { name: "Ada Lovelace", email: "ada@example.test" };

/** A deterministic stand-in for a real site, so failure modes can be scripted exactly. */
class ScriptedAdapter implements ApplicationAdapter {
  readonly id = "fixture-form";
  readonly version = "1";
  readonly capabilities: ApplicationAdapter["capabilities"];
  calls = 0;
  constructor(private readonly behaviour: SubmitOutcome | (() => Promise<SubmitOutcome>), canSubmit = true) {
    this.capabilities = { prepare: true, fill: true, upload: true, submit: canSubmit, reconcile: false };
  }
  async inspect() { throw new Error("not used"); }
  async prepare() { throw new Error("not used"); }
  async submit(): Promise<SubmitOutcome> { this.calls++; return typeof this.behaviour === "function" ? await this.behaviour() : this.behaviour; }
}

function fixture(t: TestContext, options: { settings?: Partial<Settings>; adapter?: (adapter: ApplicationAdapter) => ApplicationAdapter; createSession?: () => FormSession; pdf?: boolean; codeWaitMs?: number; challengeWaitMs?: number;
  codeInbox?: () => InboxConfig | null; findCode?: typeof findCode } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-submit-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const postings = new Postings(store.db, () => NOW);
  const library = new Library(store.db, () => NOW);
  const { jobId } = postings.ingest({ adapterId: "fixture", company: "Acme", title: "Engineer", originalUrl: "https://acme.example/1", descriptionText: "Body", provenance: "browser" });
  const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Body",
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Ada" }, facts: [], suggestions: [] } });
  const template = library.addTemplate({ templateId: "base", data: { name: "Base", sections: [{ id: "summary", title: "Summary", type: "facts", factKeys: ["summary"], optional: true }] } });
  const hash = new ResumeTexts(store.db).put("resume text");
  store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
    VALUES('resume-1',?,?,?,NULL,NULL,'render',?,'[]','{}',?,?)`).run(snapshotId, profile.id, template.id, JSON.stringify({ heading: { name: "Ada Lovelace", contact: [] }, sections: [], missing: [] }), hashKey(hash), new Date(NOW).toISOString());
  const applicationId = String(store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(jobId)!.id);
  store.db.prepare("UPDATE applications SET selected_resume_id='resume-1' WHERE id=?").run(applicationId);
  const resumeFiles = options.pdf ? new ResumeFiles(store.db, async () => Buffer.from("%PDF-1.7 fixture resume"), () => NOW) : undefined;
  const preparation = new PreparationService({ store, db: store.db, dir, http: offline, now: () => NOW, resumeFiles });
  const applications = new Applications({ db: store.db, now: () => NOW });
  const policies = new Policies(store.db, () => NOW);

  const settings = (patch: Partial<Settings> = {}, overrides?: Partial<Settings>): void => {
    const current = store.current();
    store.update(current.revision, { ...current.value, enabled: true, paused: false, mode: "review", ...overrides, ...patch });
  };
  settings(undefined, options.settings);
  // An explicit relaxation: the site now permits submission.
  policies.put({ adapterId: "fixture", siteUrl: FORM, capabilities: { prepare: true, fill: true, upload: true, submit: true },
    restrictions: {}, reviewedBy: "operator" });

  const holder: { adapter: ApplicationAdapter } = { adapter: new ScriptedAdapter({ outcome: "submitted", confirmationText: "Thank you", externalId: "REF-1" }) };
  let injected: ApplicationAdapter | null = null;
  const submission = new SubmissionService({ store, db: store.db, dir, http: offline, now: () => NOW, createSession: options.createSession, codeWaitMs: options.codeWaitMs, challengeWaitMs: options.challengeWaitMs,
    codeInbox: options.codeInbox, findCode: options.findCode, inboxPollMs: 5,
    createAdapter: () => {
      if (!options.adapter) return holder.adapter;
      injected ??= options.adapter(holder.adapter);
      holder.adapter = injected;
      return injected;
    } });
  return { store, dir, postings, preparation, applications, policies, submission, applicationId, holder, settings };
}

/** Prepare and approve, which is the state every send starts from in review mode. */
async function prepared(t: TestContext, options: Parameters<typeof fixture>[1] = {}) {
  const f = fixture(t, options);
  const outcome = await f.preparation.prepare({ applicationId: f.applicationId, adapterId: "fixture", formUrl: FORM, answers: ANSWERS, settingsRevision: f.store.current().revision });
  assert.ok(outcome.state === "draft" || outcome.state === "approved", outcome.detail);
  // With the application review set to auto, preparation has already approved it.
  if (outcome.state === "draft") f.applications.approve(outcome.attemptId!, { expectedManifestHash: String((outcome.manifest as Record<string, unknown>)["manifestHash"]), reason: "reviewed", settingsRevision: f.store.current().revision });
  return { ...f, attemptId: outcome.attemptId! };
}
const adapterOf = (f: Awaited<ReturnType<typeof prepared>>) => f.holder.adapter as ScriptedAdapter;

/** Insert an attempt directly; immutability triggers forbid editing a real one to a bad state. */
function craftAttempt(f: Awaited<ReturnType<typeof prepared>>, state: string, manifest: Record<string, unknown>): string {
  const id = randomUUID(), time = new Date(NOW + 1000).toISOString();
  const policyId = String((f.store.db.prepare("SELECT id FROM source_policies WHERE scope_key=? ORDER BY revision DESC LIMIT 1").get("fixture:forms.example") as Record<string, unknown>)["id"]);
  f.store.db.prepare(`INSERT INTO application_attempts(id,application_id,idempotency_key,adapter_id,state,snapshot_id,resume_id,settings_revision,policy_id,manifest_json,preflight_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, f.applicationId, `crafted-${id}`, "fixture", state, String(manifest["snapshotId"]), "resume-1",
    f.store.current().revision, policyId, JSON.stringify(manifest), time, time);
  return id;
}
const automatic = { mode: "automatic" as const, reviews: { resume: "auto" as const, application: "auto" as const } };

test("a matching approval in review mode sends once and stores the observed receipt", async (t) => {
  const f = await prepared(t);
  const result = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(result.state, "submitted");
  assert.equal(result.externalId, "REF-1");
  assert.equal(adapterOf(f).calls, 1);
  assert.ok(result.receiptHash, "the confirmation is stored as evidence");
  assert.equal(f.store.db.prepare("SELECT state FROM applications WHERE id=?").get(f.applicationId)!.state, "submitted");
  const attempt = f.store.db.prepare("SELECT * FROM application_attempts WHERE id=?").get(f.attemptId)!;
  assert.ok(attempt.send_started_at, "the intent was committed before the send");
  assert.equal(JSON.parse(String(attempt.outcome_json)).observedBy, "service");
});

test("a possible duplicate holds an approved send until it is decided", async (t) => {
  const f = await prepared(t);
  const jobId = String(f.store.db.prepare("SELECT job_id FROM applications WHERE id=?").get(f.applicationId)!.job_id);
  const other = f.postings.ingest({ adapterId: "fixture", company: "Elsewhere", title: "Other", descriptionText: "x", provenance: "manual", originalUrl: "https://other.example/job" }).jobId;
  const time = new Date(NOW).toISOString();
  f.store.db.prepare("INSERT INTO job_matches(id,job_id,other_job_id,similarity,reasons_json,state,created_at) VALUES('m1',?,?,0.9,'[]','open',?)").run(jobId, other, time);
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).blocked?.code, "possible_duplicate");
  f.store.db.prepare("UPDATE job_matches SET state='same' WHERE id='m1'").run();
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).blocked?.code, "duplicate_job");
  f.store.db.prepare("UPDATE job_matches SET state='different' WHERE id='m1'").run();
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).state, "submitted");
  assert.equal(adapterOf(f).calls, 1, "sent once, only after the decision");
});

test("a possible duplicate holds the older listing's send too, and a decided pair lets the kept one go", async (t) => {
  const f = await prepared(t);
  const jobId = String(f.store.db.prepare("SELECT job_id FROM applications WHERE id=?").get(f.applicationId)!.job_id);
  const newer = f.postings.ingest({ adapterId: "fixture", company: "Elsewhere", title: "Other", descriptionText: "x", provenance: "manual", originalUrl: "https://other.example/job" }).jobId;
  const time = new Date(NOW).toISOString();
  // The pair is stored newer job first: the application being sent is the older side.
  f.store.db.prepare("INSERT INTO job_matches(id,job_id,other_job_id,similarity,reasons_json,state,created_at) VALUES('m2',?,?,0.9,'[]','open',?)").run(newer, jobId, time);
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).blocked?.code, "possible_duplicate", "the older listing is held as well");
  f.store.db.prepare("UPDATE job_matches SET state='same' WHERE id='m2'").run();
  const newerApplication = f.store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(newer) as { id: string };
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).blocked?.code, "duplicate_job", "neither goes until the skipped one is cancelled");
  f.store.db.prepare("UPDATE applications SET state='cancelled' WHERE id=?").run(newerApplication.id);
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).state, "submitted", "the kept listing is sent");
  assert.equal(adapterOf(f).calls, 1);
});

test("an undecided pair whose other listing was excluded or cancelled holds nothing", async (t) => {
  const f = await prepared(t);
  const jobId = String(f.store.db.prepare("SELECT job_id FROM applications WHERE id=?").get(f.applicationId)!.job_id);
  const other = f.postings.ingest({ adapterId: "fixture", company: "Elsewhere", title: "Other", descriptionText: "x", provenance: "manual", originalUrl: "https://other.example/job" });
  f.store.db.prepare("INSERT INTO job_matches(id,job_id,other_job_id,similarity,reasons_json,state,created_at) VALUES('m3',?,?,0.9,'[]','open',?)").run(other.jobId, jobId, new Date(NOW).toISOString());
  f.store.db.prepare("UPDATE applications SET state='excluded' WHERE id=?").run(other.applicationId);
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).state, "submitted", "an excluded listing is never sent, so it holds nothing");
});

test("a known rejection is recorded as a rejection, not a success", async (t) => {
  const f = await prepared(t, { adapter: () => new ScriptedAdapter({ outcome: "rejected", confirmationText: "You are not eligible in this region" }) });
  const result = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(result.state, "rejected");
  const app = f.store.db.prepare("SELECT state,state_code,state_reason FROM applications WHERE id=?").get(f.applicationId)!;
  assert.deepEqual([app.state, app.state_code], ["error", "send_refused"], "a refused send is an error that waits on you");
  assert.match(String(app.state_reason), /refused the send/);
});

test("draft-only, disabled, paused, unapproved, manual-only and forbidden policies send nothing", async (t) => {
  const cases: { name: string; options: Parameters<typeof fixture>[1]; code: string; patch?: (f: Awaited<ReturnType<typeof prepared>>) => void }[] = [
    { name: "draft-only", options: { settings: { mode: "draft" } }, code: "mode_draft_only" },
    { name: "disabled", options: {}, code: "jobs_disabled", patch: f => { const c = f.store.current(); f.store.update(c.revision, { ...c.value, enabled: false }); } },
    { name: "paused during send", options: {}, code: "jobs_paused", patch: f => { const c = f.store.current(); f.store.update(c.revision, { ...c.value, paused: true }); } },
    { name: "manual-only adapter", options: { adapter: () => new ScriptedAdapter({ outcome: "submitted" }, false) }, code: "adapter_cannot_submit" },
    { name: "policy forbids submission", options: {}, code: "policy_forbids_submission",
      patch: f => f.policies.put({ adapterId: "fixture", siteUrl: FORM, capabilities: { prepare: true, fill: true, upload: true, submit: false }, reviewedBy: "operator" }) },
    { name: "review gate without approval", options: {}, code: "approval_required",
      patch: f => { f.store.db.prepare("UPDATE application_attempts SET state='draft' WHERE id=?").run(f.attemptId); } },
  ];
  for (const item of cases) {
    const f = await prepared(t, item.options);
    item.patch?.(f);
    const result = await f.submission.submit(f.attemptId, { actor: "operator" });
    assert.equal(result.blocked?.code, item.code, `${item.name} must be refused`);
    assert.equal(result.state, item.code === "policy_forbids_submission" || item.code === "jobs_disabled" || item.code === "jobs_paused" ? "approved" : result.state);
    assert.equal(adapterOf(f).calls, 0, `${item.name} must not contact the site`);
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM application_attempts WHERE state IN('submitted','rejected','unknown')").get()!.n, 0, `${item.name} recorded no outcome`);
  }
});

test("an auto application review approves on preparation, but unattended sending still needs the site's opt-in", async (t) => {
  const f = fixture(t, { settings: { mode: "automatic", reviews: { resume: "auto" as const, application: "auto" as const } } });
  const outcome = await f.preparation.prepare({ applicationId: f.applicationId, adapterId: "fixture", formUrl: FORM, answers: ANSWERS, settingsRevision: f.store.current().revision });
  assert.equal(outcome.state, "approved", "preparation approves it at once");
  const decision = f.store.db.prepare("SELECT reason FROM review_decisions WHERE subject_type='application-attempt' AND subject_id=?").get(outcome.attemptId!)!;
  assert.equal(decision.reason, AUTO_REASON, "and records the approval as automatic");
  assert.equal((await f.submission.submit(outcome.attemptId!, { actor: "scheduler" })).blocked?.code, "automatic_not_enabled");
  f.policies.put({ adapterId: "fixture", siteUrl: FORM, capabilities: { prepare: true, fill: true, upload: true, submit: true }, restrictions: { autoSubmit: true }, reviewedBy: "operator" });
  const sent = await f.submission.submit(outcome.attemptId!, { actor: "scheduler" });
  assert.equal(sent.state, "submitted", "an explicit site opt-in permits the unattended send");
  // Required review, automatic mode: an unapproved draft is refused outright.
  const g = fixture(t, { settings: { mode: "automatic", reviews: { resume: "auto" as const, application: "required" as const } } });
  const draft = await g.preparation.prepare({ applicationId: g.applicationId, adapterId: "fixture", formUrl: FORM, answers: ANSWERS, settingsRevision: g.store.current().revision });
  assert.equal(draft.state, "draft");
  assert.equal((await g.submission.submit(draft.attemptId!, { actor: "scheduler" })).blocked?.code, "approval_required");
});

test("a double click or a second worker produces exactly one send", async (t) => {
  const f = await prepared(t);
  const [first, second] = await Promise.all([f.submission.submit(f.attemptId, { actor: "operator" }), f.submission.submit(f.attemptId, { actor: "operator" })]);
  assert.equal(adapterOf(f).calls, 1, "only one send reached the site");
  assert.equal([first, second].filter(r => r.blocked === null).length, 1);
  assert.ok([first, second].some(r => r.blocked?.code === "already_in_progress" || r.blocked?.code === "attempt_not_submittable"));
});

test("a pre-send failure returns the attempt to its previous state and can be retried", async (t) => {
  let fail = true;
  const f = await prepared(t, { adapter: () => new ScriptedAdapter(async () => {
    if (fail) { fail = false; throw new SourceError("timeout", "The form timed out before anything was sent", true); }
    return { outcome: "submitted", confirmationText: "Thank you" };
  }) });
  const failed = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(failed.blocked?.code, "timeout");
  assert.equal(failed.state, "approved", "a known pre-send failure stays approved");
  const attempt = f.store.db.prepare("SELECT * FROM application_attempts WHERE id=?").get(f.attemptId)!;
  assert.equal(attempt.state, "approved");
  assert.equal(attempt.send_started_at, null, "no send was recorded");
  const retried = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(retried.state, "submitted");
  assert.equal(adapterOf(f).calls, 2);
});

/** A browser-backed send whose session fails exactly as scripted. */
function sessionThatFails(onSubmit: () => never): FormSession {
  return {
    async open() { throw new Error("not used"); }, async fill() {}, async uploadFile() {}, async observe() { throw new Error("not used"); },
    async clickPreview() { return false; }, async submitForm() { onSubmit(); }, async screenshot() { return new Uint8Array(); }, async close() {},
  };
}
class SessionAdapter extends ScriptedAdapter {
  override async submit(_input: unknown, context?: { session?: FormSession }): Promise<SubmitOutcome> {
    this.calls++;
    await context!.session!.submitForm();
    return { outcome: "submitted", confirmationText: "Thank you" };
  }
}

test("pause changes during browser preparation prevent the actual submit press", async t => {
  let pressed = false;
  let pause!: () => void;
  class PausingAdapter extends SessionAdapter {
    override async submit(input: unknown, context?: { session?: FormSession }): Promise<SubmitOutcome> {
      pause();
      return super.submit(input, context);
    }
  }
  const f = await prepared(t, { adapter: () => new PausingAdapter({ outcome: "submitted" }),
    createSession: () => sessionThatFails(() => { pressed = true; throw new Error("should not press"); }) });
  pause = () => f.store.update(f.store.current().revision, { ...f.store.current().value, paused: true });
  const result = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(result.blocked?.code, "jobs_paused");
  assert.equal(pressed, false);
  assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "approved");
});

test("failure to construct a form session releases an unsent claim", async t => {
  const f = await prepared(t, { createSession: () => { throw new Error("browser unavailable"); } });
  const result = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(result.state, "approved");
  assert.match(result.blocked!.detail, /browser unavailable/);
  assert.equal(f.store.db.prepare("SELECT send_started_at FROM application_attempts WHERE id=?").get(f.attemptId)!.send_started_at, null);
});

test("a failure after submit was pressed is unknown, never a return to approved", async (t) => {
  const f = await prepared(t, { adapter: () => new SessionAdapter({ outcome: "submitted" }),
    createSession: () => sessionThatFails(() => { throw new Error("Execution context was destroyed, most likely because of a navigation"); }) });
  const result = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(result.state, "unknown", "the site may have received it, so it must not be re-sendable");
  assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "unknown");
  assert.equal(f.store.db.prepare("SELECT state FROM applications WHERE id=?").get(f.applicationId)!.state, "error");
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM attention_items WHERE subject_type='submission-reconcile' AND state='open'").get()!.n, 1);
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).blocked?.code, "submission_unknown");
  assert.equal(adapterOf(f).calls, 1);
});

test("a failure the session proves happened before the press returns the attempt to approved", async (t) => {
  const f = await prepared(t, { adapter: () => new SessionAdapter({ outcome: "submitted" }),
    createSession: () => sessionThatFails(() => { throw new NothingSentError("submit_control_missing", "The form has no submit control; nothing was sent", false); }) });
  const result = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(result.blocked?.code, "submit_control_missing");
  assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "approved");
});

test("an unconfirmable send is unknown and requires operator reconciliation", async (t) => {
  const f = await prepared(t, { adapter: () => new ScriptedAdapter({ outcome: "unknown", detail: "The request was accepted but no confirmation page loaded" }) });
  const result = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(result.state, "unknown");
  assert.equal(f.store.db.prepare("SELECT state FROM applications WHERE id=?").get(f.applicationId)!.state, "error");
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM attention_items WHERE subject_type='submission-reconcile' AND state='open'").get()!.n, 1);
  assert.equal(f.store.db.prepare("SELECT state FROM attention_items WHERE subject_type='submission-reconcile'").get()!.state, "open");
  // Another attempt must not be sent while the outcome is unconfirmed.
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).blocked?.code, "submission_unknown");
  assert.equal(adapterOf(f).calls, 1);
  // Reconciliation needs an explicit outcome and records it as operator-observed.
  const reconciled = f.submission.reconcile(f.attemptId, { outcome: "submitted", detail: "Found the confirmation email", receiptText: "Confirmation 42", actor: "operator", settingsRevision: f.store.current().revision });
  assert.equal(reconciled.state, "submitted");
  assert.equal(reconciled.reconciledFrom, "unknown");
  const attempt = f.store.db.prepare("SELECT * FROM application_attempts WHERE id=?").get(f.attemptId)!;
  assert.equal(JSON.parse(String(attempt.outcome_json)).observedBy, "operator", "an operator's report is never presented as machine evidence");
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM attention_items WHERE subject_type='submission-reconcile' AND state='open'").get()!.n, 0);
  assert.throws(() => f.submission.reconcile(f.attemptId, { outcome: "submitted", detail: "again", actor: "operator", settingsRevision: f.store.current().revision }), /Only an unknown outcome/);
});

test("a crash after the intent becomes unknown at startup, never a silent retry", async (t) => {
  const f = await prepared(t);
  // Simulate a service that died between committing the intent and recording an outcome.
  f.store.db.prepare("UPDATE application_attempts SET state='submitting', send_started_at=? WHERE id=?").run(new Date(NOW - 60 * 60 * 1000).toISOString(), f.attemptId);
  const swept = f.submission.sweepStale();
  assert.equal(swept.swept, 1);
  assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "unknown");
  assert.equal(f.store.db.prepare("SELECT state FROM applications WHERE id=?").get(f.applicationId)!.state, "error");
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM attention_items WHERE subject_type='submission-reconcile' AND state='open'").get()!.n, 1);
  assert.equal(adapterOf(f).calls, 0, "recovery never resends");
  assert.equal(f.submission.sweepStale().swept, 0, "a swept attempt is not swept twice");
});

test("a restart soon after a crash still sweeps the interrupted send, and a send sweeps old ones first", async (t) => {
  const f = await prepared(t);
  // The service died one minute after committing the intent and was restarted at once.
  f.store.db.prepare("UPDATE application_attempts SET state='submitting', send_started_at=? WHERE id=?").run(new Date(NOW - 60 * 1000).toISOString(), f.attemptId);
  assert.equal(f.submission.sweepStale().swept, 0, "within the grace period an ordinary sweep leaves a possibly live send alone");
  assert.equal(f.submission.sweepStale({ interrupted: true }).swept, 1, "at startup nothing is live, so it is interrupted however recent");
  assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "unknown");
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM attention_items WHERE subject_type='submission-reconcile' AND state='open'").get()!.n, 1);

  const g = await prepared(t);
  g.store.db.prepare("UPDATE application_attempts SET state='submitting', send_started_at=? WHERE id=?").run(new Date(NOW - 60 * 60 * 1000).toISOString(), g.attemptId);
  const result = await g.submission.submit(g.attemptId, { actor: "operator" });
  assert.equal(result.blocked?.code, "submission_unknown", "a stuck send is swept to unknown before the gates run, not left in progress");
  assert.equal(g.store.db.prepare("SELECT count(*) AS n FROM attention_items WHERE subject_type='submission-reconcile' AND state='open'").get()!.n, 1);
  assert.equal(adapterOf(g).calls, 0);
});

test("missing evidence, a corrupt resume and a superseded attempt block the send", async (t) => {
  const missing = await prepared(t, { settings: automatic });
  missing.policies.put({ adapterId: "fixture", siteUrl: FORM, capabilities: { prepare: true, fill: true, upload: true, submit: true }, restrictions: { autoSubmit: true }, reviewedBy: "operator" });
  // A capture that exists but is not complete is still missing evidence.
  const jobId = String((missing.store.db.prepare("SELECT job_id FROM applications WHERE id=?").get(missing.applicationId) as Record<string, unknown>)["job_id"]);
  const partial = missing.postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Body text with a partial capture",
    captureVersion: "browser:1", capture: {}, completeness: "partial", failureDetail: "no screenshot evidence" }).snapshotId;
  const incomplete = craftAttempt(missing, "draft", { manifestHash: "a".repeat(64), formUrl: FORM, snapshotId: partial, resumeTextHash: "b".repeat(64), answers: ANSWERS });
  assert.equal((await missing.submission.submit(incomplete, { actor: "scheduler" })).blocked?.code, "missing_evidence");
  assert.equal(adapterOf(missing).calls, 0);

  const corrupt = await prepared(t, { settings: automatic });
  corrupt.policies.put({ adapterId: "fixture", siteUrl: FORM, capabilities: { prepare: true, fill: true, upload: true, submit: true }, restrictions: { autoSubmit: true }, reviewedBy: "operator" });
  const snapshotId = String((corrupt.store.db.prepare("SELECT id FROM job_snapshots WHERE job_id=(SELECT job_id FROM applications WHERE id=?) LIMIT 1").get(corrupt.applicationId) as Record<string, unknown>)["id"]);
  const gone = craftAttempt(corrupt, "draft", { manifestHash: "a".repeat(64), formUrl: FORM, snapshotId, resumeTextHash: "c".repeat(64), answers: ANSWERS });
  assert.equal((await corrupt.submission.submit(gone, { actor: "scheduler" })).blocked?.code, "corrupt_resume");
  assert.equal(adapterOf(corrupt).calls, 0);

  // The approved screenshot: a different one, or stored bytes that no longer match their hash.
  const shot = String((corrupt.store.db.prepare("SELECT lower(hex(screenshot_hash)) AS h FROM job_snapshots WHERE id=?").get(snapshotId) as Record<string, unknown>)["h"]);
  const resumeTextHash = String((corrupt.store.db.prepare("SELECT lower(hex(text_hash)) AS h FROM resume_versions LIMIT 1").get() as Record<string, unknown>)["h"]);
  const swapped = craftAttempt(corrupt, "draft", { manifestHash: "d".repeat(64), formUrl: FORM, snapshotId, resumeTextHash, snapshotScreenshotHash: "e".repeat(64), answers: ANSWERS });
  assert.equal((await corrupt.submission.submit(swapped, { actor: "scheduler" })).blocked?.code, "evidence_changed");
  // Bit rot or a hand edit: the table itself refuses updates, so the test lifts that guard.
  corrupt.store.db.exec("DROP TRIGGER IF EXISTS screenshots_immutable_update");
  corrupt.store.db.prepare("UPDATE screenshots SET image=? WHERE hash=?").run(Buffer.from("RIFF\0\0\0\0WEBPtampered"), Buffer.from(shot, "hex"));
  const tampered = craftAttempt(corrupt, "draft", { manifestHash: "f".repeat(64), formUrl: FORM, snapshotId, resumeTextHash, snapshotScreenshotHash: shot, answers: ANSWERS });
  assert.equal((await corrupt.submission.submit(tampered, { actor: "scheduler" })).blocked?.code, "corrupt_evidence");
  assert.equal(adapterOf(corrupt).calls, 0);

  const stale = fixture(t, {});
  const staleService = new SubmissionService({ store: stale.store, db: stale.store.db, dir: stale.dir, http: offline, now: () => NOW, captureAgeMs: -1, createAdapter: () => stale.holder.adapter });
  const staleOutcome = await stale.preparation.prepare({ applicationId: stale.applicationId, adapterId: "fixture", formUrl: FORM, answers: ANSWERS, settingsRevision: stale.store.current().revision });
  stale.applications.approve(staleOutcome.attemptId!, { expectedManifestHash: String((staleOutcome.manifest as Record<string, unknown>)["manifestHash"]), reason: "ok", settingsRevision: stale.store.current().revision });
  assert.equal((await staleService.submit(staleOutcome.attemptId!, { actor: "operator" })).blocked?.code, "stale_capture");

  const superseded = await prepared(t);
  await superseded.preparation.prepare({ applicationId: superseded.applicationId, adapterId: "fixture", formUrl: FORM, answers: { ...ANSWERS, phone: "555" }, settingsRevision: superseded.store.current().revision });
  assert.equal((await superseded.submission.submit(superseded.attemptId, { actor: "operator" })).blocked?.code, "attempt_not_submittable");
  assert.equal(adapterOf(superseded).calls, 0, "a cancelled approval never sends");
});

test("an approved state without a matching decision is refused, and the daily cap holds", async (t) => {
  const f = await prepared(t);
  // An approval row is required, not just an approved state.
  const undecided = craftAttempt(f, "approved", { manifestHash: "d".repeat(64), formUrl: FORM, snapshotId: String((f.store.db.prepare("SELECT snapshot_id FROM application_attempts WHERE id=?").get(f.attemptId) as Record<string, unknown>)["snapshot_id"]), resumeTextHash: "e".repeat(64), answers: ANSWERS });
  assert.equal((await f.submission.submit(undecided, { actor: "operator" })).blocked?.code, "approval_missing");
  assert.equal(adapterOf(f).calls, 0);

  const capped = await prepared(t);
  capped.policies.put({ adapterId: "fixture", siteUrl: FORM, capabilities: { prepare: true, fill: true, upload: true, submit: true }, restrictions: { maxPerDay: 1 }, reviewedBy: "operator" });
  assert.equal((await capped.submission.submit(capped.attemptId, { actor: "operator" })).state, "submitted");
  // The cap is across applications; a completed application itself cannot be reopened.
  await assert.rejects(() => capped.preparation.prepare({ applicationId: capped.applicationId, adapterId: "fixture", formUrl: FORM, answers: ANSWERS, settingsRevision: capped.store.current().revision }), /completed/);
  const postings = new Postings(capped.store.db, () => NOW);
  const next = postings.ingest({ adapterId: "fixture", company: "Acme", title: "Another Engineer", originalUrl: "https://acme.example/2", descriptionText: "Body", provenance: "browser" });
  const snapshot = postings.recordSnapshot({ jobId: next.jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Body", screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" });
  capped.store.db.prepare("INSERT INTO resume_versions SELECT 'resume-2',?,profile_revision_id,template_revision_id,NULL,NULL,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at FROM resume_versions WHERE id='resume-1'").run(snapshot.snapshotId);
  capped.applications.selectResume(next.applicationId, "resume-2");
  const second = await capped.preparation.prepare({ applicationId: next.applicationId, adapterId: "fixture", formUrl: FORM, answers: ANSWERS, settingsRevision: capped.store.current().revision });
  capped.applications.approve(second.attemptId!, { expectedManifestHash: String((second.manifest as Record<string, unknown>)["manifestHash"]), reason: "ok", settingsRevision: capped.store.current().revision });
  assert.equal((await capped.submission.submit(second.attemptId!, { actor: "operator" })).blocked?.code, "cap_reached");
});

test("the form gets the PDF résumé, and the send uploads the same bytes under its proper name", async (t) => {
  let sent: { filename: string; mimeType: string; bytes: string; hash: string } | null = null;
  const f = await prepared(t, { pdf: true, adapter: () => {
    const adapter = new ScriptedAdapter({ outcome: "submitted", confirmationText: "Thank you" });
    adapter.submit = async (input?: { resume?: import("../src/adapters/application.js").FileUpload }) => {
      const resume = input!.resume!;
      sent = { filename: resume.filename, mimeType: resume.mimeType, bytes: fs.readFileSync(resume.localPath!, "latin1"), hash: resume.hash };
      return { outcome: "submitted", confirmationText: "Thank you" };
    };
    return adapter;
  } });
  const manifest = JSON.parse(String(f.store.db.prepare("SELECT manifest_json FROM application_attempts WHERE id=?").get(f.attemptId)!.manifest_json));
  assert.equal(manifest.resumeFile.filename, "Ada-Lovelace-Resume.pdf");
  assert.deepEqual(manifest.uploads.map((upload: { filename: string; mimeType: string; hash: string }) => [upload.filename, upload.mimeType, upload.hash]),
    [["Ada-Lovelace-Resume.pdf", "application/pdf", manifest.resumeFile.hash]], "the form was given the PDF");
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).state, "submitted");
  assert.deepEqual(sent, { filename: "Ada-Lovelace-Resume.pdf", mimeType: "application/pdf", bytes: "%PDF-1.7 fixture resume", hash: manifest.resumeFile.hash });
});

/** A site that emails a code before it accepts the form: the send asks for it and types what it gets. */
class EmailCodeAdapter extends ScriptedAdapter {
  typed: (string | null)[] = [];
  override async submit(_input: unknown, context?: { code?: CodeHandoff }): Promise<SubmitOutcome> {
    this.calls++;
    const code = await context!.code!.ask(null);
    this.typed.push(code);
    context!.code!.done(code !== null);
    if (!code) throw new NothingSentError("email_code_missing", "No code was entered; nothing was sent", false);
    return { outcome: "submitted", confirmationText: "Thank you for applying" };
  }
}

test("a send waiting for an emailed code asks you for it, types what you enter, and sends", async (t) => {
  const f = await prepared(t, { adapter: () => new EmailCodeAdapter({ outcome: "submitted" }) });
  const sending = f.submission.submit(f.attemptId, { actor: "operator" });
  while (!f.submission.liveCodes().length) await new Promise(resolve => setTimeout(resolve, 5));
  const [waiting] = f.submission.liveCodes();
  assert.deepEqual([waiting!.applicationId, waiting!.company, waiting!.error], [f.applicationId, "Acme", null]);
  assert.throws(() => f.submission.enterCode(f.applicationId, "no!"), /letters and digits/);
  assert.throws(() => f.submission.enterCode("someone-else", "ABCD1234"), /No send for this application/);
  f.submission.enterCode(f.applicationId, " abcd-1234 ");
  const result = await sending;
  assert.equal(result.state, "submitted");
  assert.deepEqual((f.holder.adapter as EmailCodeAdapter).typed, ["abcd1234"]);
  assert.deepEqual(f.submission.liveCodes(), []);
  const stored = JSON.stringify(f.store.db.prepare("SELECT * FROM events WHERE subject_id=?").all(f.applicationId));
  assert.ok(stored.includes("application.code_entered") && !stored.includes("abcd1234"), "the code itself is never stored");
});

/** A puzzle no one can solve (the site flagged the application): waits until you say it was not sent. */
class FlaggedAdapter extends ScriptedAdapter {
  override async submit(_input: unknown, context?: { challenge?: ChallengeHandoff }): Promise<SubmitOutcome> {
    this.calls++;
    const handoff = context!.challenge!;
    handoff.waiting();
    for (;;) {
      const stopped = handoff.stopped?.();
      if (stopped) { handoff.done(false); throw new NothingSentError(STOPPED_BY_YOU, `You said it was not sent: ${stopped}`, false); }
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  }
}

test("a send you say was not sent ends at once, and the application waits for you to apply yourself", async (t) => {
  const f = await prepared(t, { adapter: () => new FlaggedAdapter({ outcome: "submitted" }), challengeWaitMs: 60_000 });
  queueSend(f.store.db, f.attemptId, "lazy pass", NOW);
  const draining = drainSends({ db: f.store.db, now: () => NOW }, id => f.submission.submit(id, { actor: "send job" }), new AbortController().signal);
  while (!f.submission.liveChallenges().length) await new Promise(resolve => setTimeout(resolve, 5));
  assert.throws(() => f.submission.notSent("someone-else", "flagged"), /No send for this application/);
  f.submission.notSent(f.applicationId, "flagged as spam");
  assert.equal(await draining, 1);
  const db = f.store.db;
  assert.equal(db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "cancelled", "the approval is withdrawn: nothing sends it again");
  const application = db.prepare("SELECT state,block_reason,current_stage FROM applications WHERE id=?").get(f.applicationId)!;
  assert.deepEqual([application.state, application.block_reason, application.current_stage], ["needs_input", "apply_yourself: flagged as spam", "apply_yourself"]);
  assert.deepEqual(queuedSends(db), [], "out of the send queue, not back in ready to send");
  assert.deepEqual(f.submission.liveChallenges(), []);
  assert.equal(adapterOf(f).calls, 1);
});

test("a send waiting longer than the grace period for its code is not swept, and its outcome is recorded", async (t) => {
  const f = await prepared(t, { adapter: () => new EmailCodeAdapter({ outcome: "submitted" }) });
  const sending = f.submission.submit(f.attemptId, { actor: "operator" });
  while (!f.submission.liveCodes().length) await new Promise(resolve => setTimeout(resolve, 5));
  // The code takes longer than the grace period to arrive; another send sweeps meanwhile.
  f.store.db.prepare("UPDATE application_attempts SET send_started_at=? WHERE id=?").run(new Date(NOW - 60 * 60 * 1000).toISOString(), f.attemptId);
  assert.equal(f.submission.sweepStale().swept, 0, "a send this process is running is never called interrupted");
  assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "submitting");
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM attention_items WHERE subject_type='submission-reconcile'").get()!.n, 0);
  f.submission.enterCode(f.applicationId, "ABCD1234");
  assert.equal((await sending).state, "submitted");
  assert.equal(f.submission.sweepStale().swept, 0);
});

test("a send finishing after its attempt was closed keeps the earlier record", async (t) => {
  const f = await prepared(t, { adapter: () => new EmailCodeAdapter({ outcome: "submitted" }) });
  const sending = f.submission.submit(f.attemptId, { actor: "operator" });
  while (!f.submission.liveCodes().length) await new Promise(resolve => setTimeout(resolve, 5));
  // Closed by something else while the send ran (a restart sweep in another process, say).
  f.store.db.prepare("UPDATE application_attempts SET state='unknown' WHERE id=?").run(f.attemptId);
  f.submission.enterCode(f.applicationId, "ABCD1234");
  const result = await sending;
  assert.equal(result.state, "unknown", "the earlier record is not overwritten");
  assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "unknown");
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='application.outcome_not_recorded'").get()!.n, 1);
});

test("no code within the wait means nothing was sent and the approval stands", async (t) => {
  const f = await prepared(t, { adapter: () => new EmailCodeAdapter({ outcome: "submitted" }), codeWaitMs: 20 });
  const result = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(result.blocked?.code, "email_code_missing");
  assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "approved", "nothing was sent, so it can be sent again");
  assert.deepEqual(f.submission.liveCodes(), []);
});

test("with a code inbox set up, the emailed code is read from it and the send finishes with no one there", async (t) => {
  let looks = 0;
  const f = await prepared(t, { adapter: () => new EmailCodeAdapter({ outcome: "submitted" }),
    codeInbox: () => ({ host: "imap.example.com", user: "codes@example.com", password: "secret" }),
    // The email arrives on the third look.
    findCode: async (_config, input) => { looks++; assert.equal(input.company, "Acme"); return looks < 3 ? null : { code: "INBOX123", uid: 7, receivedAt: new Date(), subject: "Security code" }; } });
  const result = await f.submission.submit(f.attemptId, { actor: "operator" });
  assert.equal(result.state, "submitted");
  assert.deepEqual((f.holder.adapter as EmailCodeAdapter).typed, ["INBOX123"]);
  const events = JSON.stringify(f.store.db.prepare("SELECT * FROM events WHERE subject_id=?").all(f.applicationId));
  assert.ok(events.includes("application.code_from_inbox") && !events.includes("INBOX123") && !events.includes("secret"));
});

test("the send's session keeps the optional steps: revealed questions are filled and the page captured whole", async (t) => {
  const used: string[] = [];
  const session: FormSession = {
    ...sessionThatFails(() => { throw new Error("unused"); }),
    async submitForm() { used.push("submit"); return { finalUrl: "u", confirmationText: "Thank you", externalId: null, result: null }; },
    async newFields() { used.push("newFields"); return []; },
    async pageScreenshots() { used.push("pageScreenshots"); return []; },
  };
  class RevealingAdapter extends ScriptedAdapter {
    override async submit(_input: unknown, context?: { session?: FormSession }): Promise<SubmitOutcome> {
      this.calls++;
      const live = context!.session!;
      assert.ok(live.newFields && live.pageScreenshots, "the tracked session offers them");
      await live.newFields();
      await live.submitForm();
      await live.pageScreenshots();
      return { outcome: "submitted", confirmationText: "Thank you" };
    }
  }
  const f = await prepared(t, { adapter: () => new RevealingAdapter({ outcome: "submitted" }), createSession: () => session });
  assert.equal((await f.submission.submit(f.attemptId, { actor: "operator" })).state, "submitted");
  assert.deepEqual(used, ["newFields", "submit", "pageScreenshots"]);
});

test("a queued send waits on the send job, which sends it once; one refused comes back to you with why", async (t) => {
  const f = await prepared(t);
  const db = f.store.db;
  const stage = () => db.prepare("SELECT current_stage, block_reason FROM applications WHERE id=?").get(f.applicationId) as Record<string, unknown>;
  queueSend(db, f.attemptId, "lazy pass", NOW);
  queueSend(db, f.attemptId, "lazy pass", NOW);
  assert.equal(stage().current_stage, WAITING_ON_SEND);
  assert.equal(db.prepare("SELECT count(*) AS n FROM stage_history WHERE application_id=? AND stage=?").get(f.applicationId, WAITING_ON_SEND)!.n, 1, "queuing twice queues once");
  assert.deepEqual(queuedSends(db).map(entry => entry.attemptId), [f.attemptId]);
  assert.equal(adapterOf(f).calls, 0, "queuing sends nothing by itself");
  const sent = await drainSends({ db, now: () => NOW }, attemptId => f.submission.submit(attemptId, { actor: "send job" }), new AbortController().signal);
  assert.equal(sent, 1);
  assert.equal(adapterOf(f).calls, 1);
  assert.equal(stage().current_stage, "submitted");
  assert.deepEqual(queuedSends(db), []);
  assert.throws(() => queueSend(db, f.attemptId, "you", NOW), /only an approved one/);

  // Paused: the gate refuses it, so it is not sent and waits on you again.
  const g = await prepared(t);
  queueSend(g.store.db, g.attemptId, "you", NOW);
  g.settings({ paused: true });
  await drainSends({ db: g.store.db, now: () => NOW }, attemptId => g.submission.submit(attemptId, { actor: "send job" }), new AbortController().signal);
  assert.equal(adapterOf(g).calls, 0);
  const back = g.store.db.prepare("SELECT stage, detail FROM stage_history WHERE application_id=? ORDER BY id DESC LIMIT 1").get(g.applicationId) as Record<string, unknown>;
  assert.equal(back.stage, "ready_to_send");
  assert.match(String(back.detail), /^Not sent: /);
  assert.deepEqual(queuedSends(g.store.db), []);
  // A stopped service starts no more sends.
  queueSend(g.store.db, g.attemptId, "you", NOW);
  const stopped = new AbortController(); stopped.abort();
  assert.equal(await drainSends({ db: g.store.db, now: () => NOW }, async () => { throw new Error("must not send"); }, stopped.signal), 0);
});

test("a form with no submit control has its posting taken again: a closed posting cancels the case, one still up is prepared again", async (t) => {
  for (const closed of [true, false]) {
    const f = await prepared(t);
    // A fresh capture that shows the posting: only the forced retake can find that it closed since.
    const jobId = String(f.store.db.prepare("SELECT job_id FROM applications WHERE id=?").get(f.applicationId)!.job_id);
    f.postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Engineer at Acme. Body of the posting.",
      screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfresh"), captureVersion: "browser:1", capture: {}, completeness: "complete" });
    let captures = 0;
    const page = closed
      ? { finalUrl: "https://job-boards.greenhouse.io/embed/job_board?for=acme&error=true", text: "The job you are looking for is no longer open. Current Job Openings" }
      : { finalUrl: "https://acme.example/1", text: "Engineer at Acme. Body of the posting, still up." };
    const capture = { async capture(url: string) { captures++; return { fetchedUrl: url, finalUrl: page.finalUrl, descriptionText: page.text, title: null, screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPagain"),
      completeness: "complete" as const, warning: null, captureJson: { method: "browser" as const, captureVersion: "1", scrolls: 0, textLength: page.text.length, screenshotBytes: 16, screenshotFormat: "webp" as const, screenshotTruncated: false } }; } };
    const services = createServices({ port: 7796, token: "send-fixture-token-0123456789", allowedOrigins: [] }, f.store, f.dir,
      { http: offline, now: () => NOW, capture: capture as never, createSession: (() => ({})) as never });
    services.submission.submit = async attemptId => ({ attemptId, state: "approved", outcome: null, receiptHash: null, externalId: null,
      blocked: { code: "submit_control_missing", detail: "The form has no submit control; nothing was sent" } });
    const result = await sendAttempt(services, f.attemptId, "send job") as Record<string, unknown>;
    const application = f.store.db.prepare("SELECT state, current_stage FROM applications WHERE id=?").get(f.applicationId) as Record<string, unknown>;
    assert.equal(captures, 1, "the posting is taken again, though its capture was fresh");
    if (closed) {
      assert.match(String(result.cancelled), /no longer|error page/);
      assert.equal(application.state, "cancelled");
      assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(f.attemptId)!.state, "cancelled");
    } else {
      assert.equal(result.requeued, true);
      assert.match(String(result.why), /no submit control/);
      assert.equal(application.current_stage, "ready_to_prepare");
    }
  }
});
