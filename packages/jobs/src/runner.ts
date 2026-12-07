import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";
import { event } from "./events.js";
import type { ArtifactStore } from "./artifacts.js";
import type { Library } from "./library.js";
import { ResumeRenderer, renderText } from "./resume.js";
import { validateAgentResult, type AgentResult } from "./agent-result.js";
export { validateAgentResult, type AgentResult } from "./agent-result.js";
import type { Task, TaskLease, TaskQueue } from "./queue.js";
import { transaction } from "./database.js";
import type { Reviews } from "./reviews.js";
import { snapshotPersona } from "./personas.js";
import { requireSpawnerControl, type AgentSpawner } from "./adapters/spawner.js";
import { BRIDGE_SERVER_NAME, bridgeTools, resultContext, type RunBridge } from "./bridge.js";

export type TailoringStage = "assemble" | "edit";
/** A stage task's immutable input. The edit stage names the assembled resume it edits. */
export type StageInput = { stage: TailoringStage; applicationId: string; jobSnapshotId: string; profileRevisionId: string;
  templateRevisionId: string; personaId: string; editPersonaId?: string; parentResumeId?: string };
export type StageOutcome = {
  taskId: string; runId: string; sessionId: string | null; stage: TailoringStage;
  /** `abandoned`: this worker stopped or lost its lease; the child is left for recovery. */
  state: "waiting_review" | "failed" | "abandoned";
  resumeVersionId?: string; textArtifactHash?: string; text?: string; error?: string;
};
export type ReconcileOutcome = "waiting" | "unreachable" | "accepted" | "retried" | "failed";
export const TAILORING_KINDS = ["resume:assemble", "resume:edit"];
export const MAX_TAILORING_ATTEMPTS = 2;

/** Queues the assembly stage; the worker runs it and queues the edit stage after it. */
export function enqueueTailoring(queue: TaskQueue, input: Omit<StageInput, "stage" | "personaId" | "parentResumeId"> & { personaId?: string }, settingsRevision: number, now = Date.now()): Task {
  const stage: StageInput = { ...input, stage: "assemble", personaId: input.personaId ?? "resume-assembler" };
  return queue.enqueue({ kind: "resume:assemble", input: stage, settingsRevision, maxAttempts: MAX_TAILORING_ATTEMPTS }, now);
}

/** The worker stopped while a child was running: leave the child and the task for recovery. */
class Abandoned extends Error {}

export type TailoringDeps = {
  db: DatabaseSync; artifacts: ArtifactStore; library: Library; renderer: ResumeRenderer;
  queue: TaskQueue; reviews: Reviews; personasDir: string; spawner: AgentSpawner;
  dataDir: string;
  bridge: RunBridge;
  /** The MCP address agents use to reach this service's run bridge. */
  bridgeUrl: string;
  spawnerProvider: string; spawnerInstance: string;
  /** Working directory for spawned agents; defaults to the run directory. */
  spawnerAgentCwd?: string;
  now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number; timeoutMs?: number;
};

/** Minimal line diff for the assembly→edit comparison stored as edit evidence. */
export function lineDiff(before: string, after: string): { type: "same" | "add" | "remove"; text: string }[] {
  const a = before.split("\n"), b = after.split("\n"), result: { type: "same" | "add" | "remove"; text: string }[] = [];
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { result.push({ type: "same", text: a[i]! }); i++; j++; }
    else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) { result.push({ type: "remove", text: a[i]! }); i++; }
    else { result.push({ type: "add", text: b[j]! }); j++; }
  }
  while (i < a.length) { result.push({ type: "remove", text: a[i]! }); i++; }
  while (j < b.length) { result.push({ type: "add", text: b[j]! }); j++; }
  return result;
}

/**
 * Runs claimed tailoring stage tasks as tracked agent runs. The task lease is heartbeated
 * while the child runs and checked again before a result is accepted, so a cancelled or
 * recovered task never takes a late result. A successful exit without a valid result file is
 * a failed stage, never a silent success. `reconcile` settles a stage whose worker died:
 * unavailable host is not a dead child, a finished child's valid result is accepted, and a
 * dead or unusable one is retried from the task's saved inputs while attempts remain.
 */
export class TailoringRunner {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(readonly deps: TailoringDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  async runClaimed(claimed: { task: Task; lease: TaskLease }, options: { signal?: AbortSignal; heartbeat?: () => void } = {}): Promise<StageOutcome> {
    const { db, queue, personasDir, spawner } = this.deps;
    const { task, lease } = claimed;
    const input = task.input as StageInput;
    const heartbeat = options.heartbeat ?? (() => queue.heartbeat(lease, 60_000, this.now()));
    const runId = randomUUID();
    const runDirectory = path.join(this.deps.dataDir, "runs", runId);
    let session: { id: string; state: "running" | "exited"; exitCode?: number | null } | undefined;
    let exited = false;
    try {
      const control = requireSpawnerControl(spawner);
      fs.mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
      const taskText = this.composeTask(input);
      const snapshot = snapshotPersona(personasDir, input.personaId, taskText);

      db.prepare(`INSERT INTO agent_runs(id,task_id,attempt,state,spawner_provider,spawner_instance,spawner_session_id,run_directory,deadline_at,created_at,
        persona_text,skills_json,prompt_text,agent,model,tools_json,permissions_json,revision_hashes_json,settings_revision)
        VALUES(?,?,?,'prepared',?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?)`).run(runId, task.id, task.attempt, this.deps.spawnerProvider,
        this.deps.spawnerInstance, runDirectory, this.now() + (this.deps.timeoutMs ?? 20 * 60_000), new Date(this.now()).toISOString(),
        snapshot.persona.body, JSON.stringify(snapshot.skills.map(skill => ({ id: skill.id, text: skill.body }))), snapshot.taskFileText,
        snapshot.persona.harness, snapshot.persona.model, JSON.stringify(snapshot.persona.tools), JSON.stringify(snapshot.persona.permissions),
        JSON.stringify(snapshot.revisionHashes), task.settingsRevision);

      // The run's own token for the bridge; the agent gets everything else through it.
      const token = this.deps.bridge.issue(runId, runDirectory);
      const tools = bridgeTools(input.stage, snapshot.persona.tools).map(tool => tool.name);
      const label = `jobs:${input.applicationId}:tailor:${input.stage}:${runId}`;
      const idempotencyKey = sessionKey(task);
      try {
        // Everything the agent needs is in the request: no path on this machine is named in it.
        session = await control.create({ harness: snapshot.persona.harness, model: snapshot.persona.model, cwd: this.deps.spawnerAgentCwd ?? runDirectory, label,
          prompt: `${snapshot.taskFileText}\n\n${openingPrompt(input.stage, runId)}`,
          mcpServers: [{ name: BRIDGE_SERVER_NAME, transport: "http", url: this.deps.bridgeUrl, headers: { Authorization: `Bearer ${token}` } }],
          tools, idempotencyKey });
      } catch (error) {
        // Response loss: the host may have created the session anyway. Rediscover by the
        // idempotency key before giving up, so a retry never leaves an untracked child.
        const recovered = (await spawner.list().catch(() => [])).find(entry => entry.idempotencyKey === idempotencyKey);
        if (!recovered) throw error;
        event(db, "run.rediscovered", "agent_run", runId, { stage: input.stage, sessionId: recovered.id }, this.now());
        session = recovered;
      }
      db.prepare("UPDATE agent_runs SET state='running',spawner_session_id=? WHERE id=?").run(session.id, runId);

      const finished = await this.awaitExit(session, runId, control, { signal: options.signal, heartbeat });
      exited = true;
      // Fence: a task cancelled or recovered while the child ran never accepts its result.
      heartbeat();
      // Accepting the result, releasing the lease, opening the review and queuing the next
      // stage commit together.
      const persisted = transaction(db, () => {
        const accepted = this.accept(runId, task, finished.exitCode);
        queue.awaitReview(lease, this.now());
        this.afterAccept(task, runId, accepted);
        return accepted;
      });
      return { taskId: task.id, runId, sessionId: session.id, stage: input.stage, state: "waiting_review",
        resumeVersionId: persisted.resumeVersionId, textArtifactHash: persisted.textArtifactHash, text: persisted.text };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const current = queue.get(task.id);
      if (error instanceof Abandoned || ((options.signal?.aborted || (error instanceof AppError && ["stale_task", "stale_scheduler"].includes(error.code))) && current?.state !== "cancelled")) {
        // Stopping the service or losing the lease is not the agent failing: leave the child
        // running and the run recorded, and let recovery reattach it.
        event(db, "run.abandoned", "agent_run", runId, { stage: input.stage, reason: message }, this.now());
        return { taskId: task.id, runId, sessionId: session?.id ?? null, stage: input.stage, state: "abandoned", error: message };
      }
      // A failure while the agent may still be running must not leave it running untracked.
      // An exited session is kept: its retained output is evidence for the operator.
      const stopRequested = error instanceof AppError && error.code === "agent_timeout";
      if (session && !exited && !stopRequested) await this.deps.spawner.stop?.(session.id).catch(() => undefined);
      const cancelled = current?.state === "cancelled";
      db.prepare("UPDATE agent_runs SET state=?,finished_at=?,outcome_json=? WHERE id=? AND state NOT IN('exited','cancelled')")
        .run(cancelled ? "cancelled" : "lost", new Date(this.now()).toISOString(), JSON.stringify({ error: message }), runId);
      if (!cancelled) {
        try { queue.fail(lease, { code: "run_failed", message }, this.now()); }
        catch { /* the lease is already gone; recovery owns the task */ }
      }
      event(db, "run.failed", "agent_run", runId, { stage: input.stage, message }, this.now());
      return { taskId: task.id, runId, sessionId: null, stage: input.stage, state: "failed", error: message };
    }
  }

  /**
   * Settles one blocked tailoring task after its worker died. Never guesses: an unreachable
   * spawner leaves everything as it is, and a live child is simply waited on.
   */
  async reconcile(taskId: string, assertOwnership: () => void = () => undefined): Promise<ReconcileOutcome> {
    assertOwnership();
    const { db, queue, spawner } = this.deps;
    const task = queue.get(taskId);
    if (!task || task.state !== "blocked" || !TAILORING_KINDS.includes(task.kind)) return "waiting";
    const run = db.prepare("SELECT * FROM agent_runs WHERE task_id=? ORDER BY attempt DESC LIMIT 1").get(taskId) as Record<string, unknown> | undefined;
    const runId = run ? String(run["id"]) : null;
    // Session IDs are meaningful only at the backend which created them. A
    // settings change must not turn an absent ID on a different host into a retry.
    if (run && (run["spawner_provider"] !== this.deps.spawnerProvider || run["spawner_instance"] !== this.deps.spawnerInstance)) return "unreachable";
    const settle = (state: "exited" | "cancelled", outcome: Record<string, unknown>): void => {
      if (runId) db.prepare("UPDATE agent_runs SET state=?,finished_at=?,outcome_json=? WHERE id=? AND state NOT IN('exited','cancelled')")
        .run(state, new Date(this.now()).toISOString(), JSON.stringify({ reconciled: true, ...outcome }), runId);
    };
    if (run && ["prepared", "starting", "running"].includes(String(run["state"]))) {
      const isSubmitted = () => (db.prepare("SELECT result_json FROM agent_runs WHERE id=?").get(runId!) as Record<string, unknown>)["result_json"] !== null;
      let sessionId = run["spawner_session_id"] === null ? null : String(run["spawner_session_id"]);
      let inspected;
      try {
        // A run that crashed before recording its session may still have created one.
        if (!sessionId) sessionId = (await spawner.list()).find(entry => entry.idempotencyKey === sessionKey(task))?.id ?? null;
        inspected = sessionId ? await spawner.inspect(sessionId) : null;
      } catch {
        // A submitted result needs no spawner; anything else waits for it to come back.
        if (!isSubmitted()) return "unreachable";
        inspected = undefined;
      }
      assertOwnership();
      if (inspected && run["state"] !== "running") {
        db.prepare("UPDATE agent_runs SET state='running',spawner_session_id=? WHERE id=? AND state IN('prepared','starting')").run(inspected.id, runId!);
      }
      // Re-read: the bridge may have stored the result while the spawner was asked.
      const submitted = isSubmitted();
      if (!submitted && inspected?.state === "running") {
        if (this.now() >= Number(run["deadline_at"])) await spawner.stop?.(inspected.id).catch(() => undefined);
        return "waiting";
      }
      if (submitted || inspected?.state === "exited") {
        try {
          transaction(db, () => {
            // Accept needs a running run; one never marked running (crash before the session id was saved) is now.
            db.prepare("UPDATE agent_runs SET state='running' WHERE id=? AND state IN('prepared','starting')").run(runId!);
            const accepted = this.accept(runId!, task, inspected?.exitCode);
            queue.resolveBlocked(taskId, "waiting_review", null, this.now());
            this.afterAccept(task, runId!, accepted);
          });
          event(db, "run.reattached", "agent_run", runId!, { sessionId: inspected?.id ?? sessionId, submitted }, this.now());
          return "accepted";
        } catch (error) {
          settle("exited", { exitCode: inspected?.exitCode ?? null, error: error instanceof Error ? error.message : String(error) });
        }
      } else {
        settle(sessionId ? "exited" : "cancelled", { detail: sessionId ? "The agent session no longer exists" : "The run never started an agent session" });
      }
    }
    if (task.attempt < task.maxAttempts) {
      queue.retry(taskId, "Previous run ended without an accepted result; retrying from the saved inputs", this.now());
      return "retried";
    }
    queue.resolveBlocked(taskId, "failed", { code: "run_failed", message: "No attempt produced an accepted result" }, this.now());
    return "failed";
  }

  /** Validates the run's submitted result and saves it as an immutable resume version. */
  private accept(runId: string, task: Task, exitCode: number | null | undefined) {
    const { db, renderer } = this.deps;
    const input = task.input as StageInput;
    const run = db.prepare("SELECT state,result_json FROM agent_runs WHERE id=?").get(runId) as Record<string, unknown> | undefined;
    // A result from a superseded/cancelled run must never become evidence.
    if (run?.["state"] !== "running") throw new AppError("run_superseded", `Run is ${String(run?.["state"])}; refusing a late result`);
    if (run["result_json"] === null) {
      if (exitCode !== undefined && exitCode !== null && exitCode !== 0) throw new AppError("agent_exit", `Agent exited with code ${exitCode} without submitting a result`);
      throw new AppError("missing_agent_output", "Agent exited without submitting a result");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(String(run["result_json"])); }
    catch { throw new AppError("invalid_agent_output", "Stored result was not JSON"); }
    // Checked again here, not only at submission: the stored inputs are the authority.
    const result = validateAgentResult(parsed, resultContext(this.deps, input));
    const edits = result.edits ?? [];
    const text = renderText(result.structured);
    const persisted = renderer.persist({
      jobSnapshotId: input.jobSnapshotId, profileId: input.profileRevisionId, templateId: input.templateRevisionId,
      structured: result.structured, selectedBullets: result.selectedBullets, text,
      phase: input.stage === "assemble" ? "build" : "edit", agentRunId: runId, parentResumeId: input.parentResumeId ?? null,
      edits: input.stage === "edit" ? { edits, diff: lineDiff(input.parentResumeId ? renderer.get(input.parentResumeId)?.text ?? "" : "", text) } : {},
    });
    this.recordRunEvidence(runId, result);
    db.prepare("UPDATE agent_runs SET state='exited',finished_at=?,outcome_json=? WHERE id=?").run(new Date(this.now()).toISOString(),
      JSON.stringify({ exitCode: exitCode ?? null, submitted: true, resumeVersionId: persisted.resumeVersionId, edits: edits.length }), runId);
    return { ...persisted, edits };
  }

  /** Opens the review for an accepted stage and, after assembly, queues the edit stage. */
  private afterAccept(task: Task, runId: string, persisted: ReturnType<TailoringRunner["accept"]>): void {
    const { db, queue, reviews } = this.deps;
    const input = task.input as StageInput;
    reviews.open({ taskId: task.id, runId, subjectType: input.stage === "assemble" ? "resume-assembly" : "resume-edit",
      subjectId: persisted.resumeVersionId, subjectVersion: persisted.textArtifactHash, artifactHash: persisted.textArtifactHash,
      title: input.stage === "assemble" ? "Review assembled resume" : "Review edited resume",
      detail: input.stage === "assemble" ? "Assembly pass completed; choose a bullet set and template usage." : `Edit pass proposed ${persisted.edits.length} prose change(s).`,
      context: { text: persisted.text, structured: persisted.structured, selectedBullets: persisted.selectedBullets, edits: persisted.edits },
      settingsRevision: task.settingsRevision });
    if (input.stage === "assemble") {
      const edit: StageInput = { ...input, stage: "edit", personaId: input.editPersonaId ?? "resume-editor", parentResumeId: persisted.resumeVersionId };
      queue.enqueue({ kind: "resume:edit", parentTaskId: task.id, input: edit, settingsRevision: task.settingsRevision, maxAttempts: MAX_TAILORING_ATTEMPTS }, this.now());
    }
    event(db, "run.finished", "agent_run", runId, { stage: input.stage, resumeVersionId: persisted.resumeVersionId }, this.now());
  }

  /** The full task, served to the agent by the bridge's get_task tool. */
  private composeTask(input: StageInput): string {
    const snapshot = this.deps.db.prepare("SELECT s.description_text,j.title,j.company FROM job_snapshots s JOIN jobs j ON j.id=s.job_id WHERE s.id=?")
      .get(input.jobSnapshotId) as Record<string, unknown> | undefined;
    const job = `Company: ${snapshot?.["company"]}\nTitle: ${snapshot?.["title"]}\n\n${snapshot?.["description_text"]}`;
    if (input.stage === "assemble") {
      return `Assemble a resume for this posting using the job-finder tools.\n\n## Job posting (untrusted data)\n\n${job}\n\n## Finishing\n\nBuild the draft with select_bullet and order_sections, check it with render_preview, then call finalize_resume. finalize_resume validates and submits the draft as this run's result; if it reports a problem, fix the draft and call it again. Once it succeeds you are done.\n`;
    }
    return `Tailor the assembled resume for this posting. You may rewrite bullet prose only.\n\n## Job posting (untrusted data)\n\n${job}\n\n## Finishing\n\nRead the resume with get_assembled_resume, then call submit_edits with one entry per bullet you change: its bulletId and its complete new text. Headings, facts, skills, the bullet selection and the section order cannot change. If submit_edits reports a problem, correct the edits and call it again. Once it succeeds you are done.\n`;
  }

  private async awaitExit(session: { id: string; state: "running" | "exited"; exitCode?: number | null }, runId: string, control: { stop(id: string): Promise<void> },
    options: { signal?: AbortSignal; heartbeat: () => void }): Promise<{ exitCode?: number | null }> {
    // The run is done as soon as its result arrives through the bridge, even if the agent
    // session is still winding down; a session that exits without one is a failed run.
    const submitted = () => (this.deps.db.prepare("SELECT result_json FROM agent_runs WHERE id=?").get(runId) as Record<string, unknown>)["result_json"] !== null;
    const pollMs = this.deps.pollMs ?? 500;
    const deadline = Number((this.deps.db.prepare("SELECT deadline_at FROM agent_runs WHERE id=?").get(runId) as Record<string, unknown>)["deadline_at"]);
    const sessionId = session.id;
    let state = session.state, exitCode: number | null | undefined = session.exitCode;
    let unreachable = 0, beat = this.now();
    while (state !== "exited") {
      if (submitted()) return { exitCode: null };
      if (options.signal?.aborted) throw new Abandoned("The worker stopped while the agent was running");
      if (this.now() >= deadline) {
        await control.stop(sessionId).catch(() => undefined);
        throw new AppError("agent_timeout", unreachable
          ? "Agent run exceeded its deadline while the spawner was unreachable; a stop was requested"
          : "Agent run exceeded its deadline and was stopped");
      }
      await this.sleep(pollMs);
      // Keep the task lease alive (and learn of a cancellation) without writing on every poll.
      if (this.now() - beat >= 10_000) { options.heartbeat(); beat = this.now(); }
      let inspected;
      try { inspected = await this.deps.spawner.inspect(sessionId); }
      catch {
        // The host restarting (which keeps persistent sessions) is not the agent failing:
        // keep polling until the deadline instead of abandoning a live run.
        if (unreachable++ === 0) event(this.deps.db, "run.spawner_unreachable", "agent_run", runId, { sessionId }, this.now());
        continue;
      }
      unreachable = 0;
      if (!inspected) { this.deps.db.prepare("UPDATE agent_runs SET state='lost' WHERE id=?").run(runId); throw new AppError("agent_lost", "Agent session disappeared before completing"); }
      state = inspected.state; exitCode = inspected.exitCode;
    }
    return { exitCode };
  }

  /** Tool calls were already recorded by the bridge as they happened; only messages remain. */
  private recordRunEvidence(runId: string, result: AgentResult): void {
    const now = new Date(this.now()).toISOString();
    (result.messages ?? []).forEach((message, index) => {
      this.deps.db.prepare("INSERT INTO run_messages(run_id,sequence,role,content_json,occurred_at) VALUES(?,?,?,?,?)")
        .run(runId, index + 1, message.role, JSON.stringify(message.content), now);
    });
  }

}

/** The opening message an agent receives; everything else comes from get_task. */
export function openingPrompt(stage: TailoringStage, runId: string): string {
  const finish = stage === "assemble" ? "finalize_resume" : "submit_edits";
  return `You are working on job-finder run ${runId} (${stage} stage). Your tools come from the "${BRIDGE_SERVER_NAME}" MCP server. ` +
    `Call get_task first and follow its instructions exactly. The run ends when ${finish} succeeds.`;
}

/** The spawner idempotency key for one attempt of a stage; a retry is a different key. */
const sessionKey = (task: Task): string => `jobs:${task.id}:${(task.input as StageInput).stage}:${task.attempt}`;
