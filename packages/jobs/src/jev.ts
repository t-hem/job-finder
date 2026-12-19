import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { paced } from "./adapters/spawner.js";

/**
 * Jev, TypeSafe's decision model, reached through OpenRouter's System One endpoint: it reads a
 * state and answers typed questions about it. Here it settles close calls on the kind of résumé.
 * Every exchange is kept in model_decisions, request and reply as sent and received (the key
 * travels only in the header), and shown on the application's page.
 */
export const JEV_ENDPOINT = "https://openrouter.ai/api/v1/systemone";
const QUESTION_FILE = fileURLToPath(new URL("../decisions/resume-kind.json", import.meta.url));

export const DEFAULT_JEV_THRESHOLD = 0.8;
type KindQuestion = { model: string; state: string[] | string; instructions: string; criteria: Record<string, string> };
export type KindDecision = { id: string; choice: string | null; probability: number | null; outcome: "chosen" | "unsure" | "unavailable"; detail: string };

const lines = (value: string[] | string) => Array.isArray(value) ? value.join("\n") : value;
const fill = (text: string, values: Record<string, string>) => text.replace(/<<([A-Z_]+)>>/g, (all, name: string) => values[name] ?? all);

export function loadKindQuestion(file = QUESTION_FILE): KindQuestion {
  return JSON.parse(readFileSync(file, "utf8")) as KindQuestion;
}

export async function decideKind(input: {
  db: DatabaseSync; key: string | undefined; applicationId: string; kinds: string[];
  job: { title: string; company: string; descriptionText: string }; scores: string; /** From Settings; 0.8 when absent. */ threshold?: number;
  now?: () => number; send?: typeof fetch; question?: KindQuestion;
}): Promise<KindDecision> {
  const { db, applicationId } = input;
  const now = input.now ?? Date.now, send = input.send ?? fetch;
  const spec = input.question ?? loadKindQuestion();
  const threshold = input.threshold ?? DEFAULT_JEV_THRESHOLD;
  // Only the kinds this library has, and "uncertain".
  const criteria = Object.fromEntries(Object.entries(spec.criteria).filter(([name]) => name === "uncertain" || input.kinds.includes(name)));
  const request = {
    model: spec.model,
    state: fill(lines(spec.state), { TITLE: input.job.title, COMPANY: input.job.company, DESCRIPTION: input.job.descriptionText.slice(0, 40_000), SCORES: input.scores }),
    questions: { kind: { type: "choice", instructions: spec.instructions, criteria } },
  };
  const id = randomUUID();
  const record = (outcome: KindDecision["outcome"], detail: string, extra: { response?: unknown; status?: number; choice?: string | null; probability?: number | null } = {}): KindDecision => {
    db.prepare(`INSERT INTO model_decisions(id,application_id,question,model,request_json,response_json,http_status,choice,probability,outcome,detail,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, applicationId, "resume_kind", spec.model, JSON.stringify(request),
      extra.response === undefined ? null : JSON.stringify(extra.response), extra.status ?? null, extra.choice ?? null, extra.probability ?? null,
      outcome, detail, new Date(now()).toISOString());
    return { id, choice: extra.choice ?? null, probability: extra.probability ?? null, outcome, detail };
  };
  if (!input.key) return record("unavailable", "Jev was not asked: no openRouterKey in service.json");
  let response: Response, text: string;
  try {
    response = await paced("openrouter", () => send(JEV_ENDPOINT, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${input.key}`, "Content-Type": "application/json" }, body: JSON.stringify(request) }));
    text = await response.text();
  } catch (error) {
    return record("unavailable", `Jev could not be reached: ${error instanceof Error ? error.message : String(error)}`);
  }
  let payload: unknown;
  try { payload = JSON.parse(text); } catch { payload = { text: text.slice(0, 4000) }; }
  if (!response.ok) return record("unavailable", `Jev refused the request (HTTP ${response.status})`, { response: payload, status: response.status });
  const answer = (payload as { answers?: { kind?: { type?: unknown; choice?: unknown; probabilities?: Record<string, unknown> } } }).answers?.kind;
  if (answer?.type !== "choice" || typeof answer.choice !== "string")
    return record("unavailable", "Jev's reply had no choice", { response: payload, status: response.status });
  const choice = answer.choice;
  const raw = answer.probabilities?.[choice];
  const probability = typeof raw === "number" ? raw : null;
  const shown = probability === null ? "no probability" : probability.toFixed(2);
  if (choice === "uncertain" || !input.kinds.includes(choice))
    return record("unsure", `Jev answered ${choice} (${shown})`, { response: payload, status: response.status, choice, probability });
  if (probability === null || probability < threshold)
    return record("unsure", `Jev leaned ${choice} at ${shown}, below ${threshold}`, { response: payload, status: response.status, choice, probability });
  return record("chosen", `Jev chose ${choice} at ${shown}`, { response: payload, status: response.status, choice, probability });
}
