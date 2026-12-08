import type { FastifyInstance } from "fastify";
import type { Services } from "./services.js";
import { QuestionBank } from "./questions.js";
import { continueHandoff } from "./applications-api.js";
import { event } from "./events.js";

const answerSchema = { anyOf: [{ type: "string", maxLength: 20_000 }, { type: "array", maxItems: 200, items: { type: "string", maxLength: 2000 } }, { type: "null" }] };

/**
 * Applications waiting only on answers carry on once every question they need is answered.
 * They run one at a time, and only while jobs are enabled and not paused: otherwise they wait
 * for you to continue them from their page. Returns what was continued.
 */
export async function continueAnswered(services: Services): Promise<string[]> {
  const { db, store, now } = services;
  const settings = store.current().value;
  if (!settings.enabled || settings.paused) return [];
  const bank = new QuestionBank(db, now);
  const waiting = db.prepare("SELECT subject_id,context_json FROM attention_items WHERE subject_type='application-handoff' AND state='open' ORDER BY created_at").all() as Record<string, unknown>[];
  const continued: string[] = [];
  for (const item of waiting) {
    const context = JSON.parse(String(item["context_json"])) as { code?: string; questionIds?: number[] };
    if (context.code !== "unanswered_questions") continue;
    if (!(context.questionIds ?? []).every(id => { const question = bank.get(id); return question === null || question.answer !== null; })) continue;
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
  let continuing: Promise<unknown> = Promise.resolve();
  // Answering can unblock applications; that work runs after the response, one pass at a time.
  const kick = () => { continuing = continuing.then(() => continueAnswered(services)).catch(() => undefined); };

  app.get("/api/questions", async () => {
    const questions = bank();
    return { questions: questions.list(), unanswered: questions.unansweredCount() };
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
  app.put<{ Params: { id: string }; Body: { answer: string | string[] | null } }>("/api/questions/:id/answer", {
    schema: { body: { type: "object", additionalProperties: false, required: ["answer"], properties: { answer: answerSchema } } },
  }, async req => {
    const question = bank().answer(Number(req.params.id), req.body.answer);
    if (question.answer !== null) kick();
    return { question };
  });
  app.delete<{ Params: { id: string } }>("/api/questions/:id", async (req, reply) => {
    bank().remove(Number(req.params.id));
    return reply.code(204).send();
  });
}
