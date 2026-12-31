import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Postings } from "../src/postings.js";
import { Library } from "../src/library.js";
import { ResumeTexts, hashKey } from "../src/texts.js";
import { QuestionBank, normalizeQuestion } from "../src/questions.js";
import { createServices } from "../src/services.js";
import { buildServer } from "../src/server.js";
import { continueAnswered } from "../src/questions-api.js";
import type { FormField } from "../src/adapters/application.js";
import type { HttpClient } from "../src/net.js";

const NOW = 1_800_000_000_000;
const offline: HttpClient = { async get() { throw new Error("no network in this test"); } };

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-questions-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  // The server closes the store when it closes; closing it again is a no-op.
  let closed = false;
  const close = store.close.bind(store);
  store.close = () => { if (!closed) { closed = true; close(); } };
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, bank: new QuestionBank(store.db, () => NOW) };
}

test("a question is the same question whatever its punctuation, and different as a different control", (t) => {
  const { bank } = fixture(t);
  assert.equal(normalizeQuestion("  Will you require   Sponsorship?* "), "will you require sponsorship");
  const first = bank.add({ question: "Will you require sponsorship?*", answerType: "select", options: ["Yes", "No"] });
  assert.equal(first.created, true);
  assert.equal(bank.add({ question: "will you require sponsorship", answerType: "select", options: ["No", "Yes"] }).created, false, "same wording, type and options");
  assert.equal(bank.add({ question: "Will you require sponsorship?", answerType: "radio", options: ["Yes", "No"] }).created, true, "the same question as buttons is its own entry");
  assert.equal(bank.add({ question: "Will you require sponsorship?", answerType: "select", options: ["Yes", "No", "Not sure"] }).created, true, "different options are a different question");
  assert.equal(bank.unansweredCount(), 3);
  assert.throws(() => bank.add({ question: "Pick one", answerType: "radio" }), /needs its options/);
});

test("answers are checked against the question's type and options, and can be cleared", (t) => {
  const { bank } = fixture(t);
  const choice = bank.add({ question: "Country", answerType: "select", options: ["Canada", "United States"] }).question;
  assert.throws(() => bank.answer(choice.id, "Mars"), /Choose one of/);
  assert.throws(() => bank.answer(choice.id, ["Canada"]), /single answer/);
  assert.equal(bank.answer(choice.id, "Canada").answer, "Canada");
  const many = bank.add({ question: "Which languages?", answerType: "checkboxes", options: ["English", "French", "Spanish"] }).question;
  assert.throws(() => bank.answer(many.id, ["Klingon"]), /Not an option/);
  assert.deepEqual(bank.answer(many.id, ["French", "English", "French"]).answer, ["French", "English"]);
  const consent = bank.add({ question: "I agree to the privacy notice", answerType: "checkbox" }).question;
  assert.throws(() => bank.answer(consent.id, "yes"), /true/);
  bank.answer(consent.id, "true");
  const before = bank.revision();
  assert.equal(bank.answer(choice.id, null).answer, null, "clearing puts it back in the needs-an-answer list");
  assert.notEqual(bank.revision(), before, "any change to an answer changes the revision");
  assert.deepEqual(bank.list().map(question => question.id)[0], choice.id, "unanswered questions are listed first");
});

test("resolving a form adds unseen questions, fills answered ones, and lets an explicit answer win", (t) => {
  const { bank } = fixture(t);
  const fields: FormField[] = [
    { name: "first_name", label: "First Name*", type: "text", required: true },
    { name: "resume", label: "Resume", type: "file", required: true },
    { name: "token", label: "", type: "hidden", required: false },
    { name: "langs", label: "Languages", type: "checkboxes", required: false, options: ["en", "fr"] },
    { name: "cover", label: "Anything else?", type: "textarea", required: false },
  ];
  const first = bank.add({ question: "First name", answerType: "text" }).question;
  bank.answer(first.id, "Ada");
  const langs = bank.add({ question: "Languages", answerType: "checkboxes", options: ["fr", "en"] }).question;
  bank.answer(langs.id, ["en"]);
  const resolved = bank.resolve(fields, { cover: "Thanks" }, { adapterId: "fixture-form", host: "jobs.example", applicationId: null }, { applicationId: "app-0", company: "Acme" });
  assert.deepEqual(resolved.answers, { first_name: "Ada", langs: JSON.stringify(["en"]), cover: "Thanks" });
  assert.deepEqual(resolved.unanswered, [], "the textarea was answered for this application, so it is not asked");
  assert.deepEqual(resolved.added, []);
  const again = bank.resolve([{ name: "why", label: "Why us?", type: "textarea", required: true }], {}, { adapterId: "fixture-form", host: "jobs.example", applicationId: "app-1" }, { applicationId: "app-1", company: "Acme" });
  assert.equal(again.added.length, 1);
  assert.deepEqual(again.unanswered.map(entry => [entry.field, entry.required]), [["why", true]]);
  assert.deepEqual(bank.get(again.added[0]!)!.seenIn, { adapterId: "fixture-form", host: "jobs.example", applicationId: "app-1", field: "why" });
});

test("an application waiting on answers carries on by itself once they are in, and the API edits the bank", async (t) => {
  const { dir, store } = fixture(t);
  const postings = new Postings(store.db, () => NOW);
  const library = new Library(store.db, () => NOW);
  const { jobId } = postings.ingest({ adapterId: "fixture", company: "Acme", title: "Engineer", originalUrl: "https://acme.example/1", descriptionText: "Body", provenance: "browser" });
  const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Posting",
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Ada" }, facts: [], suggestions: [] } });
  const template = library.addTemplate({ templateId: "base", data: { name: "Base", sections: [{ id: "summary", title: "Summary", type: "facts", factKeys: ["summary"], optional: true }] } });
  store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
    VALUES('resume-1',?,?,?,NULL,NULL,'render','{}','[]','{}',?,?)`).run(snapshotId, profile.id, template.id, hashKey(new ResumeTexts(store.db).put("resume text")), new Date(NOW).toISOString());
  const applicationId = String(store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(jobId)!.id);
  store.db.prepare("UPDATE applications SET selected_resume_id='resume-1' WHERE id=?").run(applicationId);

  const services = createServices({ port: 7780, token: "test", allowedOrigins: [] }, store, dir, { http: offline, now: () => NOW });
  const app = buildServer({ port: 7780, token: "test", allowedOrigins: [] }, store, dir, { services });
  const headers = { authorization: "Bearer test" };
  const fields: FormField[] = [
    { name: "name", label: "Full name", type: "text", required: true },
    { name: "resume", label: "Resume", type: "file", required: true },
    { name: "sponsorship", label: "Will you require sponsorship?", type: "radio", required: true, options: ["yes", "no"] },
  ];
  const prepared = await app.inject({ url: `/api/applications/${applicationId}/prepare`, method: "POST", headers,
    payload: { adapterId: "fixture", formUrl: "https://forms.example/apply", answers: {}, adapterOptions: { fields } } });
  assert.equal(prepared.json().state, "needs_input");
  assert.equal(prepared.json().code, "unanswered_questions");
  // A second posting asking the same questions, so two applications wait on them.
  const second = postings.ingest({ adapterId: "fixture", company: "Bolt", title: "Engineer", originalUrl: "https://bolt.example/1", descriptionText: "Body", provenance: "browser" }).jobId;
  const secondSnapshot = postings.recordSnapshot({ jobId: second, purpose: "discovery", fetchedUrl: "u2", finalUrl: "u2", descriptionText: "Posting",
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
    VALUES('resume-2',?,?,?,NULL,NULL,'render','{}','[]','{}',?,?)`).run(secondSnapshot, profile.id, template.id, hashKey(new ResumeTexts(store.db).put("resume text")), new Date(NOW).toISOString());
  const secondId = String(store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(second)!.id);
  store.db.prepare("UPDATE applications SET selected_resume_id='resume-2' WHERE id=?").run(secondId);
  assert.equal((await app.inject({ url: `/api/applications/${secondId}/prepare`, method: "POST", headers,
    payload: { adapterId: "fixture", formUrl: "https://forms.example/apply", answers: {}, adapterOptions: { fields } } })).json().code, "unanswered_questions");

  const listed = (await app.inject({ url: "/api/questions", headers })).json();
  assert.equal(listed.unanswered, 2, "two questions, however many applications wait on them");
  const job = store.db.prepare("SELECT company, title FROM jobs WHERE id=?").get(jobId) as { company: string; title: string };
  const sponsorship = (listed.questions as { question: string; askedBy: unknown }[]).find(question => question.question === "Will you require sponsorship?")!;
  assert.deepEqual(sponsorship.askedBy, { applicationId, company: job.company, title: job.title }, "each question names the application that asked it, to open from the Answers page");
  const work = (await app.inject({ url: `/api/work/${applicationId}`, headers })).json();
  const waiting = work.waiting as { kind: string; reviewId?: string }[];
  assert.deepEqual(waiting.map(entry => entry.kind), ["questions"]);
  assert.equal(waiting[0]!.reviewId, undefined, "waiting on answers is not something a lazy pass can approve");

  const byQuestion = Object.fromEntries((listed.questions as { id: number; question: string }[]).map(question => [question.question, question.id]));
  const bad = await app.inject({ url: `/api/questions/${byQuestion["Will you require sponsorship?"]}/answer`, method: "PUT", headers, payload: { answer: "perhaps" } });
  assert.equal(bad.statusCode, 400);
  // Jobs are disabled and paused by default: answering does not start anything by itself.
  for (const [question, answer] of [["Full name", "Ada Lovelace"], ["Will you require sponsorship?", "no"]] as const)
    assert.equal((await app.inject({ url: `/api/questions/${byQuestion[question]}/answer`, method: "PUT", headers, payload: { answer } })).statusCode, 200);
  assert.deepEqual(await continueAnswered(services), [], "nothing carries on while jobs are disabled");

  const current = store.current();
  store.update(current.revision, { ...current.value, enabled: true, paused: false });
  // Two passes at once (the worker and a saved answer): one continues it, the other finds it done.
  const failed = () => (store.db.prepare("SELECT count(*) n FROM events WHERE kind='application.continue_failed'").get() as { n: number }).n;
  // The first pass reads both, continues one and, while preparing it, a second pass starts.
  const both = await Promise.all([continueAnswered(services), continueAnswered(services)]);
  assert.deepEqual(both.flat().sort(), [applicationId, secondId].sort(), "each continued once");
  assert.equal(failed(), 0, "the second pass does not fail on the handoff the first resolved");
  const attempt = store.db.prepare("SELECT state,manifest_json FROM application_attempts WHERE application_id=?").get(applicationId)!;
  assert.equal(attempt.state, "draft");
  assert.deepEqual(JSON.parse(String(attempt.manifest_json)).answers, { name: "Ada Lovelace", sponsorship: "no" }, "filled from the bank");
  assert.deepEqual(await continueAnswered(services), [], "the handoff is closed; nothing runs twice");

  const added = await app.inject({ url: "/api/questions", method: "POST", headers, payload: { question: "Preferred pronouns", answerType: "text", answer: "they/them" } });
  assert.equal(added.json().created, true);
  assert.equal(added.json().question.answer, "they/them");
  assert.equal((await app.inject({ url: `/api/questions/${added.json().question.id}`, method: "DELETE", headers })).statusCode, 204);
  assert.equal((await app.inject({ url: "/api/questions", headers: { host: "rebound.example:7780" } })).statusCode, 403);
  await app.close();
});
