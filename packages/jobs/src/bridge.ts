import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";
import { transaction } from "./database.js";
import type { Library } from "./library.js";
import type { ResumeRenderer, StructuredResume } from "./resume.js";
import { DraftState, TOOLS } from "./tools.js";
import { checkResult, type StageEngine, type StageInput, type StageName } from "./stages.js";
import { checkAnswers } from "./answering.js";
import { bulletMeta } from "./eligibility.js";

/**
 * The run bridge: every agent session gets its own bearer token, and through it a small set
 * of jobs-owned tools for its stage only. The tools execute here, against this machine's
 * database, so the agent needs no access to the jobs data directory, and every call is
 * recorded in `tool_events` as it happens. The stage's result arrives through a submit tool,
 * is validated here and stored once on the run; nothing is read back from agent files.
 *
 * Any MCP-capable agent can use it: one spawned through a configured spawner, or one the
 * operator pastes the handoff into by hand.
 */

export type BridgeStage = StageName;
export type JsonSchema = Record<string, unknown>;
export type BridgeTool = { name: string; description: string; inputSchema: JsonSchema; required?: boolean };

const obj = (properties: Record<string, unknown> = {}, required: string[] = []): JsonSchema =>
  ({ type: "object", properties, required, additionalProperties: false });
const strings = { type: "array", items: { type: "string" } };

const GET_TASK: BridgeTool = { name: "get_task", required: true,
  description: "Read your full instructions for this stage: its prompt, rules, the job posting, how to finish, and any progress an earlier session already made. Call this first.",
  inputSchema: obj() };

/** Tools for each stage. `required` tools are always offered; the rest follow the stage prompt's list. */
export const STAGE_TOOLS: Record<BridgeStage, BridgeTool[]> = {
  assemble: [
    GET_TASK,
    { name: "list_templates", description: TOOLS["list_templates"]!.description, inputSchema: obj() },
    { name: "find_bullets", description: TOOLS["find_bullets"]!.description,
      inputSchema: obj({ tags: { ...strings, description: "Only bullets carrying one of these tags" }, limit: { type: "integer", minimum: 1, maximum: 50 } }) },
    { name: "select_bullet", description: TOOLS["select_bullet"]!.description,
      inputSchema: obj({ sectionId: { type: "string", description: "Optional: the bullet's source decides its section" }, bulletId: { type: "string" } }, ["bulletId"]) },
    { name: "find_skills", description: TOOLS["find_skills"]!.description, inputSchema: obj() },
    { name: "select_skills", description: TOOLS["select_skills"]!.description,
      inputSchema: obj({ skillIds: { ...strings, description: "Skill ids from find_skills, in the order to print them" } }, ["skillIds"]) },
    { name: "order_sections", description: TOOLS["order_sections"]!.description,
      inputSchema: obj({ order: { ...strings, description: "Every template section id exactly once" } }, ["order"]) },
    { name: "render_preview", description: TOOLS["render_preview"]!.description, inputSchema: obj() },
    { name: "finalize_resume", required: true,
      description: "Finish the stage: submit the current draft as its result. It is validated immediately; on success you are done.",
      inputSchema: obj() },
  ],
  edit: [
    GET_TASK,
    { name: "get_assembled_resume", required: true,
      description: "Read the assembled resume: its text, sections and each bullet's id and current prose.",
      inputSchema: obj() },
    { name: "submit_edits", required: true,
      description: "Finish the stage: submit prose edits to existing bullets. Each edit names a bulletId and its full new text. An empty list keeps the resume unchanged.",
      inputSchema: obj({ edits: { type: "array", items: obj({ bulletId: { type: "string" }, after: { type: "string", minLength: 1 },
        reason: { type: "string" } }, ["bulletId", "after"]) } }, ["edits"]) },
  ],
  answer: [
    GET_TASK,
    { name: "submit_answers", required: true,
      description: "Finish the stage: answer or decline every question you were given. Each answer names its questionId; a choice is one of its options exactly, a single checkbox \"true\" or \"false\", a list of checkboxes a list of options. Each decline names its questionId and why. It is validated immediately; on success you are done.",
      inputSchema: obj({
        answers: { type: "array", items: obj({ questionId: { type: "integer" }, answer: { anyOf: [{ type: "string" }, strings] } }, ["questionId", "answer"]) },
        declined: { type: "array", items: obj({ questionId: { type: "integer" }, reason: { type: "string", minLength: 1 } }, ["questionId", "reason"]) },
      }) },
  ],
};

/** Tools offered to one run: the stage's required tools plus the ones its prompt allows. */
export function bridgeTools(stage: BridgeStage, promptTools: string[]): BridgeTool[] {
  return STAGE_TOOLS[stage].filter(tool => tool.required || promptTools.includes(tool.name));
}

export type BridgeDeps = { db: DatabaseSync; library: Library; renderer: ResumeRenderer; engine: () => StageEngine; now?: () => number };
type Row = Record<string, unknown>;
export type Caller = { run: Row; session: Row };

/**
 * Serves the tools for whichever stage a session's token belongs to. Every call is recorded
 * in `tool_events` against the stage and session, and refreshes the session's liveness. A
 * stage's draft lives in its recorded calls, so a new session continues where the last one
 * stopped.
 */
export class RunBridge {
  private readonly now: () => number;
  private readonly drafts = new Map<string, DraftState>();
  constructor(readonly deps: BridgeDeps) { this.now = deps.now ?? Date.now; }

  authenticate(token: string | undefined): Caller { return this.deps.engine().authenticate(token); }

  tools(caller: Caller): BridgeTool[] {
    return bridgeTools(stageOf(caller.run), JSON.parse(String(caller.run["tools_json"])) as string[]);
  }

  /** Runs one tool call for the caller's stage and records it, whatever its outcome. */
  call(caller: Caller, name: string, args: Record<string, unknown>): unknown {
    const engine = this.deps.engine();
    engine.touch(caller.session);
    let result: unknown, failure: AppError | null = null;
    try {
      if (!this.tools(caller).some(tool => tool.name === name)) throw new AppError("unknown_tool", `Tool ${name} is not available in this stage`);
      result = this.execute(caller, name, args);
    } catch (error) {
      failure = error instanceof AppError ? error : new AppError("tool_failed", error instanceof Error ? error.message : String(error));
    }
    this.record(caller, name, args, failure ? { error: { code: failure.code, message: failure.message } } : result, failure ? "rejected" : "succeeded");
    if (failure) throw failure;
    return result;
  }

  private execute(caller: Caller, name: string, args: Record<string, unknown>): unknown {
    const { run, session } = caller, stage = stageOf(run), input = this.deps.engine().input(run), engine = this.deps.engine;
    switch (name) {
      case "get_task": return { stage, instructions: String(run["instructions"]), tools: this.tools(caller).map(tool => tool.name), progress: this.progress(run, session) };
      case "get_assembled_resume": return this.assembled(input);
      case "submit_edits": return this.submitEdits(caller, input, args);
      case "submit_answers": {
        if (!input.answering) throw new AppError("answer_task_missing", "This stage has no questions to answer");
        const checked = checkAnswers(this.deps.db, input.answering, args);
        const { closed, answered, declined } = transaction(this.deps.db, () => engine().completeAnswers(run, checked));
        this.deps.engine().stopSessions(closed);
        return { submitted: true, done: true, answered, declined };
      }
      case "finalize_resume": {
        const built = TOOLS["finalize_resume"]!.run(this.draft(String(run["id"]), input), {}) as { structured: StructuredResume; selectedBullets: unknown[]; text?: string };
        this.submit(caller, { structured: built.structured, selectedBullets: built.selectedBullets });
        return { submitted: true, done: true, text: String(built.text ?? "") };
      }
      default: return TOOLS[name]!.run(this.draft(String(run["id"]), input), args);
    }
  }

  /** What earlier sessions already did, so a resumed session continues instead of restarting. */
  private progress(run: Row, session: Row) {
    const runId = String(run["id"]);
    const calls = this.deps.db.prepare("SELECT tool_id,state FROM tool_events WHERE stage_run_id=? ORDER BY sequence").all(runId) as Row[];
    const base = { session: Number(session["sequence"]), earlierToolCalls: calls.length };
    if (stageOf(run) !== "assemble" || !calls.length) return base;
    const draft = this.draft(runId, this.deps.engine().input(run));
    const preview = TOOLS["render_preview"]!.run(draft, {}) as Record<string, unknown>;
    return { ...base, draft: preview, note: "The draft above already includes every bullet selected and section order set so far." };
  }

  /** The stage's draft, rebuilt from its own recorded tool calls (from any session). */
  private draft(runId: string, input: StageInput): DraftState {
    let draft = this.drafts.get(runId);
    if (draft) return draft;
    if (!input.profileRevisionId || !input.templateRevisionId) throw new AppError("not_a_resume_stage", "This stage has no résumé draft");
    draft = new DraftState(this.deps.library, input.jobSnapshotId, input.profileRevisionId, input.templateRevisionId, input.target ?? undefined);
    const replay = this.deps.db.prepare("SELECT tool_id,request_json FROM tool_events WHERE stage_run_id=? AND state='succeeded' AND tool_id IN('select_bullet','select_skills','order_sections') ORDER BY sequence").all(runId);
    for (const row of replay) TOOLS[String(row["tool_id"])]!.run(draft, JSON.parse(String(row["request_json"])) as Record<string, unknown>);
    this.drafts.set(runId, draft);
    return draft;
  }

  private assembled(input: StageInput) {
    const parent = input.parentResumeId ? this.deps.renderer.get(input.parentResumeId) : null;
    if (!parent) throw new AppError("parent_missing", "This edit stage has no assembled resume");
    const bullets = lineBullets(parent).map(({ sectionId, index, bulletId, revisionId }) => {
      const revision = this.deps.library.bullet(revisionId);
      const meta = revision ? bulletMeta(revision) : null;
      // Evidence and qualifiers are for keeping a rewrite honest; they never go in the résumé.
      return { sectionId, bulletId, prose: parent.structured.sections.find(section => section.id === sectionId)!.lines[index]!,
        source: meta?.source?.name ?? null, approximateFigures: meta?.approximateMetrics ?? false, evidence: meta?.evidence ?? null };
    });
    return { text: parent.text, target: parent.structured.target ?? null, sections: parent.structured.sections.map(section => ({ id: section.id, title: section.title, lines: section.lines })), bullets };
  }

  private submitEdits(caller: Caller, input: StageInput, args: Record<string, unknown>) {
    const parent = input.parentResumeId ? this.deps.renderer.get(input.parentResumeId) : null;
    if (!parent) throw new AppError("parent_missing", "This edit stage has no assembled resume");
    if (!Array.isArray(args["edits"])) throw new AppError("invalid_tool_input", "edits must be a list");
    const structured: StructuredResume = JSON.parse(JSON.stringify(parent.structured)) as StructuredResume;
    const edits = (args["edits"] as unknown[]).map(entry => {
      const edit = entry as Record<string, unknown>;
      if (!edit || typeof edit["bulletId"] !== "string" || typeof edit["after"] !== "string" || !edit["after"].trim()) {
        throw new AppError("invalid_tool_input", "Each edit needs a bulletId and non-empty after text");
      }
      const placed = lineBullets(parent).find(candidate => candidate.bulletId === edit["bulletId"]);
      if (!placed) throw new AppError("unknown_bullet", `Bullet ${String(edit["bulletId"])} is not in the assembled resume`);
      const section = structured.sections.find(candidate => candidate.id === placed.sectionId)!;
      const before = section.lines[placed.index]!;
      section.lines[placed.index] = String(edit["after"]);
      return { bulletId: placed.bulletId, before, after: String(edit["after"]), ...(typeof edit["reason"] === "string" ? { reason: edit["reason"] } : {}) };
    }).filter(edit => edit.before !== edit.after);
    this.submit(caller, { structured, selectedBullets: parent.selectedBullets, edits });
    return { submitted: true, done: true, edits: edits.length };
  }

  /**
   * Validates the result against the stage's stored inputs, then stores it and completes the
   * stage in one transaction. A rejected result is a tool error the agent can correct.
   */
  private submit(caller: Caller, result: Record<string, unknown>): void {
    const engine = this.deps.engine(), run = caller.run;
    const checked = checkResult(this.deps, stageOf(run), engine.input(run), result);
    const { closed } = transaction(this.deps.db, () => engine.complete(run, checked));
    this.drafts.delete(String(run["id"]));
    engine.stopSessions(closed);
  }

  private record(caller: Caller, toolId: string, request: unknown, result: unknown, state: "succeeded" | "rejected"): void {
    const runId = String(caller.run["id"]);
    transaction(this.deps.db, () => {
      const sequence = Number((this.deps.db.prepare("SELECT coalesce(max(sequence),0)+1 AS n FROM tool_events WHERE stage_run_id=?").get(runId) as Row)["n"]);
      this.deps.db.prepare(`INSERT INTO tool_events(stage_run_id,session_id,sequence,tool_id,tool_version,request_json,result_json,state,occurred_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(runId, String(caller.session["id"]), sequence, toolId, TOOLS[toolId]?.version ?? "bridge-1",
        JSON.stringify(request ?? {}), JSON.stringify(result ?? null), state, new Date(this.now()).toISOString());
    });
  }
}

const stageOf = (run: Row): StageName => String(run["stage"]) as StageName;

/** Each bullet line of a stored résumé with its revision: by its item mapping, or (older résumés) by its prose. */
function lineBullets(resume: { structured: StructuredResume; selectedBullets: { bulletId: string; revisionId: string; prose: string }[] }) {
  return resume.structured.sections.flatMap(section => section.lines.flatMap((line, index) => {
    const item = section.items?.[index];
    const bullet = item ? { bulletId: item.bulletId, revisionId: item.revisionId } : resume.selectedBullets.find(entry => entry.prose === line);
    return bullet ? [{ sectionId: section.id, index, bulletId: bullet.bulletId, revisionId: bullet.revisionId }] : [];
  }));
}
