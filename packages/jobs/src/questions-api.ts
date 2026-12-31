import { askAgain } from "./answer-suggest.js";
import { estimateSalary } from "./salary.js";
import type { FastifyInstance } from "fastify";
import type { Services } from "./services.js";
import { QuestionBank, SCOPES, companyKey, type Scope } from "./questions.js";
import { AppError } from "./errors.js";
import { continueHandoff } from "./applications-api.js";
import { event } from "./events.js";

const answerSchema = { anyOf: [{ type: "string", maxLength: 20_000 }, { type: "array", maxItems: 200, items: { type: "string", maxLength: 2000 } }, { type: "null" }] };

/**
 * Applications waiting only on answers carry on once every question they need is answered.
 * They run one at a time, and only while jobs are enabled and not paused: otherwise they wait
 * for you to continue them from their page. Returns what was continued.
 */
export function continueAnswered(services: Services): Promise<string[]> {
  // One pass at a time per service, whoever asks (the worker or a saved answer): two passes at
  // once both saw the same open handoff, and the second failed to continue what the first had.
  const previous = passes.get(services) ?? Promise.resolve();
  const pass = previous.catch(() => undefined).then(() => continuePass(services));
  passes.set(services, pass.catch(() => undefined));
  return pass;
}
const passes = new WeakMap<Services, Promise<unknown>>();
async function continuePass(services: Services): Promise<string[]> {
  const { db, store, now } = services;
  const settings = store.current().value;
  if (!settings.enabled || settings.paused) return [];
  const bank = new QuestionBank(db, now);
  const waiting = db.prepare("SELECT subject_id,context_json FROM attention_items WHERE subject_type='application-handoff' AND state='open' ORDER BY created_at").all() as Record<string, unknown>[];
  const continued: string[] = [];
  for (const item of waiting) {
    const context = JSON.parse(String(item["context_json"])) as { code?: string; questionIds?: number[]; needs?: { questionId: number; scope?: Scope; scopeKey?: string | null }[] };
    if (context.code !== "unanswered_questions") continue;
    const needs = context.needs ?? (context.questionIds ?? []).map(questionId => ({ questionId }));
    if (!needs.every(need => bank.isAnswered(need))) continue;
    const applicationId = String(item["subject_id"]);
    try {
      await continueHandoff(services, applicationId, { code: "unanswered_questions", note: "Its questions are answered now" });
      continued.push(applicationId);
    } catch (error) {
      // Still waiting; the page shows why and it can be continued by hand.
      event(db, "application.continue_failed", "application", applicationId, { error: error instanceof Error ? error.message : String(error) }, now?.() ?? Date.now());
    }
  }
  return continued;
}

/** The answer bank: list, add, answer, remove. */
export function questionsRoutes(app: FastifyInstance, services: Services): void {
  const bank = () => new QuestionBank(services.db, services.now);
  // Answering can unblock applications; that work runs after the response, one pass at a time.
  const kick = () => { continueAnswered(services).catch(() => undefined); };

  // Each question with its per-company or per-application answers (and those waiting).
  app.get("/api/questions", async () => {
    const questions = bank();
    // The application whose form first asked each question, to open it from there.
    const origin = services.db.prepare("SELECT j.company, j.title FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?");
    const askedBy = (id: string | null | undefined) => {
      if (!id) return null;
      const row = origin.get(id) as { company: string; title: string } | undefined;
      return row ? { applicationId: id, company: row.company, title: row.title } : null;
    };
    return { questions: questions.list().map(question => ({ ...question, askedBy: askedBy(question.seenIn?.applicationId),
      scoped: questions.scopedAnswers(question.id).filter(entry => entry.scope === question.scope) })),
      // Per-application answers are given on the application's page and counted there.
      unanswered: questions.unansweredCount({ perApplication: false }) };
  });
  /** An estimate for a salary question: from postings of the same seniority and kind that state pay. */
  app.get<{ Params: { id: string } }>("/api/applications/:id/salary-estimate", async req => {
    const estimate = estimateSalary(services.db, req.params.id, services.now);
    if (!estimate) throw new AppError("application_missing", "Application not found", 404);
    return estimate;
  });
  /** One application's own questions (scoped per application), with its answer or why it waits on you. */
  app.get<{ Params: { id: string } }>("/api/applications/:id/questions", async req => {
    const questions = bank();
    return { questions: questions.list().filter(question => question.scope === "application").flatMap(question => {
      const entry = questions.scopedAnswer(question.id, "application", req.params.id);
      return entry ? [{ id: question.id, question: question.question, answerType: question.answerType, options: question.options, entry }] : [];
    }) };
  });
  app.put<{ Params: { id: string }; Body: { scope: Scope } }>("/api/questions/:id/scope", {
    schema: { body: { type: "object", additionalProperties: false, required: ["scope"], properties: { scope: { enum: [...SCOPES] } } } },
  }, async req => {
    const question = bank().setScope(Number(req.params.id), req.body.scope);
    kick();
    return { question };
  });
  app.post<{ Body: { question: string; answerType: string; options?: string[]; answer?: string | string[] | null } }>("/api/questions", {
    schema: { body: { type: "object", additionalProperties: false, required: ["question", "answerType"], properties: {
      question: { type: "string", minLength: 1, maxLength: 2000 }, answerType: { type: "string", minLength: 1, maxLength: 40 },
      options: { type: "array", maxItems: 200, items: { type: "string", maxLength: 500 } }, answer: answerSchema } } },
  }, async req => {
    const questions = bank();
    const { question, created } = questions.add({ question: req.body.question, answerType: req.body.answerType, options: req.body.options });
    const saved = req.body.answer === undefined || req.body.answer === null ? question : questions.answer(question.id, req.body.answer);
    if (saved.answer !== null) kick();
    return { question: saved, created };
  });
  // Without a scope key, the answer that holds everywhere; with one, the answer for that
  // company (its name) or application (its id), as the question is scoped.
  app.put<{ Params: { id: string }; Body: { answer: string | string[] | null; scopeKey?: string } }>("/api/questions/:id/answer", {
    schema: { body: { type: "object", additionalProperties: false, required: ["answer"], properties: { answer: answerSchema, scopeKey: { type: "string", minLength: 1, maxLength: 500 } } } },
  }, async req => {
    const questions = bank(), id = Number(req.params.id);
    if (req.body.scopeKey === undefined) {
      const question = questions.answer(id, req.body.answer);
      // A new answer can answer the same question asked in other words.
      const filled = question.answer !== null ? questions.autoFillAll() : [];
      if (question.answer !== null) kick();
      return { question, filled };
    }
    const question = questions.get(id);
    if (!question) throw new AppError("question_missing", "No such question", 404);
    const scopeKey = question.scope === "company" ? companyKey(req.body.scopeKey) : req.body.scopeKey;
    const label = question.scope === "application" ? applicationLabel(services, scopeKey) : (question.scope === "company" ? req.body.scopeKey.trim() : undefined);
    const answer = questions.answerScoped(id, { scopeKey, label, answer: req.body.answer, by: "you" });
    if (answer) kick();
    return { question: questions.get(id), answer };
  });
  // The model's suggestion, cleared without saving it.
  app.delete<{ Params: { id: string } }>("/api/questions/:id/suggestion", async req => ({ question: bank().clearSuggestion(Number(req.params.id)) }));
  // Every unanswered question is offered to the model again (after you have answered more, say).
  app.post("/api/questions/suggest-again", async () => ({ queued: askAgain(services.db) }));
  // Every waiting suggestion saved at once, marked lazy approved; applications waiting on them carry on.
  app.post("/api/questions/lazy-approve", async () => {
    const saved = bank().lazyApprove();
    if (saved.length) kick();
    return { approved: saved.length };
  });
  app.delete<{ Params: { id: string } }>("/api/questions/:id", async (req, reply) => {
    bank().remove(Number(req.params.id));
    return reply.code(204).send();
  });
}

function applicationLabel(services: Services, applicationId: string): string {
  const row = services.db.prepare("SELECT j.company,j.title FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?").get(applicationId) as Record<string, unknown> | undefined;
  if (!row) throw new AppError("application_missing", "No such application", 404);
  return `${String(row["company"])} — ${String(row["title"])}`;
}
