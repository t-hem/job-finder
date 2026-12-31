import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { QuestionBank } from "../src/questions.js";
import { concept, matchOption, plainWording } from "../src/answer-match.js";
import { askAgain, suggestAnswers } from "../src/answer-suggest.js";

function bank(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-match-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, bank: new QuestionBank(store.db, () => Date.parse("2026-12-29T12:00:00Z")) };
}

test("the same question in other words is one concept; site ids and follow-up text boxes are not", () => {
  assert.equal(plainWording("A066e88a 34be 4538 a2ec d2c864de4bf5 systemfield eeoc gender"), "gender");
  assert.equal(concept("Voluntary Self-Identification: What is your Gender?", "select"), "gender");
  assert.equal(concept("Gender Identity (optional)", "select"), "gender");
  assert.equal(concept("Do you identify as transgender?", "select"), "transgender");
  assert.equal(concept("Do you consider yourself a member of the Lesbian, Gay, Bisexual, Transgender, Queer community?", "checkboxes"), null);
  assert.equal(concept("Race/Ethnicity", "checkboxes"), "race");
  assert.equal(concept("Linkedin Profile URL", "text"), "linkedin");
  assert.equal(concept("LinkedIn", "select"), null, "a URL is copied between text boxes only");
  assert.equal(concept("Will you now or in the future require visa sponsorship?", "select"), "sponsorship");
  assert.equal(concept("If you do require sponsorship, please explain", "textarea"), null, "a yes/no fact is not a text answer");
});

test("an answer becomes an option only when exactly one option is it", () => {
  assert.equal(matchOption("I am not a protected veteran", ["I identify as a protected veteran", "I AM NOT A PROTECTED VETERAN", "Decline"]), "I AM NOT A PROTECTED VETERAN");
  assert.equal(matchOption("White", ["Black or African American", "White (Not Hispanic or Latino)"]), "White (Not Hispanic or Latino)");
  assert.equal(matchOption("Male", ["Man", "Woman", "Non-binary"]), "Man");
  assert.equal(matchOption("No", ["Yes", "No, I will not require sponsorship"]), "No, I will not require sponsorship");
  assert.equal(matchOption("No", ["No, never", "No, not now"]), null, "two options could be it");
  assert.equal(matchOption("White or European", ["White", "Asian"]), null);
});

test("a form's new question is answered from the bank's answer to the same question; the source is recorded", t => {
  const { bank: questions } = bank(t);
  const gender = questions.add({ question: "Gender", answerType: "select", options: ["Male", "Female", "Decline"] }).question;
  questions.answer(gender.id, "Male");
  const phone = questions.add({ question: "Phone", answerType: "tel" }).question;
  questions.answer(phone.id, "555-0100");
  const resolution = questions.resolve([
    { name: "uuid__systemfield_eeoc_gender", label: "Gender", type: "radio", required: true, options: ["Man", "Woman", "Decline to self-identify"] },
    { name: "phone", label: "Phone Number", type: "text", required: true },
    { name: "why", label: "Why do you want to work here?", type: "textarea", required: true },
  ], {}, { adapterId: "ashby", host: "jobs.ashbyhq.com", applicationId: null }, { applicationId: "a1", company: "Acme" });
  assert.equal(resolution.answers["uuid__systemfield_eeoc_gender"], "Man");
  assert.equal(resolution.answers["phone"], "555-0100");
  assert.deepEqual(resolution.unanswered.map(need => need.field), ["why"]);
  const filled = questions.list().find(q => q.question === "Phone Number")!;
  assert.deepEqual(filled.answerSource, { by: "match", from: [phone.id] });
});

test("the model's suggestions wait on their questions, are checked against the options, and are saved as the model's", async t => {
  const { store, bank: questions } = bank(t);
  const veteran = questions.add({ question: "Are you a veteran or have you served in the military?", answerType: "select", options: ["Yes", "No military service"] }).question;
  questions.answer(veteran.id, "No military service");
  const target = questions.add({ question: "Military status", answerType: "radio", options: ["Veteran", "Active duty", "Not a veteran"] }).question;
  const unknown = questions.add({ question: "Favourite colour", answerType: "text" }).question;
  const invented = questions.add({ question: "Shoe size", answerType: "text" }).question;
  const requests: unknown[] = [];
  const reply = { answers: [
    { id: target.id, status: "answered", answer: ["Not a veteran"], from: [veteran.id], note: "No military service" },
    { id: unknown.id, status: "unsure", answer: [], from: [], note: "Not in the answers" },
    { id: invented.id, status: "answered", answer: ["10"], from: [], note: "guess" },
  ] };
  const send = (async (_url: string, init: { body: string }) => {
    requests.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const outcome = await suggestAnswers({ db: store.db, key: "test-key", send });
  assert.equal(outcome.suggested, 1);
  assert.equal(questions.get(target.id)!.suggestion!.answer, "Not a veteran");
  assert.equal(questions.get(target.id)!.answer, null, "not used until you save it");
  assert.equal(questions.get(unknown.id)!.suggestion, null);
  assert.equal(questions.get(invented.id)!.suggestion, null, "an answer from nothing in the bank is a guess");
  // Asked about once: a second pass sends nothing.
  assert.equal((await suggestAnswers({ db: store.db, key: "test-key", send })).outcome, "nothing");
  assert.equal(requests.length, 1);
  // Saving it as suggested records it as the model's; the suggestion is gone.
  const saved = questions.answer(target.id, "Not a veteran");
  assert.equal(saved.answerSource!.by, "llm");
  assert.equal(saved.suggestion, null);
  // Asking again offers the rest once more.
  assert.equal(askAgain(store.db), 2);
});

test("a type-ahead answer with a US state's two letters is also looked for with the state written out", async () => {
  const { suggestionWordings } = await import("../src/form.js");
  assert.deepEqual(suggestionWordings("Iowa City, IA"), ["iowa city, ia", "iowa city, iowa"]);
  assert.deepEqual(suggestionWordings("DePaul University"), ["depaul university"]);
});

test("lazy approve saves every suggestion unchecked; a lazy answer fills forms but is never a reference until you save it", async t => {
  const { store, bank: questions } = bank(t);
  const checked = questions.add({ question: "Will you require visa sponsorship?", answerType: "select", options: ["Yes", "No"] }).question;
  questions.answer(checked.id, "No");
  const notice = questions.add({ question: "Notice period", answerType: "select", options: ["Immediately", "2 weeks"] }).question;
  questions.suggest(notice.id, { answer: "2 weeks", model: "m", from: [checked.id], note: null, runId: "r", at: "2026-12-29T12:00:00Z" });
  const gender = questions.add({ question: "Gender", answerType: "select", options: ["Male", "Female"] }).question;
  questions.suggest(gender.id, { answer: "Male", model: "m", from: [checked.id], note: null, runId: "r", at: "2026-12-29T12:00:00Z" });

  assert.deepEqual(questions.lazyApprove().sort(), [notice.id, gender.id].sort());
  const lazy = questions.get(gender.id)!;
  assert.equal(lazy.answer, "Male", "it is the answer now: forms are filled with it");
  assert.equal(lazy.suggestion, null);
  assert.deepEqual(lazy.answerSource, { by: "llm", model: "m", from: [checked.id], savedBy: "lazy" });
  assert.equal(questions.lazyApprove().length, 0, "nothing waits any more");
  // A suggestion on a question scoped to a company is not saved: nothing would read it.
  const why = questions.add({ question: "Why us?", answerType: "text" }).question;
  assert.equal(why.scope, "company");
  questions.suggest(why.id, { answer: "Anvils", model: "m", from: [checked.id], note: null, runId: "r", at: "2026-12-29T12:00:00Z" });
  assert.deepEqual(questions.lazyApprove(), []);
  assert.equal(questions.get(why.id)!.answer, null);
  // Re-scoping a question away from everywhere drops its waiting suggestion; it could not be shown or saved.
  const city = questions.add({ question: "Preferred office", answerType: "text" }).question;
  questions.suggest(city.id, { answer: "Remote", model: "m", from: [checked.id], note: null, runId: "r", at: "2026-12-29T12:00:00Z" });
  assert.equal(questions.setScope(city.id, "company").suggestion, null);

  // Not copied to the same question asked elsewhere.
  const resolution = questions.resolve([{ name: "g", label: "What is your gender?", type: "radio", required: true, options: ["Male", "Female"] }],
    {}, { adapterId: "ashby", host: "jobs.ashbyhq.com", applicationId: null }, { applicationId: "a1", company: "Acme" });
  assert.deepEqual(resolution.unanswered.map(need => need.field), ["g"], "a lazy answer is not matched onto another question");

  // Not shown to the model as an answer it may use, and not accepted as a source.
  const other = resolution.unanswered[0]!.questionId;
  const requests: { messages: { content: string }[] }[] = [];
  const send = (async (_url: string, init: { body: string }) => {
    requests.push(JSON.parse(init.body));
    const reply = { answers: [{ id: other, status: "answered", answer: ["Male"], from: [gender.id], note: "from the lazy one" }] };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  await suggestAnswers({ db: store.db, key: "test-key", send, ids: [other] });
  const offered = JSON.parse(requests[0]!.messages[1]!.content) as { answered: { id: number }[] };
  assert.deepEqual(offered.answered.map(q => q.id), [checked.id], "only the answer you checked is a reference");
  assert.equal(questions.get(other)!.suggestion, null, "a suggestion citing a lazy answer is dropped");

  // Saving it as it is makes it yours: still the model's answer, now checked, and a reference.
  const confirmed = questions.answer(gender.id, "Male");
  assert.deepEqual(confirmed.answerSource, { by: "llm", model: "m", from: [checked.id], savedBy: "you" });
  assert.equal(questions.autoFill(other)!.answer, "Male", "now it is copied to the same question");
});
