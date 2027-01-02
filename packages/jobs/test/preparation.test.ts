import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Library } from "../src/library.js";
import { Postings } from "../src/postings.js";
import { PreparationService } from "../src/preparation.js";
import { releaseUpload, resumeUpload } from "../src/evidence.js";
import { QuestionBank } from "../src/questions.js";
import { createApplicationAdapter, applicationAdapterIds, FixtureApplicationAdapter, registerApplicationAdapter, type FormField } from "../src/adapters/application.js";
import type { HttpClient } from "../src/net.js";
import { ResumeTexts, hashKey } from "../src/texts.js";

const offline: HttpClient = { async get() { throw new Error("fixture adapter must not use the network"); } };
const NOW = 1_800_000_000_000;
const uniFields: FormField[] = [
  { name: "name", label: "Name", type: "text", required: true },
  { name: "resume", label: "Resume", type: "file", required: true },
  { name: "workAuth", label: "Work authorization", type: "select", required: true, options: ["yes", "no"] },
];

function fixture(t: TestContext, options: { refreshCapture?: (applicationId: string) => Promise<{ cancelled: string } | null>; maxCaptureAgeMs?: number; withSnapshot?: boolean; withResume?: boolean; createSession?: () => import("../src/adapters/application.js").FormSession } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-prep-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const postings = new Postings(store.db, () => NOW);
  const library = new Library(store.db, () => NOW);
  const { jobId } = postings.ingest({ adapterId: "fixture", company: "Acme", title: "Engineer", originalUrl: "https://acme.example/1", descriptionText: "Body", provenance: "browser" });
  let snapshotId: string | null = null;
  if (options.withSnapshot !== false) snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u",
    descriptionText: "Body", screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Ada" }, facts: [], suggestions: [] } });
  const template = library.addTemplate({ templateId: "base", data: { name: "Base", sections: [{ id: "summary", title: "Summary", type: "facts", factKeys: ["summary"], optional: true }] } });
  const application = store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(jobId) as { id: string };
  if (options.withResume !== false && snapshotId) {
    const hash = new ResumeTexts(store.db).put("resume text");
    const resumeId = "resume-1";
    store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
      VALUES(?,?,?,?,NULL,NULL,'render','{}','[]','{}',?,?)`).run(resumeId, snapshotId, profile.id, template.id, hashKey(hash), new Date(NOW).toISOString());
    store.db.prepare("UPDATE applications SET selected_resume_id=? WHERE id=?").run(resumeId, application.id);
  }
  const preparation = new PreparationService({ store, db: store.db, dir, http: offline, now: () => NOW, maxCaptureAgeMs: options.maxCaptureAgeMs, createSession: options.createSession, refreshCapture: options.refreshCapture });
  return { store, dir, preparation, jobId, applicationId: application.id, snapshotId };
}
const run = (id: string, options: Record<string, unknown> = {}, answers: Record<string, string> = {}) =>
  ({ applicationId: id, adapterId: "fixture", adapterOptions: { fields: uniFields, ...options }, formUrl: "https://forms.example/apply", answers, settingsRevision: 1, allowPrivate: false });

test("an upload copy belongs to one browser session and is deleted after it", t => {
  const f = fixture(t);
  const texts = new ResumeTexts(f.store.db);
  const a = resumeUpload(f.store.db, f.dir, f.applicationId, texts.put("first resume"));
  const b = resumeUpload(f.store.db, f.dir, f.applicationId, texts.put("second resume"));
  assert.notEqual(a.localPath, b.localPath);
  assert.equal(fs.readFileSync(a.localPath, "utf8"), "first resume");
  assert.equal(fs.readFileSync(b.localPath, "utf8"), "second resume");
  // Two sessions with the same résumé still get separate copies, so one cleanup cannot
  // delete the file another browser is about to upload.
  const c = resumeUpload(f.store.db, f.dir, f.applicationId, texts.put("first resume"));
  assert.notEqual(path.dirname(a.localPath!), path.dirname(c.localPath!));
  releaseUpload(a);
  assert.equal(fs.existsSync(a.localPath!), false);
  assert.equal(fs.readFileSync(c.localPath!, "utf8"), "first resume");
  releaseUpload(b); releaseUpload(c);
  assert.deepEqual(fs.readdirSync(path.join(f.dir, "uploads")), []);
});

test("application adapters are a registry with an honest manual default", () => {
  assert.deepEqual(applicationAdapterIds(), ["fixture", "fixture-form", "manual"]);
  assert.equal(createApplicationAdapter("fixture").capabilities.submit, false, "step 9 never claims submission");
  assert.equal(createApplicationAdapter("manual").capabilities.prepare, false);
  assert.throws(() => createApplicationAdapter("nope"), /No application adapter/);
});

test("a clean preparation records a draft manifest and reuses it on repeat", async (t) => {
  const { store, dir, preparation, applicationId, snapshotId } = fixture(t);
  const first = await preparation.prepare(run(applicationId, {}, { name: "Ada", workAuth: "yes" }));
  assert.equal(first.state, "draft", first.detail);
  assert.ok(first.attemptId);
  const manifest = first.manifest as Record<string, unknown>;
  assert.equal(manifest["snapshotId"], snapshotId);
  assert.match(String(manifest["manifestHash"]), /^[a-f0-9]{64}$/);
  assert.equal(manifest["uploads"][0].hash, store.db.prepare("SELECT lower(hex(text_hash)) AS h FROM resume_versions WHERE id='resume-1'").get()!.h);
  assert.equal(store.db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!.state, "review_required");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!.n, 1);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM source_policies").get()!.n, 1);
  assert.deepEqual(fs.readdirSync(path.join(dir, "uploads")), [], "the upload copy is gone once the preparation is over");

  const again = await preparation.prepare(run(applicationId, {}, { name: "Ada", workAuth: "yes" }));
  assert.equal(again.created, false);
  assert.equal(again.attemptId, first.attemptId, "the same inputs never create a duplicate attempt");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!.n, 1);
});

test("concurrent identical preparations reuse one attempt, while changed inputs fence an in-flight preparation", async t => {
  const f = fixture(t);
  let release!: () => void;
  let started!: () => void;
  let entered = new Promise<void>(resolve => {started=resolve;});
  let wait = new Promise<void>(resolve => {release=resolve;});
  const id = 'delayed-preparation';
  registerApplicationAdapter(id, () => {
    const adapter = new FixtureApplicationAdapter();
    const inspect = adapter.inspect.bind(adapter);
    adapter.inspect = async url => {started();await wait;return inspect(url);};
    return adapter;
  });
  const input = {...run(f.applicationId),adapterId:id,answers:{name:"Ada",email:"ada@example.test"}};
  const one = f.preparation.prepare(input), two = f.preparation.prepare(input);
  await entered; release();
  const results = await Promise.all([one,two]);
  assert.equal(results[0].attemptId,results[1].attemptId);
  assert.equal(results.filter(result => result.created).length,1);
  entered = new Promise<void>(resolve => {started=resolve;});
  wait = new Promise<void>(resolve => {release=resolve;});
  const stale = f.preparation.prepare({...input,answers:{...input.answers,name:"Changed"}});
  await entered;
  const settings = f.store.current();
  f.store.update(settings.revision,{...settings.value,paused:false});
  release();
  await assert.rejects(stale,/changed while preparing/);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!.n,1);
});

test("missing evidence, a stale capture and a missing resume block before any fill", async (t) => {
  const noSnapshot = fixture(t, { withSnapshot: false });
  const missing = await noSnapshot.preparation.prepare(run(noSnapshot.applicationId, {}, { name: "Ada", workAuth: "yes" }));
  assert.equal(missing.code, "missing_evidence");

  const stale = fixture(t, { maxCaptureAgeMs: -1 });
  const old = await stale.preparation.prepare(run(stale.applicationId, {}, { name: "Ada", workAuth: "yes" }));
  assert.equal(old.code, "stale_capture");
  assert.equal(stale.store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!.n, 0);

  // With a way to take the posting again, a stale capture is refreshed first; a posting that is
  // gone comes back as cancelled, without an attempt.
  const asked: string[] = [];
  const gone = fixture(t, { maxCaptureAgeMs: -1, refreshCapture: async id => { asked.push(id); return { cancelled: "Job posting no longer available" }; } });
  const cancelled = await gone.preparation.prepare(run(gone.applicationId, {}, { name: "Ada", workAuth: "yes" }));
  assert.equal(cancelled.state, "cancelled");
  assert.deepEqual(asked, [gone.applicationId]);
  assert.equal(gone.store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!.n, 0);
  // Refreshed but still stale (the capture could not be replaced): it blocks as before.
  const still = fixture(t, { maxCaptureAgeMs: -1, refreshCapture: async () => null });
  assert.equal((await still.preparation.prepare(run(still.applicationId, {}, { name: "Ada", workAuth: "yes" }))).code, "stale_capture");

  // No selected resume: blocked, and still no attempt row.
  const { store, preparation, applicationId } = fixture(t);
  store.db.prepare("UPDATE applications SET selected_resume_id=NULL WHERE id=?").run(applicationId);
  assert.equal((await preparation.prepare(run(applicationId, {}, { name: "Ada", workAuth: "yes" }))).code, "missing_resume");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!.n, 0);
});

test("a required question with no answer waits for one in the bank, then fills from it", async (t) => {
  const { store, preparation, applicationId } = fixture(t);
  const outcome = await preparation.prepare(run(applicationId, {}, { name: "Ada" }));
  assert.equal(outcome.state, "needs_input");
  assert.equal(outcome.code, "unanswered_questions");
  assert.match(outcome.detail ?? "", /Work authorization/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!.n, 0, "a waiting preparation writes no attempt");
  // The form's questions are in the bank now: the one answered for this application is not
  // answered in the bank, and work authorization waits as a dropdown with its options.
  const bank = new QuestionBank(store.db);
  const waiting = bank.list().find(question => question.question === "Work authorization")!;
  assert.deepEqual([waiting.answerType, waiting.options, waiting.answer], ["select", ["yes", "no"], null]);
  assert.equal(bank.list().length, 1, "name was answered for this application, and the résumé upload is not a question");
  assert.throws(() => bank.answer(waiting.id, "maybe"), /Choose one of/);
  bank.answer(waiting.id, "yes");
  const ready = await preparation.prepare(run(applicationId, {}, { name: "Ada" }));
  assert.equal(ready.state, "draft", ready.detail);
  assert.equal((ready.manifest as { answers: Record<string, string> }).answers["workAuth"], "yes", "filled from the bank");
});

test("an answer the form cannot take blocks and never presents a partial form as ready", async (t) => {
  const { store, preparation, applicationId } = fixture(t);
  const outcome = await preparation.prepare(run(applicationId, {}, { name: "Ada", workAuth: "maybe" }));
  assert.equal(outcome.state, "blocked");
  assert.equal(outcome.code, "unsupported_required_fields");
  assert.match(outcome.detail ?? "", /workAuth/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!.n, 0, "a blocked preparation writes no attempt");
});

test("changed answers create a new attempt instead of reusing a reviewed one", async (t) => {
  const { store, preparation, applicationId } = fixture(t);
  const first = await preparation.prepare(run(applicationId, {}, { name: "Ada", workAuth: "yes" }));
  const changed = await preparation.prepare(run(applicationId, {}, { name: "Ada", workAuth: "no" }));
  assert.equal(changed.created, true);
  assert.notEqual(changed.attemptId, first.attemptId);
  assert.equal(store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(first.attemptId!)!["state"], "cancelled", "the older draft is replaced");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!.n, 2);
  assert.match(String((changed.manifest as Record<string, unknown>)["manifestHash"]), /^[a-f0-9]{64}$/);
});

test("a browser session is opened for the browser adapter and always closed", async (t) => {
  const sessions: { closed: boolean }[] = [];
  const { preparation, applicationId } = fixture(t, { createSession: () => {
    const session: import("../src/adapters/application.js").FormSession = {
      async open(url) { return { formUrl: url, finalUrl: url, pageUrl: url, captcha: false, automationForbidden: false,
        fields: [{ name: "name", label: "Name", type: "text", required: true }, { name: "resume", label: "Resume", type: "file", required: true }] }; },
      async fill() {}, async uploadFile() {}, async observe() { return { finalUrl: "u", filled: [], uploads: [] }; },
      async clickPreview() { return true; },
      async pageScreenshots() { return [1, 2].map(n => Buffer.from(`RIFF\u0000\u0000\u0000\u0000WEBPpart${n}`)); },
      async close() { (session as unknown as { closed: boolean }).closed = true; },
    } as unknown as import("../src/adapters/application.js").FormSession;
    sessions.push(session as unknown as { closed: boolean });
    return session;
  } });
  const outcome = await preparation.prepare({ ...run(applicationId, {}, { name: "Ada" }), adapterId: "fixture-form" });
  assert.equal(outcome.state, "draft", outcome.detail);
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]!.closed, true, "the browser session never outlives one preparation");
  // The filled page is kept, top to bottom, and each answer says where it came from.
  const manifest = outcome.manifest as { formScreenshots: string[]; answerSources: Record<string, { kind: string }> };
  assert.equal(manifest.formScreenshots.length, 2);
  for (const hash of manifest.formScreenshots) assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(manifest.answerSources["name"]!.kind, "given");
});

test("CAPTCHA, forbidden automation and a manual adapter produce durable inbox handoffs", async (t) => {
  for (const [options, code] of [[{ captcha: true }, "captcha"], [{ automationForbidden: true }, "forbidden_automation"]] as const) {
    const { store, preparation, applicationId } = fixture(t);
    const outcome = await preparation.prepare(run(applicationId, options, { name: "Ada", workAuth: "yes" }));
    assert.equal(outcome.state, "needs_input", code);
    assert.equal(outcome.code, code);
    assert.equal(store.db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!.state, "needs_input");
    const item = store.db.prepare("SELECT * FROM attention_items WHERE subject_type='application-handoff' AND state='open'").get()!;
    const context = JSON.parse(String(item["context_json"]));
    assert.ok(context.formUrl && context.answers && context.resumeVersionId, "the handoff carries URL, answers and resume");
  }
  const { preparation, applicationId, store } = fixture(t);
  const openHandoffs = () => store.db.prepare("SELECT count(*) AS n FROM attention_items WHERE subject_type='application-handoff' AND state='open'").get()!.n;
  const waiting = () => store.db.prepare("SELECT count(*) AS n FROM attention_items WHERE subject_type='application-handoff' AND state='open'").get()!.n;
  for (let i = 0; i < 3; i++) await preparation.prepare(run(applicationId, { captcha: true }, { name: "Ada", workAuth: "yes" }));
  assert.equal(openHandoffs(), 1, "retrying against the same CAPTCHA keeps one inbox item");
  assert.equal(waiting(), 1);
  await preparation.prepare(run(applicationId, { automationForbidden: true }, { name: "Ada", workAuth: "yes" }));
  assert.equal(openHandoffs(), 1, "a different block supersedes the older item");
  assert.equal(waiting(), 1, "and cancels the task that only waited on it");
  const manual = await preparation.prepare({ ...run(applicationId, {}, { name: "Ada" }), adapterId: "manual" });
  assert.equal(manual.code, "manual_handoff");
  assert.equal(manual.state, "needs_input");
});

test("a question an earlier answer reveals is answered from the bank; without an answer the fill waits, keeping what the page showed", async (t) => {
  // A form that asks for race only once "Hispanic/Latino" is answered "No".
  const filled: Record<string, string> = {};
  let revealed = false;
  const { store, preparation, applicationId } = fixture(t, { createSession: () => ({
    async open(url: string) { revealed = false; return { formUrl: url, finalUrl: url, pageUrl: url, captcha: false, automationForbidden: false,
      fields: [{ name: "name", label: "Name", type: "text", required: true }, { name: "hispanic", label: "Are you Hispanic/Latino?", type: "text", required: true },
        { name: "resume", label: "Resume", type: "file", required: true }] }; },
    async fill(field: string, value: string) { filled[field] = value; },
    async uploadFile() {},
    async newFields() {
      if (filled["hispanic"] === "No" && !revealed) { revealed = true; return [{ name: "race", label: "Please identify your race", type: "text", required: true }]; }
      return [];
    },
    async observe() { return { finalUrl: "u", filled: Object.entries(filled).map(([field, value]) => ({ field, value })), uploads: [] }; },
    async clickPreview() { return true; },
    async pageScreenshots() { return [Buffer.from(`RIFF\u0000\u0000\u0000\u0000WEBP${Object.keys(filled).join(",")}`)]; },
    async close() {},
  }) as unknown as import("../src/adapters/application.js").FormSession });
  const prepare = () => preparation.prepare({ ...run(applicationId, {}, { name: "Ada", hispanic: "No" }), adapterId: "fixture-form" });

  const waiting = await prepare();
  assert.equal(waiting.state, "needs_input", waiting.detail);
  assert.equal(waiting.code, "unanswered_questions");
  assert.match(waiting.detail!, /A new question appeared while filling the form \(Please identify your race\)/);
  const handoff = store.db.prepare("SELECT context_json FROM attention_items WHERE subject_type='application-handoff' AND state='open'").get()!;
  const found = JSON.parse(String(handoff["context_json"])).foundWhileFilling;
  assert.deepEqual(found.questions, ["Please identify your race"]);
  assert.equal(found.formScreenshots.length, 1, "what the page showed is kept with the handoff");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM application_attempts").get()!["n"], 0, "nothing is presented as ready");

  // Answered in the bank: the next fill answers it and the draft lists it.
  const bank = new QuestionBank(store.db);
  bank.answer(bank.list().find(question => question.question === "Please identify your race")!.id, "Two or more races");
  const ready = await prepare();
  assert.equal(ready.state, "draft", ready.detail);
  assert.equal(filled["race"], "Two or more races");
  const manifest = ready.manifest as { fields: { name: string }[]; revealedQuestions: string[]; answers: Record<string, string>; answerSources: Record<string, { kind: string }> };
  assert.ok(manifest.fields.some(field => field.name === "race"));
  assert.deepEqual(manifest.revealedQuestions, ["race"]);
  assert.equal(manifest.answers["race"], "Two or more races", "the send fills it from the approved answers");
  assert.equal(manifest.answerSources["race"]!.kind, "bank");
});

test("a form refusing an answer while filling waits on you with why; a passing failure is still thrown", async (t) => {
  const { store, preparation, applicationId } = fixture(t);
  const refuse = { code: "autocomplete_no_match", message: "\"Springfield, Illinois\" is not one of the site's suggestions for candidate-location: " };
  const outcome = await preparation.prepare(run(applicationId, { refuse }, { name: "Ada", workAuth: "yes" }));
  assert.equal(outcome.state, "blocked");
  assert.equal(outcome.code, "autocomplete_no_match");
  const row = store.db.prepare("SELECT state,block_reason FROM applications WHERE id=?").get(applicationId)!;
  assert.equal(row.state, "needs_input");
  assert.match(String(row.block_reason), /^autocomplete_no_match: "Springfield, Illinois" is not one of the site's suggestions/);
  await assert.rejects(preparation.prepare(run(applicationId, { refuse: { code: "timeout", message: "slow", retryable: true } }, { name: "Ada", workAuth: "yes" })), /slow/);
});

test("a form read before it drew (no questions) is never offered as a draft", async (t) => {
  const { store, preparation, applicationId } = fixture(t);
  const outcome = await preparation.prepare(run(applicationId, { fields: [{ name: "token", label: "", type: "hidden", required: false }] }, { name: "Ada", workAuth: "yes" }));
  assert.equal(outcome.state, "blocked");
  assert.equal(outcome.code, "form_unavailable");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM application_attempts WHERE application_id=?").get(applicationId)!["n"], 0, "no draft attempt");
});
