import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FormField } from "./adapters/application.js";
import { AppError } from "./errors.js";
import { event } from "./events.js";

/**
 * The answer bank: every question an application form has asked, with how it is answered and
 * (once you have said) the answer. Forms are filled from here, so a question is answered once,
 * not once per application.
 *
 * A question is identified by its wording (normalized: case, spacing, a trailing `*` and
 * punctuation are ignored), its answer type and its options. The same wording shown as a
 * dropdown on one site and as radio buttons on another is two entries; that is expected.
 *
 * A question a form asks that is not in the bank is added unanswered, and it shows up as
 * something waiting on you. An application whose required questions are unanswered waits, and
 * carries on by itself once they are answered.
 *
 * Answer types are strings, so a new kind can appear without a schema change. The ones the
 * page knows how to edit: text, textarea, email, tel, url (a string), select and radio (one of
 * the options), checkbox (yes/no, stored "true"/"false") and checkboxes (a list of options).
 */
export type AnswerType = string;
export type Answer = string | string[];
export type Question = { id: number; question: string; answerType: AnswerType; options: string[]; answer: Answer | null;
  seenIn: { adapterId: string; host: string; applicationId: string | null; field: string } | null; createdAt: string; updatedAt: string; answeredAt: string | null };
export type Resolution = { answers: Record<string, string>; unanswered: { questionId: number; field: string; question: string; required: boolean }[]; added: number[] };

const CHOICE_TYPES = new Set(["select", "radio"]);
/** Field types that are not questions you answer: the résumé upload and hidden plumbing. */
const NOT_QUESTIONS = new Set(["file", "hidden"]);

export function normalizeQuestion(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").replace(/[\s*:?.!]+$/u, "").replace(/^[\s*]+/u, "").trim();
}
/** Identity of a question: wording, type and the set of options. */
export function questionKey(question: string, answerType: string, options: string[]): string {
  const opts = [...options].map(option => option.trim()).sort();
  return createHash("sha256").update(JSON.stringify([normalizeQuestion(question), answerType, opts])).digest("hex");
}

/** The value a form field is filled with, from a stored answer. */
export function fillText(answerType: string, answer: Answer): string {
  return Array.isArray(answer) ? JSON.stringify(answer) : answer;
}

function row(raw: Record<string, unknown>): Question {
  return { id: Number(raw["id"]), question: String(raw["question"]), answerType: String(raw["answer_type"]),
    options: JSON.parse(String(raw["options_json"])) as string[],
    answer: raw["answer_json"] === null ? null : JSON.parse(String(raw["answer_json"])) as Answer,
    seenIn: raw["seen_in_json"] === null ? null : JSON.parse(String(raw["seen_in_json"])) as Question["seenIn"],
    createdAt: String(raw["created_at"]), updatedAt: String(raw["updated_at"]), answeredAt: raw["answered_at"] === null ? null : String(raw["answered_at"]) };
}

export class QuestionBank {
  constructor(readonly db: DatabaseSync, readonly now: () => number = Date.now) {}

  list(): Question[] {
    // Unanswered first, newest first within each group.
    return (this.db.prepare("SELECT * FROM questions ORDER BY answer_json IS NOT NULL, created_at DESC, id DESC").all() as Record<string, unknown>[]).map(row);
  }
  get(id: number): Question | null {
    const raw = this.db.prepare("SELECT * FROM questions WHERE id=?").get(id) as Record<string, unknown> | undefined;
    return raw ? row(raw) : null;
  }
  unansweredCount(): number {
    return Number((this.db.prepare("SELECT count(*) AS n FROM questions WHERE answer_json IS NULL").get() as Record<string, unknown>)["n"]);
  }
  /**
   * A digest of every answer you have given. It changes whenever any answer changes, so a draft
   * prepared from older answers is never reused for a new preparation.
   */
  revision(): string {
    const rows = this.db.prepare("SELECT id,answer_json FROM questions WHERE answer_json IS NOT NULL ORDER BY id").all();
    return createHash("sha256").update(JSON.stringify(rows.map(r => [r["id"], r["answer_json"]]))).digest("hex");
  }

  /** Adds a question if it is not already in the bank; returns it either way. */
  add(input: { question: string; answerType: AnswerType; options?: string[]; seenIn?: Question["seenIn"] }): { question: Question; created: boolean } {
    const question = input.question.trim().replace(/\s+/g, " ");
    if (!question) throw new AppError("invalid_question", "A question needs its wording", 400);
    const answerType = input.answerType.trim().toLowerCase();
    if (!/^[a-z][a-z0-9_-]{0,39}$/.test(answerType)) throw new AppError("invalid_question", "An answer type is a short lowercase word", 400);
    const options = (input.options ?? []).map(option => option.trim()).filter(Boolean);
    if (CHOICE_TYPES.has(answerType) || answerType === "checkboxes") {
      if (!options.length) throw new AppError("invalid_question", `A ${answerType} question needs its options`, 400);
    }
    const key = questionKey(question, answerType, options);
    const existing = this.db.prepare("SELECT * FROM questions WHERE match_key=?").get(key) as Record<string, unknown> | undefined;
    if (existing) return { question: row(existing), created: false };
    const time = new Date(this.now()).toISOString();
    const id = Number(this.db.prepare(`INSERT INTO questions(question,answer_type,options_json,match_key,answer_json,seen_in_json,created_at,updated_at,answered_at)
      VALUES(?,?,?,?,NULL,?,?,?,NULL)`).run(question, answerType, JSON.stringify(options), key, input.seenIn ? JSON.stringify(input.seenIn) : null, time, time).lastInsertRowid);
    event(this.db, "question.added", "question", String(id), { question, answerType, seenIn: input.seenIn ?? null }, this.now());
    return { question: this.get(id)!, created: true };
  }

  /** Sets (or, with null, clears) an answer, checked against the question's type and options. */
  answer(id: number, answer: Answer | null): Question {
    const current = this.get(id);
    if (!current) throw new AppError("question_missing", "No such question", 404);
    const value = answer === null ? null : validAnswer(current, answer);
    const time = new Date(this.now()).toISOString();
    this.db.prepare("UPDATE questions SET answer_json=?,updated_at=?,answered_at=? WHERE id=?")
      .run(value === null ? null : JSON.stringify(value), time, value === null ? null : time, id);
    event(this.db, value === null ? "question.cleared" : "question.answered", "question", String(id), { question: current.question }, this.now());
    return this.get(id)!;
  }

  remove(id: number): void {
    if (!Number(this.db.prepare("DELETE FROM questions WHERE id=?").run(id).changes)) throw new AppError("question_missing", "No such question", 404);
    event(this.db, "question.removed", "question", String(id), {}, this.now());
  }

  /**
   * Answers for a form's fields. An explicit answer given for a field name wins (the per-
   * application override); otherwise the bank answers it. A field the bank has never seen is
   * added unanswered. `unanswered` lists every field still without an answer.
   */
  resolve(fields: FormField[], explicit: Record<string, string>, seenIn: Omit<NonNullable<Question["seenIn"]>, "field">): Resolution {
    const answers: Record<string, string> = {};
    const unanswered: Resolution["unanswered"] = [];
    const added: number[] = [];
    for (const field of fields) {
      if (NOT_QUESTIONS.has(field.type)) continue;
      if (explicit[field.name] !== undefined && explicit[field.name] !== "") { answers[field.name] = explicit[field.name]!; continue; }
      const { question, created } = this.add({ question: field.label || field.name, answerType: field.type, options: field.options ?? [], seenIn: { ...seenIn, field: field.name } });
      if (created) added.push(question.id);
      if (question.answer === null) unanswered.push({ questionId: question.id, field: field.name, question: question.question, required: field.required });
      else answers[field.name] = fillText(question.answerType, question.answer);
    }
    return { answers, unanswered, added };
  }
}

function validAnswer(question: Question, answer: Answer): Answer {
  const { answerType: type, options } = question;
  if (type === "checkboxes") {
    if (!Array.isArray(answer) || answer.some(item => typeof item !== "string")) throw new AppError("invalid_answer", "Choose any of the options", 400);
    const unknown = answer.filter(item => !options.includes(item));
    if (unknown.length) throw new AppError("invalid_answer", `Not an option: ${unknown.join(", ")}`, 400);
    return [...new Set(answer)];
  }
  if (typeof answer !== "string") throw new AppError("invalid_answer", "This question takes a single answer", 400);
  if (CHOICE_TYPES.has(type) && options.length && !options.includes(answer)) throw new AppError("invalid_answer", `Choose one of: ${options.join(", ")}`, 400);
  if (type === "checkbox" && answer !== "true" && answer !== "false") throw new AppError("invalid_answer", "Answer yes (true) or no (false)", 400);
  if (answer.length > 20_000) throw new AppError("invalid_answer", "That answer is too long", 400);
  return answer;
}
