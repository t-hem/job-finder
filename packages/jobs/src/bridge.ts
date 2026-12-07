import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";
import { event } from "./events.js";
import { transaction } from "./database.js";
import type { Library } from "./library.js";
import type { ResumeRenderer, StructuredResume } from "./resume.js";
import { DraftState, TOOLS } from "./tools.js";
import { validateAgentResult, type AgentResultContext } from "./agent-result.js";

/**
 * The run bridge: every agent run gets its own bearer token, and through it a small set of
 * jobs-owned tools for that run only. The tools execute here, against this machine's
 * database, so the agent needs no access to the jobs data directory, and every call is
 * recorded in `tool_events` as it happens. The run's result arrives through a submit tool,
 * is validated here and stored once on the run; nothing is read back from agent files.
 *
 * Any MCP-capable agent can use it: one spawned through a configured spawner, or one the
 * operator pastes the handoff into by hand.
 */

export type BridgeStage = "assemble" | "edit";
export type JsonSchema = Record<string, unknown>;
export type BridgeTool = { name: string; description: string; inputSchema: JsonSchema; required?: boolean };
export type RunInput = { stage: BridgeStage; applicationId: string; jobSnapshotId: string; profileRevisionId: string;
  templateRevisionId: string; personaId: string; parentResumeId?: string };

const obj = (properties: Record<string, unknown> = {}, required: string[] = []): JsonSchema =>
  ({ type: "object", properties, required, additionalProperties: false });
const strings = { type: "array", items: { type: "string" } };

const GET_TASK: BridgeTool = { name: "get_task", required: true,
  description: "Read your full instructions for this run: persona, rules, the job posting and how to finish. Call this first.",
  inputSchema: obj() };

/** Tools for each stage. `required` tools are always offered; the rest follow the persona's list. */
export const STAGE_TOOLS: Record<BridgeStage, BridgeTool[]> = {
  assemble: [
    GET_TASK,
    { name: "list_templates", description: TOOLS["list_templates"]!.description, inputSchema: obj() },
    { name: "find_bullets", description: TOOLS["find_bullets"]!.description,
      inputSchema: obj({ tags: { ...strings, description: "Only bullets carrying one of these tags" }, limit: { type: "integer", minimum: 1, maximum: 50 } }) },
    { name: "select_bullet", description: TOOLS["select_bullet"]!.description,
      inputSchema: obj({ sectionId: { type: "string" }, bulletId: { type: "string" } }, ["sectionId", "bulletId"]) },
    { name: "order_sections", description: TOOLS["order_sections"]!.description,
      inputSchema: obj({ order: { ...strings, description: "Every template section id exactly once" } }, ["order"]) },
    { name: "render_preview", description: TOOLS["render_preview"]!.description, inputSchema: obj() },
    { name: "finalize_resume", required: true,
      description: "Finish the run: submit the current draft as this run's result. It is validated immediately; on success you are done.",
      inputSchema: obj() },
  ],
  edit: [
    GET_TASK,
    { name: "get_assembled_resume", required: true,
      description: "Read the assembled resume: its text, sections and each bullet's id and current prose.",
      inputSchema: obj() },
    { name: "submit_edits", required: true,
      description: "Finish the run: submit prose edits to existing bullets. Each edit names a bulletId and its full new text. An empty list keeps the resume unchanged.",
      inputSchema: obj({ edits: { type: "array", items: obj({ bulletId: { type: "string" }, after: { type: "string", minLength: 1 },
        reason: { type: "string" } }, ["bulletId", "after"]) } }, ["edits"]) },
  ],
};

/** Tools offered to one run: the stage's required tools plus the persona's allowed ones. */
export function bridgeTools(stage: BridgeStage, personaTools: string[]): BridgeTool[] {
  return STAGE_TOOLS[stage].filter(tool => tool.required || personaTools.includes(tool.name));
}

/** The name the run bridge is given in an agent's MCP configuration. */
export const BRIDGE_SERVER_NAME = "job-finder";
export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");
const TOKEN_FILE = "bridge-token";

export type BridgeDeps = { db: DatabaseSync; library: Library; renderer: ResumeRenderer; now?: () => number };
type RunRow = Record<string, unknown>;

export class RunBridge {
  private readonly now: () => number;
  private readonly drafts = new Map<string, DraftState>();
  constructor(readonly deps: BridgeDeps) { this.now = deps.now ?? Date.now; }

  /**
   * Issues the run's token. Only its hash is stored in the database; the token itself is kept
   * in the run directory (owner-only) so the operator can retrieve a manual handoff later.
   */
  issue(runId: string, runDirectory: string): string {
    const token = `jrt_${randomBytes(32).toString("base64url")}`;
    fs.writeFileSync(path.join(runDirectory, TOKEN_FILE), token, { mode: 0o600 });
    this.deps.db.prepare("UPDATE agent_runs SET bridge_token_hash=? WHERE id=?").run(hashToken(token), runId);
    return token;
  }
  token(runDirectory: string): string | null {
    try { return fs.readFileSync(path.join(runDirectory, TOKEN_FILE), "utf8").trim() || null; } catch { return null; }
  }

  /** The run a token belongs to, if that run can still take tool calls. */
  authenticate(token: string | undefined): RunRow {
    if (!token || !token.startsWith("jrt_")) throw new AppError("bridge_unauthorized", "A valid run token is required", 401);
    const run = this.deps.db.prepare("SELECT * FROM agent_runs WHERE bridge_token_hash=?").get(hashToken(token)) as RunRow | undefined;
    if (!run) throw new AppError("bridge_unauthorized", "A valid run token is required", 401);
    if (!["prepared", "starting", "running"].includes(String(run["state"]))) throw new AppError("bridge_closed", `This run is ${String(run["state"])}; it no longer accepts tool calls`, 410);
    if (this.now() >= Number(run["deadline_at"])) throw new AppError("bridge_closed", "This run has passed its deadline", 410);
    return run;
  }

  input(run: RunRow): RunInput {
    const task = this.deps.db.prepare("SELECT input_json FROM tasks WHERE id=?").get(String(run["task_id"])) as RunRow | undefined;
    if (!task) throw new AppError("bridge_closed", "The run's task no longer exists", 410);
    return JSON.parse(String(task["input_json"])) as RunInput;
  }
  tools(run: RunRow): BridgeTool[] {
    return bridgeTools(this.input(run).stage, JSON.parse(String(run["tools_json"])) as string[]);
  }

  /** Runs one tool call for the token's run and records it, whatever its outcome. */
  call(run: RunRow, name: string, args: Record<string, unknown>): unknown {
    const runId = String(run["id"]);
    const input = this.input(run);
    const offered = bridgeTools(input.stage, JSON.parse(String(run["tools_json"])) as string[]);
    let result: unknown, failure: AppError | null = null;
    try {
      if (!offered.some(tool => tool.name === name)) throw new AppError("unknown_tool", `Tool ${name} is not available to this run`);
      result = this.execute(run, input, name, args);
    } catch (error) {
      failure = error instanceof AppError ? error : new AppError("tool_failed", error instanceof Error ? error.message : String(error));
    }
    this.record(runId, name, args, failure ? { error: { code: failure.code, message: failure.message } } : result, failure ? "rejected" : "succeeded");
    if (failure) throw failure;
    return result;
  }

  private execute(run: RunRow, input: RunInput, name: string, args: Record<string, unknown>): unknown {
    if (result_submitted(run) && name !== "get_task") throw new AppError("result_submitted", "This run's result was already submitted; you are done");
    switch (name) {
      case "get_task": return { stage: input.stage, instructions: String(run["prompt_text"]), tools: this.tools(run).map(tool => tool.name) };
      case "get_assembled_resume": return this.assembled(input);
      case "submit_edits": return this.submitEdits(run, input, args);
      case "finalize_resume": {
        const built = TOOLS["finalize_resume"]!.run(this.draft(String(run["id"]), input), {}) as { structured: StructuredResume; selectedBullets: unknown[] };
        this.submit(String(run["id"]), input, { structured: built.structured, selectedBullets: built.selectedBullets });
        return { submitted: true, text: renderTextOf(built) };
      }
      default: return TOOLS[name]!.run(this.draft(String(run["id"]), input), args);
    }
  }

  /** The run's draft, rebuilt from its own recorded tool calls after a restart. */
  private draft(runId: string, input: RunInput): DraftState {
    let draft = this.drafts.get(runId);
    if (draft) return draft;
    draft = new DraftState(this.deps.library, input.jobSnapshotId, input.profileRevisionId, input.templateRevisionId);
    const replay = this.deps.db.prepare("SELECT tool_id,request_json FROM tool_events WHERE run_id=? AND state='succeeded' AND tool_id IN('select_bullet','order_sections') ORDER BY sequence").all(runId);
    for (const row of replay) TOOLS[String(row["tool_id"])]!.run(draft, JSON.parse(String(row["request_json"])) as Record<string, unknown>);
    this.drafts.set(runId, draft);
    return draft;
  }

  private assembled(input: RunInput) {
    const parent = input.parentResumeId ? this.deps.renderer.get(input.parentResumeId) : null;
    if (!parent) throw new AppError("parent_missing", "This edit run has no assembled resume");
    const bullets = parent.structured.sections.flatMap(section => section.lines.flatMap(line => {
      const bullet = parent.selectedBullets.find(entry => entry.prose === line);
      return bullet ? [{ sectionId: section.id, bulletId: bullet.bulletId, prose: line }] : [];
    }));
    return { text: parent.text, sections: parent.structured.sections.map(section => ({ id: section.id, title: section.title, lines: section.lines })), bullets };
  }

  private submitEdits(run: RunRow, input: RunInput, args: Record<string, unknown>) {
    const parent = input.parentResumeId ? this.deps.renderer.get(input.parentResumeId) : null;
    if (!parent) throw new AppError("parent_missing", "This edit run has no assembled resume");
    if (!Array.isArray(args["edits"])) throw new AppError("invalid_tool_input", "edits must be a list");
    const structured: StructuredResume = JSON.parse(JSON.stringify(parent.structured)) as StructuredResume;
    const edits = (args["edits"] as unknown[]).map(entry => {
      const edit = entry as Record<string, unknown>;
      if (!edit || typeof edit["bulletId"] !== "string" || typeof edit["after"] !== "string" || !edit["after"].trim()) {
        throw new AppError("invalid_tool_input", "Each edit needs a bulletId and non-empty after text");
      }
      const bullet = parent.selectedBullets.find(candidate => candidate.bulletId === edit["bulletId"]);
      if (!bullet) throw new AppError("unknown_bullet", `Bullet ${String(edit["bulletId"])} is not in the assembled resume`);
      const section = structured.sections.find(candidate => candidate.lines.includes(bullet.prose));
      if (!section) throw new AppError("unknown_bullet", `Bullet ${bullet.bulletId} has no line in the assembled resume`);
      section.lines = section.lines.map(line => line === bullet.prose ? String(edit["after"]) : line);
      return { bulletId: bullet.bulletId, before: bullet.prose, after: String(edit["after"]), ...(typeof edit["reason"] === "string" ? { reason: edit["reason"] } : {}) };
    }).filter(edit => edit.before !== edit.after);
    this.submit(String(run["id"]), input, { structured, selectedBullets: parent.selectedBullets, edits });
    return { submitted: true, edits: edits.length };
  }

  /**
   * Validates a result against the run's own stored inputs and stores it once. A rejected
   * result is returned to the agent as a tool error, so it can correct and resubmit.
   */
  submit(runId: string, input: RunInput, result: Record<string, unknown>): void {
    validateAgentResult(result, resultContext(this.deps, input));
    transaction(this.deps.db, () => {
      const run = this.deps.db.prepare("SELECT state,result_json FROM agent_runs WHERE id=?").get(runId) as RunRow | undefined;
      if (!run || !["prepared", "starting", "running"].includes(String(run["state"]))) throw new AppError("bridge_closed", "This run no longer accepts a result", 410);
      if (run["result_json"] !== null) throw new AppError("result_submitted", "This run's result was already submitted");
      this.deps.db.prepare("UPDATE agent_runs SET result_json=?,result_submitted_at=? WHERE id=?").run(JSON.stringify(result), new Date(this.now()).toISOString(), runId);
      event(this.deps.db, "run.result_submitted", "agent_run", runId, { stage: input.stage }, this.now());
    });
    this.drafts.delete(runId);
  }

  private record(runId: string, toolId: string, request: unknown, result: unknown, state: "succeeded" | "rejected"): void {
    transaction(this.deps.db, () => {
      const sequence = Number((this.deps.db.prepare("SELECT coalesce(max(sequence),0)+1 AS n FROM tool_events WHERE run_id=?").get(runId) as RunRow)["n"]);
      this.deps.db.prepare(`INSERT INTO tool_events(run_id,sequence,call_id,tool_id,tool_version,request_json,result_json,state,occurred_at)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(runId, sequence, `bridge-${sequence}`, toolId, TOOLS[toolId]?.version ?? "bridge-1",
        JSON.stringify(request ?? {}), JSON.stringify(result ?? null), state, new Date(this.now()).toISOString());
    });
  }
}

const result_submitted = (run: RunRow): boolean => {
  // Re-read: the row passed in was read when the call was authenticated.
  return run["result_json"] !== null && run["result_json"] !== undefined;
};
const renderTextOf = (built: unknown): string => String((built as { text?: unknown }).text ?? "");

/** Everything a result is checked against, read from stored revisions. */
export function resultContext(deps: { db: DatabaseSync; library: Library; renderer: ResumeRenderer }, input: Omit<RunInput, "applicationId" | "personaId">): AgentResultContext {
  const { db, library, renderer } = deps;
  const job = db.prepare("SELECT s.description_text,j.title FROM job_snapshots s JOIN jobs j ON j.id=s.job_id WHERE s.id=?").get(input.jobSnapshotId) as RunRow | undefined;
  const profile = library.profile(input.profileRevisionId), template = library.template(input.templateRevisionId);
  if (!job || !profile || !template) throw new AppError("invalid_agent_output", "The run's snapshot, profile or template revision no longer exists");
  const parent = input.parentResumeId ? renderer.get(input.parentResumeId) : null;
  if (input.stage === "edit" && !parent) throw new AppError("invalid_agent_output", "The edit pass has no assembled resume to compare against");
  return { stage: input.stage, jobSnapshotId: input.jobSnapshotId, job: { title: String(job["title"]), descriptionText: String(job["description_text"]) },
    profile, template, bullets: library.bullets(profile.id), ...(parent ? { parent: { structured: parent.structured, selectedBullets: parent.selectedBullets } } : {}) };
}
