import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Library } from "../src/library.js";
import { Postings } from "../src/postings.js";
import { PreparationService } from "../src/preparation.js";
import { Applications } from "../src/applications.js";
import type { HttpClient } from "../src/net.js";
import { ResumeTexts, hashKey } from "../src/texts.js";

const offline: HttpClient = { async get() { throw new Error("fixture adapter must not use the network"); } };
const NOW = 1_800_000_000_000;

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-apps-"));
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
    VALUES('resume-1',?,?,?,NULL,NULL,'render','{}','[]','{}',?,?)`).run(snapshotId, profile.id, template.id, hashKey(hash), new Date(NOW).toISOString());
  const applicationId = String(store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(jobId)!.id);
  store.db.prepare("UPDATE applications SET selected_resume_id='resume-1' WHERE id=?").run(applicationId);
  const preparation = new PreparationService({ store, db: store.db, dir, http: offline, now: () => NOW });
  const applications = new Applications({ db: store.db, now: () => NOW });
  return { store, dir, postings, library, preparation, applications, applicationId, snapshotId };
}
// The fixture form requires a name and an email; the resume is supplied automatically.
const run = (id: string, answers: Record<string, string> = {}) => ({ applicationId: id, adapterId: "fixture",
  formUrl: "https://forms.example/apply", answers: { name: "Ada", email: "ada@example.test", ...answers }, settingsRevision: 1 });
const hashOf = (manifest: unknown) => String((manifest as Record<string, unknown>)["manifestHash"]);

test("a resume change invalidates an existing approval and a superseded draft cannot be approved", async t => {
  const f = fixture(t);
  const first = await f.preparation.prepare(run(f.applicationId));
  f.applications.approve(first.attemptId!, {expectedManifestHash:hashOf(first.manifest),reason:"ok",settingsRevision:1});
  assert.equal((await f.preparation.prepare(run(f.applicationId))).state,"approved");
  f.store.db.exec(`INSERT INTO resume_versions SELECT 'resume-2',job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at FROM resume_versions WHERE id='resume-1'`);
  f.applications.selectResume(f.applicationId,"resume-2");
  assert.equal(f.store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(first.attemptId!)!.state,"cancelled");
  const newer = await f.preparation.prepare(run(f.applicationId,{phone:"123"}));
  await f.preparation.prepare(run(f.applicationId,{phone:"456"}));
  assert.throws(() => f.applications.approve(newer.attemptId!,{expectedManifestHash:hashOf(newer.manifest),reason:"stale",settingsRevision:1}), /current|only a draft can be approved/, "a draft replaced by a newer fill cannot be approved");
});

test("completed and unresolved submissions cannot be reopened by preparation, approval or resume selection", async t => {
  const f = fixture(t);
  const draft = await f.preparation.prepare(run(f.applicationId));
  f.store.db.prepare("UPDATE application_attempts SET state='submitting',send_started_at=? WHERE id=?").run(new Date(NOW).toISOString(),draft.attemptId!);
  await assert.rejects(f.preparation.prepare(run(f.applicationId,{phone:"new"})), /unresolved send/);
  assert.throws(() => f.applications.selectResume(f.applicationId,"resume-1"), /unresolved send/);
  f.store.db.prepare("UPDATE application_attempts SET state='draft' WHERE id=?").run(draft.attemptId!);
  f.applications.manualCompletion(f.applicationId,{detail:"Already applied",settingsRevision:1});
  await assert.rejects(f.preparation.prepare(run(f.applicationId)), /completed/);
  assert.throws(() => f.applications.approve(draft.attemptId!,{expectedManifestHash:hashOf(draft.manifest),reason:"old",settingsRevision:1}), /draft|completed/);
  assert.equal(f.store.db.prepare("SELECT state FROM applications WHERE id=?").get(f.applicationId)!.state,"submitted");
});

test("an approval is bound to one manifest hash and only a draft can be approved", async (t) => {
  const { applications, preparation, applicationId, store } = fixture(t);
  const prepared = await preparation.prepare(run(applicationId, { name: "Ada" }));
  const manifestHash = hashOf(prepared.manifest);
  assert.throws(() => applications.approve(prepared.attemptId!, { expectedManifestHash: "a".repeat(64), reason: "stale", settingsRevision: 1 }), /no longer matches/);
  const approved = applications.approve(prepared.attemptId!, { expectedManifestHash: manifestHash, reason: "looks right", settingsRevision: 1 });
  assert.equal(approved.state, "approved");
  assert.equal(store.db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!.state, "approved");
  assert.throws(() => applications.approve(prepared.attemptId!, { expectedManifestHash: manifestHash, reason: "again", settingsRevision: 1 }), /only a draft/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM review_decisions WHERE decision='approve'").get()!.n, 1);
});

test("different answers cancel a prior approval and are shown as changes", async (t) => {
  const { applications, preparation, applicationId, store } = fixture(t);
  const first = await preparation.prepare(run(applicationId, { workAuth: "yes" }));
  applications.approve(first.attemptId!, { expectedManifestHash: hashOf(first.manifest), reason: "ok", settingsRevision: 1 });
  const changed = await preparation.prepare(run(applicationId, { workAuth: "no" }));
  assert.equal(changed.created, true);
  assert.equal(store.db.prepare("SELECT state FROM application_attempts WHERE id=?").get(first.attemptId!)!.state, "cancelled", "the stale approval can never be sent");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='application.approval_invalidated'").get()!.n, 1);
  assert.equal(store.db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!.state, "review_required", "the application is back for review");
  const pkg = applications.packageOf(applicationId);
  assert.equal((pkg.approval as Record<string, unknown>).current, false);
  const changes = pkg.changesSinceReview as { field: string }[];
  assert.deepEqual(changes.map(change => change.field), ["answers"], "exactly what changed since the review");
});

test("an operator-reported manual completion stores the receipt it was given", async (t) => {
  const { applications, applicationId, store } = fixture(t);
  const first = applications.manualCompletion(applicationId, { detail: "Submitted on the employer site", receiptText: "Reference: ABC-123", settingsRevision: 1 });
  assert.equal(first.created, true);
  assert.equal(store.db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!.state, "submitted");
  const attempt = store.db.prepare("SELECT * FROM application_attempts WHERE id=?").get(first.attemptId)!;
  assert.equal(attempt.state, "submitted");
  assert.equal(attempt.adapter_id, "manual");
  assert.equal(String(store.db.prepare("SELECT text FROM receipts WHERE hash=?").get(attempt.receipt_hash)!.text), "Reference: ABC-123");
  const receipt = JSON.parse(JSON.stringify(attempt));
  assert.ok(receipt.receipt_hash, "the receipt is recorded as evidence, not asserted");
  assert.equal(applications.manualCompletion(applicationId, { detail: "Submitted on the employer site", receiptText: "Reference: ABC-123", settingsRevision: 1 }).created, false, "the same report is never recorded twice");
});

test("choosing a resume is recorded, and one built for another posting is refused", async (t) => {
  const { applications, store, postings, library, applicationId } = fixture(t);
  store.db.prepare("UPDATE applications SET selected_resume_id=NULL WHERE id=?").run(applicationId);
  applications.selectResume(applicationId, "resume-1");
  assert.equal(store.db.prepare("SELECT selected_resume_id FROM applications WHERE id=?").get(applicationId)!.selected_resume_id, "resume-1");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='application.resume_selected'").get()!.n, 1);
  assert.throws(() => applications.selectResume(applicationId, "no-such-resume"), /Resume version not found/);

  // A resume that belongs to a different posting can never be crossed over.
  const other = postings.ingest({ adapterId: "fixture", company: "Other", title: "Other", originalUrl: "https://other.example/1", descriptionText: "Other body", provenance: "browser" });
  const otherSnapshot = postings.recordSnapshot({ jobId: other.jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Other body",
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const hash = new ResumeTexts(store.db).put("other resume");
  store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
    VALUES('resume-other',?,?,?,NULL,NULL,'render','{}','[]','{}',?,?)`).run(otherSnapshot,
    String(store.db.prepare("SELECT id FROM profile_revisions LIMIT 1").get()!.id), String(store.db.prepare("SELECT id FROM template_revisions LIMIT 1").get()!.id), hashKey(hash), new Date(NOW).toISOString());
  assert.throws(() => applications.selectResume(applicationId, "resume-other"), /different posting/);
  assert.equal(library !== undefined, true);
});

test("a handoff block is resolved with the recorded context and can continue", async (t) => {
  const { applications, preparation, applicationId, store } = fixture(t);
  const blocked = await preparation.prepare({ ...run(applicationId, { name: "Ada" }), adapterOptions: { captcha: true } });
  assert.equal(blocked.code, "captcha");
  const handoff = applications.openHandoff(applicationId);
  assert.ok(handoff, "the block left a durable handoff");
  assert.equal(handoff.adapterId, "fixture");
  assert.ok(handoff.formUrl && handoff.answers && handoff.resumeVersionId, "the handoff carries URL, answers and resume");
  applications.resolveHandoff(applicationId, { code: "captcha", note: "Solved the challenge by hand" });
  assert.equal(applications.openHandoff(applicationId), null, "the resolved handoff is closed");
  assert.equal(store.db.prepare("SELECT state FROM attention_items WHERE subject_type='application-handoff'").get()!.state, "resolved", "its inbox item is closed");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='application.handoff_resolved'").get()!.n, 1);
  assert.throws(() => applications.resolveHandoff(applicationId, { note: "again" }), /no open handoff/);
});

test("a Greenhouse posting on the company's own careers page is prepared from the board's embed form", async (t) => {
  const { store, postings } = fixture(t);
  await import("../src/adapters/greenhouse.js");
  const { preparationTarget } = await import("../src/applications-api.js");
  const time = new Date(NOW).toISOString();
  store.db.prepare(`INSERT INTO sources(id,adapter_id,source_key,config_json,enabled,created_at,updated_at) VALUES('talk-gh','greenhouse','talk',?,0,?,?)`)
    .run(JSON.stringify({ companyName: "Talk", boardId: "talkco" }), time, time);
  const { jobId } = postings.ingest({ adapterId: "greenhouse", sourceId: "talk-gh", externalId: "5739521004", company: "Talk", title: "AI Engineer",
    originalUrl: "https://www.talk.example/careers/job?gh_jid=5739521004", descriptionText: "Body", provenance: "source" });
  const applicationId = String(store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(jobId)!.id);
  assert.deepEqual(preparationTarget(store.db, applicationId, {}),
    { adapterId: "greenhouse", formUrl: "https://job-boards.greenhouse.io/embed/job_app?for=talkco&token=5739521004" });
  // "Prepare again" sends the posting's own page back with the adapter: still the embed form.
  assert.equal(preparationTarget(store.db, applicationId, { formUrl: "https://www.talk.example/careers/job?gh_jid=5739521004", adapterId: "greenhouse" }).formUrl,
    "https://job-boards.greenhouse.io/embed/job_app?for=talkco&token=5739521004");
  // A form URL given by hand is kept as it is.
  assert.equal(preparationTarget(store.db, applicationId, { formUrl: "https://www.talk.example/apply", adapterId: "greenhouse" }).formUrl, "https://www.talk.example/apply");
  // A form URL that is not a web address, with no adapter to name, is bad input (400), not a server fault.
  const loose = postings.ingest({ adapterId: "fixture", company: "Loose", title: "Engineer", originalUrl: "https://loose.example/1", descriptionText: "Body", provenance: "browser" });
  const looseId = String(store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(loose.jobId)!.id);
  assert.throws(() => preparationTarget(store.db, looseId, { formUrl: "not a url at all" }), { code: "invalid_url", status: 400 });
});
