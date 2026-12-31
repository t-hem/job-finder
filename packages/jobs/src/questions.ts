import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FormField } from "./adapters/application.js";
import { AppError } from "./errors.js";
import { event } from "./events.js";
import { inferAnswer } from "./answer-match.js";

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
 * A question also has a scope: whether one answer holds everywhere (your notice period), for
 * one company ("Why do you want to work here?") or for one application only (a question about
 * this posting, such as whether an answer starts with a phrase the posting asked for). New
 * questions get a scope from their wording, and you can change it. A question scoped to a
 * company or an application is answered for that company or application; the answering agent
 * tries those first, and what it declines waits for you.
 *
 * Answer types are strings, so a new kind can appear without a schema change. The ones the
 * page knows how to edit: text, textarea, email, tel, url (a string), select and radio (one of
 * the options), checkbox (yes/no, stored "true"/"false") and checkboxes (a list of options).
 */
export type AnswerType = string;
export type Answer = string | string[];
export type Scope = "everywhere" | "company" | "application";
export const SCOPES: readonly Scope[] = ["everywhere", "company", "application"];
export type ScopedAnswer = { scope: Exclude<Scope, "everywhere">; scopeKey: string; label: string; answer: Answer | null;
  answeredBy: string; declined: string | null; stageRunId: string | null; createdAt: string; updatedAt: string };
export type Question = { id: number; question: string; answerType: AnswerType; options: string[]; scope: Scope;
  /** The answer that holds everywhere; used only while the scope is `everywhere`. */
  answer: Answer | null;
  seenIn: { adapterId: string; host: string; applicationId: string | null; field: string } | null; createdAt: string; updatedAt: string; answeredAt: string | null;
  /** How the answer was given: by you, or filled from the bank's answers to the same question asked in other words. */
  answerSource: AnswerOrigin | null;
  /** The model's suggestion, waiting for you to save it (or clear it); null when there is none. */
  suggestion: Suggestion | null };
/**
 * Where a saved answer came from. A model suggestion is saved by you one at a time, or "lazy":
 * all at once with Lazy approve, unchecked. A lazy answer fills forms, but is never a reference
 * for answering other questions (see isReference), so a misreading cannot spread.
 */
export type AnswerOrigin = { by: "you" } | { by: "match"; from: number[] } | { by: "llm"; model: string; from: number[]; savedBy: "you" | "lazy" };
/** Whether an answer was lazy approved: saved from the model's suggestion without being checked. */
export function lazyApproved(question: Pick<Question, "answerSource">): boolean {
  return question.answerSource?.by === "llm" && question.answerSource.savedBy === "lazy";
}
/**
 * Whether an answered question may be used to answer others (by the model's suggestions or by
 * matching the same question asked elsewhere): it holds everywhere and was not lazy approved.
 */
export function isReference(question: Question): boolean {
  return question.answer !== null && question.scope === "everywhere" && !lazyApproved(question);
}
export type Suggestion = { answer: Answer; model: string; from: number[]; note: string | null; runId: string; at: string };
/** What a form is being filled for: the company and application a scoped answer belongs to. */
export type Target = { applicationId: string; company: string; title?: string };
export type Need = { questionId: number; field: string; question: string; required: boolean; scope: Scope; scopeKey: string | null;
  /** Why the answering agent would not answer it, when it tried. */
  declined: string | null };
/** Where each answer came from, by field: given for this application, or the bank (with its scope and who answered). */
export type AnswerSource = { kind: "given" | "bank"; scope?: Scope; answeredBy?: string };
export type Resolution = { answers: Record<string, string>; unanswered: Need[]; added: number[]; sources: Record<string, AnswerSource> };

/** The key a company's answers are kept under: its name, case and spacing ignored. */
export const companyKey = (company: string): string => company.trim().toLowerCase().replace(/\s+/g, " ") || "(unknown company)";
/** Where an answer to a question of this scope is kept for this target; null when everywhere. */
export function scopeKeyFor(scope: Scope, target: Target): string | null {
  return scope === "company" ? companyKey(target.company) : scope === "application" ? target.applicationId : null;
}
const scopeLabel = (scope: Scope, target: Target): string =>
  scope === "company" ? target.company.trim() || "(unknown company)" : `${target.company.trim()}${target.title ? ` — ${target.title.trim()}` : ""}`;

/**
 * The pay you would want: a typed amount that depends on the job (its level, location, stated
 * range). Your current pay, a currency picked from a list or a yes/no about a stated range is the
 * same answer everywhere.
 */
const PAY = /\b(salary|salaries|compensation|remuneration|pay|wages?|rate|bonus|equity|ote|on.target earnings|earnings|income)\b/;
const WANT = /\b(desired|desire|expect(ed|ing|ation|ations)?|target|requirements?|required|looking for|want|asking|minimum|seeking)\b/;
const TYPED = new Set(["text", "textarea", "number"]);
export function wantedPay(question: string): boolean {
  const text = question.toLowerCase();
  return PAY.test(text) && WANT.test(text) && !/\bcurrent(ly)?\b|\bpresent\b|\bprevious\b|\blast\b/.test(text);
}

/**
 * The scope a new question starts with, from its wording. Questions about a phrase or keyword
 * the posting asked for hold for one application; "why us" questions hold for one company,
 * or for one application when they are about the role. Everything else holds everywhere.
 */
export function defaultScope(question: string, answerType = "text"): Scope {
  const text = question.toLowerCase();
  if (/\b(phrase|keyword|key word|code ?word|secret word|passphrase)s?\b|\bcover letter\b/.test(text)) return "application";
  if (TYPED.has(answerType) && wantedPay(question)) return "application";
  const motivation = /^\s*why\b|\bwhy (do|would|are|did) you\b|\bwhat (excites|interests|attracts|draws|motivates|appeals to) you\b|\bmotivat|\bwhat makes you (a )?(great|good|strong|ideal) (fit|candidate)\b/;
  if (!motivation.test(text)) return "everywhere";
  return /\b(role|position|job|opportunity|vacancy|team|posting)\b/.test(text) ? "application" : "company";
}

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
    options: JSON.parse(String(raw["options_json"])) as string[], scope: (raw["scope"] ?? "everywhere") as Scope,
    answer: raw["answer_json"] === null ? null : JSON.parse(String(raw["answer_json"])) as Answer,
    seenIn: raw["seen_in_json"] === null ? null : JSON.parse(String(raw["seen_in_json"])) as Question["seenIn"],
    createdAt: String(raw["created_at"]), updatedAt: String(raw["updated_at"]), answeredAt: raw["answered_at"] === null ? null : String(raw["answered_at"]),
    answerSource: raw["answer_source_json"] == null ? null : JSON.parse(String(raw["answer_source_json"])) as AnswerOrigin,
    suggestion: raw["suggestion_json"] == null ? null : JSON.parse(String(raw["suggestion_json"])) as Suggestion };
}

function scopedRow(raw: Record<string, unknown>): ScopedAnswer {
  return { scope: String(raw["scope"]) as ScopedAnswer["scope"], scopeKey: String(raw["scope_key"]), label: String(raw["label"]),
    answer: raw["answer_json"] === null ? null : JSON.parse(String(raw["answer_json"])) as Answer,
    answeredBy: String(raw["answered_by"]), declined: raw["declined"] === null ? null : String(raw["declined"]),
    stageRunId: raw["stage_run_id"] === null ? null : String(raw["stage_run_id"]), createdAt: String(raw["created_at"]), updatedAt: String(raw["updated_at"]) };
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
  /**
   * What is waiting on you: questions that hold everywhere and have no answer, plus each
   * company's or application's answer the answering agent declined (or could not be asked for).
   */
  unansweredCount(options: { perApplication?: boolean } = {}): number {
    const everywhere = Number((this.db.prepare("SELECT count(*) AS n FROM questions WHERE answer_json IS NULL AND scope='everywhere'").get() as Record<string, unknown>)["n"]);
    const scoped = Number((this.db.prepare(`SELECT count(*) AS n FROM scoped_answers s JOIN questions q ON q.id=s.question_id AND q.scope=s.scope
      WHERE s.answer_json IS NULL AND s.declined IS NOT NULL${options.perApplication === false ? " AND s.scope!='application'" : ""}`).get() as Record<string, unknown>)["n"]);
    return everywhere + scoped;
  }
  /** Every per-company or per-application answer a question has, newest first. */
  scopedAnswers(id: number): ScopedAnswer[] {
    return (this.db.prepare("SELECT * FROM scoped_answers WHERE question_id=? ORDER BY updated_at DESC, scope_key").all(id) as Record<string, unknown>[]).map(scopedRow);
  }
  scopedAnswer(id: number, scope: Scope, scopeKey: string): ScopedAnswer | null {
    const raw = this.db.prepare("SELECT * FROM scoped_answers WHERE question_id=? AND scope=? AND scope_key=?").get(id, scope, scopeKey) as Record<string, unknown> | undefined;
    return raw ? scopedRow(raw) : null;
  }
  /** This question's answer for one target, by its scope; null when there is none yet. */
  answerFor(question: Question, target: Target): { answer: Answer | null; declined: string | null; scopeKey: string | null; answeredBy?: string } {
    const scopeKey = scopeKeyFor(question.scope, target);
    if (scopeKey === null) return { answer: question.answer, declined: null, scopeKey };
    const scoped = this.scopedAnswer(question.id, question.scope, scopeKey);
    return { answer: scoped?.answer ?? null, declined: scoped?.answer === null ? scoped.declined : null, scopeKey, ...(scoped ? { answeredBy: scoped.answeredBy } : {}) };
  }
  /** Whether a need recorded earlier (by question, scope and key) has an answer now. */
  isAnswered(need: { questionId: number; scope?: Scope; scopeKey?: string | null }): boolean {
    const question = this.get(need.questionId);
    if (!question) return true; // removed: the next preparation asks again if it is still there
    // Its scope changed since the wait began: the form is filled again, which asks it as it is
    // scoped now (the answering agent first, then you, on the application's page or Answers).
    if ((need.scope ?? "everywhere") !== question.scope) return true;
    if (question.scope === "everywhere") return question.answer !== null;
    return need.scopeKey != null && this.scopedAnswer(question.id, question.scope, need.scopeKey)?.answer != null;
  }
  setScope(id: number, scope: Scope): Question {
    const current = this.get(id);
    if (!current) throw new AppError("question_missing", "No such question", 404);
    if (!SCOPES.includes(scope)) throw new AppError("invalid_scope", "A scope is everywhere, company or application", 400);
    if (current.scope === scope) return current;
    // The model only suggests answers that hold everywhere: scoped elsewhere, a waiting suggestion
    // could be neither shown, saved nor offered again, so it goes.
    this.db.prepare("UPDATE questions SET scope=?,updated_at=?,suggestion_json=CASE WHEN ?='everywhere' THEN suggestion_json END WHERE id=?")
      .run(scope, new Date(this.now()).toISOString(), scope, id);
    event(this.db, "question.scoped", "question", String(id), { question: current.question, from: current.scope, to: scope }, this.now());
    return this.get(id)!;
  }
  /**
   * Answers a scoped question for one company or application (or, with null, clears that
   * answer). `by` is who answered: you, or the answering agent.
   */
  answerScoped(id: number, input: { scopeKey: string; label?: string; answer: Answer | null; by: string; stageRunId?: string | null }): ScopedAnswer | null {
    const current = this.get(id);
    if (!current) throw new AppError("question_missing", "No such question", 404);
    if (current.scope === "everywhere") throw new AppError("invalid_scope", "This question holds everywhere; answer it without a company or application", 400);
    const value = input.answer === null ? null : validAnswer(current, input.answer);
    if (value === null) {
      this.db.prepare("DELETE FROM scoped_answers WHERE question_id=? AND scope=? AND scope_key=?").run(id, current.scope, input.scopeKey);
      event(this.db, "question.cleared", "question", String(id), { question: current.question, scope: current.scope, scopeKey: input.scopeKey }, this.now());
      return null;
    }
    this.#putScoped(current, input.scopeKey, input.label, JSON.stringify(value), null, input.by, input.stageRunId ?? null);
    event(this.db, "question.answered", "question", String(id), { question: current.question, scope: current.scope, scopeKey: input.scopeKey, by: input.by }, this.now());
    return this.scopedAnswer(id, current.scope, input.scopeKey);
  }
  /** Records that the answering agent would not answer a scoped question; it waits for you. */
  decline(id: number, input: { scopeKey: string; label?: string; reason: string; by: string; stageRunId?: string | null }): ScopedAnswer {
    const current = this.get(id);
    if (!current) throw new AppError("question_missing", "No such question", 404);
    if (current.scope === "everywhere") throw new AppError("invalid_scope", "Only a question scoped to a company or application can be declined", 400);
    if (this.scopedAnswer(id, current.scope, input.scopeKey)?.answer != null) return this.scopedAnswer(id, current.scope, input.scopeKey)!; // yours stands
    this.#putScoped(current, input.scopeKey, input.label, null, input.reason.slice(0, 2000) || "Declined", input.by, input.stageRunId ?? null);
    event(this.db, "question.declined", "question", String(id), { question: current.question, scope: current.scope, scopeKey: input.scopeKey, by: input.by }, this.now());
    return this.scopedAnswer(id, current.scope, input.scopeKey)!;
  }
  #putScoped(question: Question, scopeKey: string, label: string | undefined, answerJson: string | null, declined: string | null, by: string, stageRunId: string | null): void {
    const time = new Date(this.now()).toISOString();
    this.db.prepare(`INSERT INTO scoped_answers(question_id,scope,scope_key,label,answer_json,answered_by,declined,stage_run_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(question_id,scope,scope_key) DO UPDATE SET answer_json=excluded.answer_json,answered_by=excluded.answered_by,
      declined=excluded.declined,stage_run_id=excluded.stage_run_id,updated_at=excluded.updated_at,label=CASE WHEN excluded.label='' THEN label ELSE excluded.label END`)
      .run(question.id, question.scope, scopeKey, label ?? "", answerJson, by, declined, stageRunId, time, time);
  }
  /**
   * A digest of every answer you have given. It changes whenever any answer changes, so a draft
   * prepared from older answers is never reused for a new preparation.
   */
  revision(): string {
    const rows = this.db.prepare("SELECT id,scope,answer_json FROM questions WHERE answer_json IS NOT NULL ORDER BY id").all();
    const scoped = this.db.prepare("SELECT question_id,scope,scope_key,answer_json FROM scoped_answers WHERE answer_json IS NOT NULL ORDER BY question_id,scope,scope_key").all();
    return createHash("sha256").update(JSON.stringify([rows.map(r => [r["id"], r["scope"], r["answer_json"]]), scoped.map(r => [r["question_id"], r["scope"], r["scope_key"], r["answer_json"]])])).digest("hex");
  }

  /** Adds a question if it is not already in the bank; returns it either way. */
  add(input: { question: string; answerType: AnswerType; options?: string[]; scope?: Scope; seenIn?: Question["seenIn"] }): { question: Question; created: boolean } {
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
    // A question first seen as free text (a dropdown whose choices could not be read) and not yet
    // answered becomes this one when a form lists its choices, rather than a second copy.
    if (options.length) {
      const plain = this.db.prepare("SELECT * FROM questions WHERE match_key=? AND answer_json IS NULL").get(questionKey(question, "text", [])) as Record<string, unknown> | undefined;
      if (plain) {
        this.db.prepare("UPDATE questions SET answer_type=?,options_json=?,match_key=?,updated_at=? WHERE id=?")
          .run(answerType, JSON.stringify(options), key, new Date(this.now()).toISOString(), Number(plain["id"]));
        return { question: this.get(Number(plain["id"]))!, created: false };
      }
    }
    const scope = input.scope ?? defaultScope(question, answerType);
    if (!SCOPES.includes(scope)) throw new AppError("invalid_scope", "A scope is everywhere, company or application", 400);
    const time = new Date(this.now()).toISOString();
    const id = Number(this.db.prepare(`INSERT INTO questions(question,answer_type,options_json,match_key,answer_json,seen_in_json,created_at,updated_at,answered_at,scope)
      VALUES(?,?,?,?,NULL,?,?,?,NULL,?)`).run(question, answerType, JSON.stringify(options), key, input.seenIn ? JSON.stringify(input.seenIn) : null, time, time, scope).lastInsertRowid);
    event(this.db, "question.added", "question", String(id), { question, answerType, scope, seenIn: input.seenIn ?? null }, this.now());
    return { question: this.get(id)!, created: true };
  }

  /**
   * Sets (or, with null, clears) an answer, checked against the question's type and options. A
   * saved answer clears any suggestion waiting on the question; saving the suggestion as it was
   * records that it came from the model.
   */
  answer(id: number, answer: Answer | null, origin: AnswerOrigin = { by: "you" }): Question {
    const current = this.get(id);
    if (!current) throw new AppError("question_missing", "No such question", 404);
    const value = answer === null ? null : validAnswer(current, answer);
    const suggested = current.suggestion && value !== null && origin.by === "you" && JSON.stringify(current.suggestion.answer) === JSON.stringify(value);
    // Saving a lazy approved answer as it is confirms it: it is still the model's, now checked by you.
    const confirmed = !suggested && value !== null && origin.by === "you" && current.answerSource?.by === "llm" && lazyApproved(current)
      && JSON.stringify(current.answer) === JSON.stringify(value);
    const source: AnswerOrigin | null = value === null ? null
      : suggested ? { by: "llm", model: current.suggestion!.model, from: current.suggestion!.from, savedBy: "you" }
      : confirmed && current.answerSource?.by === "llm" ? { ...current.answerSource, savedBy: "you" } : origin;
    const time = new Date(this.now()).toISOString();
    this.db.prepare("UPDATE questions SET answer_json=?,answer_source_json=?,suggestion_json=CASE WHEN ? IS NULL THEN suggestion_json ELSE NULL END,updated_at=?,answered_at=? WHERE id=?")
      .run(value === null ? null : JSON.stringify(value), source === null ? null : JSON.stringify(source), value === null ? null : 1, time, value === null ? null : time, id);
    event(this.db, value === null ? "question.cleared" : "question.answered", "question", String(id), { question: current.question, ...(source ? { source } : {}) }, this.now());
    return this.get(id)!;
  }

  /**
   * Answers an unanswered question that holds everywhere from the bank's answers to the same
   * question asked in other words (see answer-match.ts). Returns the question if it was filled.
   */
  autoFill(id: number): Question | null {
    const question = this.get(id);
    if (!question || question.answer !== null || question.scope !== "everywhere") return null;
    // Lazy approved answers are not references: only what you checked is copied elsewhere.
    const answered = (this.db.prepare("SELECT * FROM questions WHERE answer_json IS NOT NULL AND scope='everywhere'").all() as Record<string, unknown>[]).map(row).filter(isReference);
    const found = inferAnswer(question, answered);
    if (!found) return null;
    try { return this.answer(id, found.answer, { by: "match", from: found.from }); }
    catch { return null; } // not a valid answer for this question after all: left for you
  }
  /** autoFill for every unanswered question; returns the ids filled. */
  autoFillAll(): number[] {
    const ids = (this.db.prepare("SELECT id FROM questions WHERE answer_json IS NULL AND scope='everywhere' ORDER BY id").all() as { id: number }[]).map(r => Number(r.id));
    return ids.filter(id => this.autoFill(id) !== null);
  }
  /** Leaves the model's suggestion on a question for you to save; a question already answered keeps its answer. */
  suggest(id: number, suggestion: Suggestion): boolean {
    const question = this.get(id);
    if (!question || question.answer !== null) return false;
    try { validAnswer(question, suggestion.answer); } catch { return false; }
    this.db.prepare("UPDATE questions SET suggestion_json=?,updated_at=? WHERE id=?").run(JSON.stringify(suggestion), new Date(this.now()).toISOString(), id);
    return true;
  }
  /**
   * Lazy approve: saves every waiting model suggestion as its question's answer, unchecked, each
   * marked as lazy approved (so it fills forms but is never used to answer other questions).
   * Returns the ids saved; a suggestion that is no longer a valid answer is left waiting.
   */
  lazyApprove(): number[] {
    // Only questions that hold everywhere: a suggestion left on one re-scoped to a company or an
    // application would be saved as an answer nothing reads (those are answered per company or application).
    const waiting = this.db.prepare("SELECT id FROM questions WHERE suggestion_json IS NOT NULL AND answer_json IS NULL AND scope='everywhere' ORDER BY id").all() as { id: number }[];
    const saved: number[] = [];
    for (const { id } of waiting) {
      const question = this.get(Number(id));
      if (!question?.suggestion) continue;
      try {
        this.answer(question.id, question.suggestion.answer, { by: "llm", model: question.suggestion.model, from: question.suggestion.from, savedBy: "lazy" });
        saved.push(question.id);
      } catch { /* no longer a valid answer for it: it stays a suggestion for you */ }
    }
    if (saved.length) event(this.db, "questions.lazy_approved", "question", "bank", { count: saved.length, questionIds: saved }, this.now());
    return saved;
  }
  clearSuggestion(id: number): Question {
    if (!Number(this.db.prepare("UPDATE questions SET suggestion_json=NULL WHERE id=?").run(id).changes)) throw new AppError("question_missing", "No such question", 404);
    return this.get(id)!;
  }

  remove(id: number): void {
    this.db.prepare("DELETE FROM scoped_answers WHERE question_id=?").run(id);
    if (!Number(this.db.prepare("DELETE FROM questions WHERE id=?").run(id).changes)) throw new AppError("question_missing", "No such question", 404);
    event(this.db, "question.removed", "question", String(id), {}, this.now());
  }

  /**
   * Answers for a form's fields. An explicit answer given for a field name wins (the per-
   * application override); otherwise the bank answers it, by the question's scope for this
   * target. A field the bank has never seen is added unanswered. `unanswered` lists every
   * field still without an answer.
   */
  resolve(fields: FormField[], explicit: Record<string, string>, seenIn: Omit<NonNullable<Question["seenIn"]>, "field">, target: Target): Resolution {
    const answers: Record<string, string> = {};
    const unanswered: Resolution["unanswered"] = [];
    const added: number[] = [];
    const sources: Record<string, AnswerSource> = {};
    for (const field of fields) {
      if (NOT_QUESTIONS.has(field.type)) continue;
      if (explicit[field.name] !== undefined && explicit[field.name] !== "") { answers[field.name] = explicit[field.name]!; sources[field.name] = { kind: "given" }; continue; }
      const { question, created } = this.add({ question: field.label || field.name, answerType: field.type, options: field.options ?? [], seenIn: { ...seenIn, field: field.name } });
      if (created) added.push(question.id);
      // The same question asked in other words, already answered, answers this one.
      const filled = question.answer === null && question.scope === "everywhere" ? this.autoFill(question.id) : null;
      const found = this.answerFor(filled ?? question, target);
      if (found.scopeKey !== null && !this.scopedAnswer(question.id, question.scope, found.scopeKey) && field.required) {
        // Listed under its company or application, so the Answers page can show who asked.
        this.#putScoped(question, found.scopeKey, scopeLabel(question.scope, target), null, null, "form", null);
      }
      if (found.answer === null) unanswered.push({ questionId: question.id, field: field.name, question: question.question, required: field.required,
        scope: question.scope, scopeKey: found.scopeKey, declined: found.declined });
      else {
        answers[field.name] = fillText(question.answerType, found.answer);
        sources[field.name] = { kind: "bank", scope: question.scope, ...(found.answeredBy ? { answeredBy: found.answeredBy } : {}) };
      }
    }
    return { answers, unanswered, added, sources };
  }
}

/** The answer checked against the question's type and options, as it will be stored. */
export function validAnswer(question: Question, answer: Answer): Answer {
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
