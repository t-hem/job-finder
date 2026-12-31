import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { paced } from "./adapters/spawner.js";
import { logProblem } from "./journal.js";
import { QuestionBank, isReference, type Answer, type Question } from "./questions.js";

/**
 * The model's suggestions for unanswered questions, from the answers already in the bank. What
 * the same question asked in other words answers is filled without a model (answer-match.ts);
 * what is left goes to the model in batches, with every answer that holds everywhere, and comes
 * back as JSON in a fixed shape: per question, an answer and the questions it came from, or
 * "unsure" when the bank does not say. A suggestion waits on its question until you save it
 * (marked as the model's) or clear it; nothing it suggests is sent to an employer before that.
 *
 * Each question is asked about once. "Ask again" on the Answers page asks about the unanswered
 * ones again (after you have answered more, say). Every request and reply is kept in
 * answer_suggestion_runs; the key travels only in the header.
 */
export const SUGGEST_ENDPOINT = "https://openrouter.ai/api/v1/chat/completions";
export const SUGGEST_MODEL = "deepseek/deepseek-v4.1-flash";
/** Questions per request: enough to be quick, few enough to keep the reply small. */
export const SUGGEST_BATCH = 25;

const RESPONSE_SCHEMA = {
  name: "answer_suggestions",
  strict: true,
  schema: {
    type: "object", additionalProperties: false, required: ["answers"],
    properties: {
      answers: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["id", "status", "answer", "from", "note"],
          properties: {
            id: { type: "integer", description: "The id of the question being answered" },
            status: { type: "string", enum: ["answered", "unsure"], description: "unsure when the answered questions do not say what the answer is" },
            answer: { type: "array", items: { type: "string" }, description: "The answer: one string, or for a checkboxes question every option chosen; empty when unsure" },
            from: { type: "array", items: { type: "integer" }, description: "Ids of the answered questions the answer comes from" },
            note: { type: "string", description: "One short sentence on why, or what is missing" },
          },
        },
      },
    },
  },
};

const INSTRUCTIONS = [
  "You fill in a job applicant's answers to application form questions, using only the answers the applicant has already given to other questions.",
  "For each unanswered question, find already-answered questions that ask for the same fact (often in other words, or with differently worded options) and give the answer that follows from them.",
  "For select and radio questions the answer must be exactly one of that question's options, copied character for character. For checkboxes give every option that applies, each copied exactly. For checkbox (a single box) answer \"true\" or \"false\". For text questions give the text.",
  "If the answered questions do not clearly settle the answer, use status \"unsure\" with an empty answer. Never guess or invent facts, and do not answer questions about a specific company or posting that the answers do not cover.",
  "Answer every question in the list, by its id.",
].join(" ");

type Asked = { id: number; question: string; type: string; options: string[] };
const shape = (q: Question): Asked => ({ id: q.id, question: q.question, type: q.answerType, options: q.options });

/** Questions that hold everywhere, have no answer and no suggestion, and have not been asked about. */
export function questionsToSuggest(db: DatabaseSync, limit = SUGGEST_BATCH): number[] {
  return (db.prepare(`SELECT id FROM questions WHERE answer_json IS NULL AND suggestion_json IS NULL AND suggest_checked_at IS NULL AND scope='everywhere'
    ORDER BY id LIMIT ?`).all(limit) as { id: number }[]).map(row => Number(row.id));
}

/** The answer as the bank stores it for this question's type, or null if it does not fit. */
function asAnswer(question: Question, given: string[]): Answer | null {
  if (!given.length) return null;
  if (question.answerType === "checkboxes") return given;
  return given.length === 1 ? given[0]! : null;
}

export async function suggestAnswers(input: { db: DatabaseSync; key: string | undefined; now?: () => number; send?: typeof fetch; model?: string; ids?: number[] }):
  Promise<{ asked: number; suggested: number; runId: string | null; outcome: string }> {
  const { db } = input;
  const now = input.now ?? Date.now, send = input.send ?? fetch, model = input.model ?? SUGGEST_MODEL;
  const bank = new QuestionBank(db, now);
  if (!input.key) return { asked: 0, suggested: 0, runId: null, outcome: "no_key" };
  const ids = input.ids ?? questionsToSuggest(db);
  const asked = ids.map(id => bank.get(id)).filter((q): q is Question => q !== null && q.answer === null && q.scope === "everywhere");
  if (!asked.length) return { asked: 0, suggested: 0, runId: null, outcome: "nothing" };
  // Only answers you checked are references: a lazy approved one may be a misreading.
  const answered = bank.list().filter(isReference);
  if (!answered.length) return { asked: 0, suggested: 0, runId: null, outcome: "nothing" };

  const request = {
    model,
    messages: [
      { role: "system", content: INSTRUCTIONS },
      { role: "user", content: JSON.stringify({
        answered: answered.map(q => ({ ...shape(q), answer: q.answer })),
        unanswered: asked.map(shape),
      }) },
    ],
    response_format: { type: "json_schema", json_schema: RESPONSE_SCHEMA },
    temperature: 0,
  };
  const runId = randomUUID(), time = new Date(now()).toISOString();
  const checked = () => {
    const mark = db.prepare("UPDATE questions SET suggest_checked_at=? WHERE id=?");
    for (const q of asked) mark.run(time, q.id);
  };
  const record = (outcome: string, detail: string, extra: { response?: unknown; status?: number; suggested?: number } = {}) => {
    db.prepare(`INSERT INTO answer_suggestion_runs(id,model,question_ids_json,request_json,response_json,http_status,outcome,detail,suggested,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`).run(runId, model, JSON.stringify(asked.map(q => q.id)), JSON.stringify(request),
      extra.response === undefined ? null : JSON.stringify(extra.response), extra.status ?? null, outcome, detail, extra.suggested ?? 0, time);
    return { asked: asked.length, suggested: extra.suggested ?? 0, runId, outcome };
  };

  let response: Response, text: string;
  try {
    response = await paced("openrouter", () => send(SUGGEST_ENDPOINT, { method: "POST", redirect: "error", signal: AbortSignal.timeout(120_000),
      headers: { Authorization: `Bearer ${input.key}`, "Content-Type": "application/json" }, body: JSON.stringify(request) }));
    text = await response.text();
  } catch (error) {
    // Not marked as asked: the next pass tries again.
    logProblem("warning", "answer-suggest", `The model could not be reached for answer suggestions: ${error instanceof Error ? error.message : String(error)}`);
    return record("unavailable", `The model could not be reached: ${error instanceof Error ? error.message : String(error)}`);
  }
  let payload: unknown;
  try { payload = JSON.parse(text); } catch { payload = { text: text.slice(0, 4000) }; }
  if (!response.ok) {
    logProblem("warning", "answer-suggest", `The model refused the answer-suggestion request (HTTP ${response.status})`, { status: response.status });
    // A refusal for this request (400) is not retried; a busy or failing service (429, 5xx) is.
    if (response.status < 500 && response.status !== 429) checked();
    return record("refused", `HTTP ${response.status}`, { response: payload, status: response.status });
  }
  const content = (payload as { choices?: { message?: { content?: unknown } }[] }).choices?.[0]?.message?.content;
  type Reply = { answers?: { id?: unknown; status?: unknown; answer?: unknown; from?: unknown; note?: unknown }[] };
  const readReply = (): Reply | null => {
    try {
      // Some models wrap the JSON in a code fence despite the schema.
      const body = typeof content === "string" ? content.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, "") : "";
      return JSON.parse(body) as Reply;
    } catch { return null; }
  };
  const parsed = readReply();
  checked();
  if (!parsed || !Array.isArray(parsed.answers)) return record("unreadable", "The reply was not the JSON asked for", { response: payload, status: response.status });

  const byId = new Map(asked.map(q => [q.id, q]));
  const known = new Set(answered.map(q => q.id));
  let suggested = 0;
  for (const item of parsed.answers) {
    const question = typeof item.id === "number" ? byId.get(item.id) : undefined;
    if (!question || item.status !== "answered" || !Array.isArray(item.answer)) continue;
    const answer = asAnswer(question, item.answer.filter((v): v is string => typeof v === "string").map(v => v.trim()).filter(Boolean));
    if (answer === null) continue;
    const from = Array.isArray(item.from) ? item.from.filter((id): id is number => typeof id === "number" && known.has(id)) : [];
    // An answer the model says came from nothing in the bank is a guess: not kept.
    if (!from.length) continue;
    if (bank.suggest(question.id, { answer, model, from, note: typeof item.note === "string" ? item.note.slice(0, 300) : null, runId, at: time })) suggested++;
  }
  return record("answered", `${suggested} of ${asked.length} suggested`, { response: payload, status: response.status, suggested });
}

/** Asks about every unanswered question again (after you have answered more, say). */
export function askAgain(db: DatabaseSync): number {
  return Number(db.prepare("UPDATE questions SET suggest_checked_at=NULL WHERE answer_json IS NULL AND suggestion_json IS NULL AND scope='everywhere'").run().changes);
}
