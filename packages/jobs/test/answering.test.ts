import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { buildServer } from "../src/server.js";
import { createServices } from "../src/services.js";
import { ResumeTexts, hashKey } from "../src/texts.js";
import { QuestionBank, defaultScope } from "../src/questions.js";
import { continueAfterAnswering } from "../src/answering.js";
import { continueAnswered } from "../src/questions-api.js";
import type { AgentSpawner, SpawnerCreateRequest } from "../src/adapters/spawner.js";
import type { FormField } from "../src/adapters/application.js";

const TOKEN = "answering-fixture-token-0123456789";
const TRAP = "Did you start your first written answer below with the exact phrase we asked for?";

class RecordingSpawner implements AgentSpawner {
  readonly provider = "fake";
  readonly created: SpawnerCreateRequest[] = [];
  async create(request: SpawnerCreateRequest) { this.created.push(request); return { id: `ext-${this.created.length}` }; }
  async stop() { /* nothing to stop */ }
}
/** Saving an answer continues waiting applications in the background (jobs are enabled here). */
async function attemptOf(db: SettingsStore["db"], applicationId: string) {
  for (let i = 0; i < 200; i++) {
    const row = db.prepare("SELECT manifest_json FROM application_attempts WHERE application_id=?").get(applicationId);
    if (row) return JSON.parse(String(row["manifest_json"])) as { answers: Record<string, string> };
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error("the application was not prepared again");
}
const tokenOf = (request: SpawnerCreateRequest) => request.mcpServers![0]!.headers!["Authorization"]!.replace(/^Bearer /, "");

const FIELDS: FormField[] = [
  { name: "name", label: "Full name", type: "text", required: true },
  { name: "resume", label: "Resume", type: "file", required: true },
  { name: "why", label: "Why do you want to work here?", type: "textarea", required: true },
  { name: "trap", label: TRAP, type: "radio", required: true, options: ["Yes", "No"] },
  { name: "notice", label: "Notice period", type: "text", required: true },
];

function fixture(t: TestContext, options: { prompts?: boolean; spawner?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-answering-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  const config = { port: 7797, token: TOKEN, allowedOrigins: [] };
  const spawner = new RecordingSpawner();
  const services = createServices(config, store, dir, { now: () => 1_800_000_000_000, spawner: ({ provider }) => options.spawner === false ? null : ({ provider, instance: "test", spawner }),
    ...(options.prompts === false ? { stagePromptsDir: path.join(dir, "no-stage-prompts") } : {}) });
  const app = buildServer(config, store, dir, { services });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { library, postings } = services;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Ada" }, facts: [], suggestions: [] } });
  const template = library.addTemplate({ templateId: "base", data: { name: "Base", sections: [{ id: "summary", title: "Summary", type: "facts", factKeys: ["summary"], optional: true }] } });
  const resumeHash = hashKey(new ResumeTexts(store.db).put("Ada Lovelace. Built analytical engines."));
  const apply = (company: string, title: string) => {
    const { jobId, applicationId } = postings.ingest({ adapterId: "fixture", company, title, originalUrl: `https://jobs.example/${company}/${title}`, descriptionText: "Body", provenance: "browser" });
    const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u",
      descriptionText: "Start your first answer with the phrase 'open science'.",
      screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
    store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
      VALUES(?,?,?,?,NULL,NULL,'render','{}','[]','{}',?,?)`).run(`resume-${applicationId}`, snapshotId, profile.id, template.id, resumeHash, new Date(1_800_000_000_000).toISOString());
    store.db.prepare("UPDATE applications SET selected_resume_id=? WHERE id=?").run(`resume-${applicationId}`, applicationId);
    return applicationId;
  };
  const current = store.current();
  store.update(current.revision, { ...current.value, enabled: true, paused: false,
    spawner: { ...current.value.spawner, provider: "fake" } });
  const request = async (url: string, method: string, payload?: unknown) => {
    const response = await app.inject({ url, method, headers: { authorization: `Bearer ${TOKEN}` }, ...(payload === undefined ? {} : { payload }) });
    return { status: response.statusCode, body: response.json() };
  };
  const prepare = async (applicationId: string) => (await request(`/api/applications/${applicationId}/prepare`, "POST",
    { adapterId: "fixture", formUrl: "https://forms.example/apply", answers: { name: "Ada" }, adapterOptions: { fields: FIELDS } })).body;
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const response = await app.inject({ url: "/mcp", method: "POST", headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
    return response.json().result as { isError: boolean; structuredContent: Record<string, unknown>; content: { text: string }[] };
  };
  const bank = new QuestionBank(store.db);
  const id = (question: string) => bank.list().find(entry => entry.question === question)!.id;
  return { store, services, spawner, apply, prepare, request, call, bank, id };
}

test("a question gets its scope from its wording", () => {
  assert.equal(defaultScope(TRAP), "application");
  assert.equal(defaultScope("Please include the keyword from the job description"), "application");
  assert.equal(defaultScope("Why do you want to work here?"), "company");
  assert.equal(defaultScope("Why Hugging Face?"), "company");
  assert.equal(defaultScope("What excites you about this role?"), "application");
  assert.equal(defaultScope("Cover letter"), "application");
  assert.equal(defaultScope("Will you require sponsorship?"), "everywhere");
  assert.equal(defaultScope("Notice period"), "everywhere");
  // The pay you would want depends on the job; your current pay, a currency list or a yes/no does not.
  for (const question of ["What is your desired base salary expectation? Please specify the amount and currency.", "What is your desired bonus expectation?",
    "What is your desired total annual compensation when considering an equity award?", "What are your salary expectations?", "Desired Salary", "Expected hourly rate", "What are your compensation requirements?"])
    assert.equal(defaultScope(question, "text"), "application", question);
  assert.equal(defaultScope("Desired Salary", "select"), "everywhere", "a currency picked from a list");
  assert.equal(defaultScope("Are you comfortable with the salary range for this role?", "radio"), "everywhere");
  assert.equal(defaultScope("What forms of deferred compensation do you currently have?", "textarea"), "everywhere");
  assert.equal(defaultScope("What is your current salary?", "text"), "everywhere");
  assert.equal(defaultScope("Are you at least 18 years of age?", "text"), "everywhere");
});

test("the agent answers per-company and per-application questions first; the rest wait for you", async t => {
  const f = fixture(t);
  const first = f.apply("Hugging Face", "ML Engineer");
  const waiting = await f.prepare(first);
  assert.equal(waiting.state, "needs_input");
  assert.equal(waiting.code, "answering_questions");
  assert.ok(waiting.stageRunId);
  assert.equal(f.bank.get(f.id("Notice period"))!.scope, "everywhere");
  assert.equal(f.bank.unansweredCount(), 1, "only the notice period waits on you; the agent has the other two");
  assert.equal((await f.prepare(first)).stageRunId, waiting.stageRunId, "preparing again while it works finds the same stage");

  await f.services.engine.dispatch();
  const token = tokenOf(f.spawner.created[0]!);
  const task = await f.call(token, "get_task");
  const instructions = String(task.structuredContent["instructions"]);
  assert.match(instructions, /open science/, "the posting is in the instructions");
  assert.match(instructions, /Built analytical engines/, "and the résumé");
  assert.match(instructions, /Notice period \* — not answered/, "the whole form is shown for context");
  assert.doesNotMatch(instructions, /questionId \d+: "Notice period"/, "a question that holds everywhere is never the agent's");
  const why = f.id("Why do you want to work here?"), trap = f.id(TRAP);

  const missing = await f.call(token, "submit_answers", { answers: [{ questionId: why, answer: "Open science, because…" }] });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0]!.text, /missing questionId/);
  const notAnOption = await f.call(token, "submit_answers", { answers: [{ questionId: why, answer: "Open science, because…" }, { questionId: trap, answer: "Sure" }] });
  assert.match(notAnOption.content[0]!.text, /Choose one of/);
  const done = await f.call(token, "submit_answers", { answers: [{ questionId: why, answer: "Open science, because I build open tools." }, { questionId: trap, answer: "Yes" }] });
  assert.equal(done.isError, false, done.content[0]!.text);
  assert.equal(f.store.db.prepare("SELECT state FROM stage_runs WHERE id=?").get(waiting.stageRunId)!.state, "done");

  // The stage is done: preparing again finds the agent's answers and asks you for the rest.
  assert.deepEqual(await continueAfterAnswering(f.services), [first]);
  const handoff = f.store.db.prepare("SELECT context_json FROM attention_items WHERE application_id=? AND state='open'").get(first)!;
  assert.deepEqual(JSON.parse(String(handoff.context_json)).questionIds, [f.id("Notice period")]);
  assert.equal((await f.request(`/api/questions/${f.id("Notice period")}/answer`, "PUT", { answer: "One month" })).status, 200);
  assert.deepEqual((await attemptOf(f.store.db, first)).answers,
    { name: "Ada", why: "Open science, because I build open tools.", trap: "Yes", notice: "One month" });

  const listed = (await f.request("/api/questions", "GET")).body as { questions: { id: number; scoped: { scopeKey: string; label: string; answeredBy: string; answer: unknown }[] }[] };
  const whyEntry = listed.questions.find(question => question.id === why)!;
  assert.deepEqual(whyEntry.scoped.map(entry => [entry.scopeKey, entry.label, entry.answeredBy]), [["hugging face", "Hugging Face", "agent"]]);

  // Another role at the same company reuses the company's answer; the posting question is asked again.
  const second = f.apply("Hugging Face", "Researcher");
  const again = await f.prepare(second);
  assert.equal(again.code, "answering_questions");
  await f.services.engine.dispatch();
  const secondTask = String((await f.call(tokenOf(f.spawner.created[1]!), "get_task")).structuredContent["instructions"]);
  assert.match(secondTask, new RegExp(`questionId ${trap}:`));
  assert.doesNotMatch(secondTask, new RegExp(`questionId ${why}:`), "already answered for this company");
  assert.match(secondTask, /Why do you want to work here\? \* — answered: "Open science, because I build open tools\."/);
});

test("what the agent declines waits for you, per application, and you answer it there", async t => {
  const f = fixture(t);
  const applicationId = f.apply("Acme", "Engineer");
  f.bank.answer(f.bank.add({ question: "Notice period", answerType: "text" }).question.id, "One month");
  await f.prepare(applicationId);
  await f.services.engine.dispatch();
  const token = tokenOf(f.spawner.created[0]!);
  const why = f.id("Why do you want to work here?"), trap = f.id(TRAP);
  const done = await f.call(token, "submit_answers", { answers: [{ questionId: why, answer: "Acme makes the anvils I grew up with." }],
    declined: [{ questionId: trap, reason: "The first written answer does not start with the phrase" }] });
  assert.equal(done.isError, false, done.content[0]!.text);
  assert.equal(f.bank.unansweredCount(), 1, "the declined question counts as waiting on you");
  assert.deepEqual(await continueAfterAnswering(f.services), [applicationId]);
  assert.equal(f.store.db.prepare("SELECT block_reason FROM applications WHERE id=?").get(applicationId)!.block_reason!.toString().startsWith("unanswered_questions:"), true);
  const declined = f.bank.scopedAnswer(trap, "application", applicationId)!;
  assert.equal(declined.declined, "The first written answer does not start with the phrase");
  // Asked on the application's page, not counted in the Answers badge.
  const own = await f.request(`/api/applications/${applicationId}/questions`, "GET");
  assert.deepEqual(own.body.questions.map((question: { id: number; entry: { declined: string } }) => [question.id, question.entry.declined]), [[trap, "The first written answer does not start with the phrase"]]);
  assert.equal((await f.request("/api/questions", "GET")).body.unanswered, 0);

  const answered = await f.request(`/api/questions/${trap}/answer`, "PUT", { answer: "No", scopeKey: applicationId });
  assert.equal(answered.status, 200, JSON.stringify(answered.body));
  assert.equal(answered.body.answer.label, "Acme — Engineer");
  assert.equal(answered.body.answer.answeredBy, "you");
  assert.equal(f.bank.unansweredCount(), 0);
  assert.equal((await attemptOf(f.store.db, applicationId)).answers["trap"], "No");
  assert.deepEqual(await continueAnswered(f.services), [], "continued once, by the answer itself");
});

test("without an answering agent the scoped questions come to you, and a rescope applies on the next form", async t => {
  const f = fixture(t, { prompts: false });
  const applicationId = f.apply("Acme", "Engineer");
  const outcome = await f.prepare(applicationId);
  assert.equal(outcome.code, "unanswered_questions");
  const why = f.id("Why do you want to work here?");
  assert.match(f.bank.scopedAnswer(why, "company", "acme")!.declined!, /could not start/);
  assert.equal(f.bank.unansweredCount(), 3);

  // Answered for the company by name, in any case: it is kept under the company.
  assert.equal((await f.request(`/api/questions/${why}/answer`, "PUT", { answer: "Anvils.", scopeKey: "ACME" })).status, 200);
  assert.equal(f.bank.scopedAnswer(why, "company", "acme")!.answer, "Anvils.");
  const rescoped = await f.request(`/api/questions/${f.id(TRAP)}/scope`, "PUT", { scope: "everywhere" });
  assert.equal(rescoped.body.question.scope, "everywhere");
  assert.equal((await f.request(`/api/questions/${f.id(TRAP)}/scope`, "PUT", { scope: "planet" })).status, 400);
  assert.equal(f.bank.unansweredCount(), 2, "the trap now holds everywhere and is unanswered there; its old per-application wait no longer counts");
});

test("with no spawner to start the agent, the scoped questions come straight to you", async t => {
  const f = fixture(t, { spawner: false });
  const applicationId = f.apply("Acme", "Engineer");
  const outcome = await f.prepare(applicationId);
  assert.equal(outcome.code, "unanswered_questions");
  assert.match(f.bank.scopedAnswer(f.id("Why do you want to work here?"), "company", "acme")!.declined!, /no agent spawner/);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM stage_runs").get()!.n, 0, "no stage is left waiting for a start that never comes");
});

test("an application whose résumé was selected is prepared by itself; a failure waits for you instead of repeating", async t => {
  const f = fixture(t);
  const applicationId = f.apply("Acme", "Engineer");
  const { prepareSelected } = await import("../src/applications-api.js");
  // Not yet at the stage: nothing happens.
  assert.deepEqual(await prepareSelected(f.services), []);
  f.store.db.prepare("UPDATE applications SET current_stage='ready_to_prepare' WHERE id=?").run(applicationId);
  // Paused: nothing happens either.
  const current = f.store.current();
  f.store.update(current.revision, { ...current.value, paused: true });
  assert.deepEqual(await prepareSelected(f.services), []);
  f.store.update(f.store.current().revision, { ...f.store.current().value, paused: false });
  // The posting's site has no form adapter: the reason is recorded once and not retried.
  assert.deepEqual(await prepareSelected(f.services), []);
  const blocked = String(f.store.db.prepare("SELECT block_reason FROM applications WHERE id=?").get(applicationId)!["block_reason"]);
  assert.match(blocked, /^prepare_failed: No application adapter handles jobs\.example/);
  const events = () => Number(f.store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='application.prepare_failed'").get()!["n"]);
  assert.equal(events(), 1);
  await prepareSelected(f.services);
  assert.equal(events(), 1, "not tried again by itself");
  // Nor is one that stopped waiting on you (questions only you can answer, say).
  f.store.db.prepare("UPDATE applications SET block_reason='needs_answers: 2 questions', state='needs_input' WHERE id=?").run(applicationId);
  await prepareSelected(f.services);
  assert.equal(events(), 1);
  assert.equal(Number(f.store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='application.blocked'").get()!["n"]), 0);
});

test("a question first seen as free text takes its choices when a form lists them, instead of becoming a second question", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-bank-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  try {
    const bank = new QuestionBank(store.db);
    const first = bank.add({ question: "Please identify your race", answerType: "text" }).question;
    const again = bank.add({ question: "Please identify your race", answerType: "select", options: ["Asian", "White"] });
    assert.equal(again.created, false);
    assert.equal(again.question.id, first.id);
    assert.deepEqual([again.question.answerType, again.question.options], ["select", ["Asian", "White"]]);
    assert.equal(bank.list().filter(question => question.question === "Please identify your race").length, 1);
  } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a question rescoped while a form waits on it sends the form to be filled again", async t => {
  const f = fixture(t);
  const notice = f.bank.add({ question: "Notice period", answerType: "text" }).question.id;
  const need = { questionId: notice, scope: "everywhere" as const, scopeKey: null };
  assert.equal(f.bank.isAnswered(need), false, "waiting on an answer everywhere");
  f.bank.setScope(notice, "application");
  assert.equal(f.bank.isAnswered(need), true, "no longer answerable as recorded: filled again, where it is asked per application");
  f.bank.setScope(notice, "everywhere");
  assert.equal(f.bank.isAnswered(need), false);
  f.bank.answer(notice, "One month");
  assert.equal(f.bank.isAnswered(need), true);
});
