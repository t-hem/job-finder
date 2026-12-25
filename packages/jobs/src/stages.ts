import { logProblem, logFailure } from "./journal.js";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { AppError } from "./errors.js";
import { event } from "./events.js";
import { transaction } from "./database.js";
import type { Library } from "./library.js";
import { renderText, type ResumeRenderer } from "./resume.js";
import { validateAgentResult, type AgentEdit, type AgentResult } from "./agent-result.js";
import { templateTarget } from "./eligibility.js";
import { AUTO_REASON, type Reviews } from "./reviews.js";
import { resumeArtifact, enterStage, finishStage, passStage } from "./history.js";
import { reviewPolicy, type Applications } from "./applications.js";
import type { SettingsStore } from "./store.js";
import type { ReviewPolicy, Settings } from "./settings.js";
import { snapshotStagePrompt } from "./stage-prompts.js";
import type { AgentSpawner, SpawnerCreateRequest, TaskReceipt } from "./adapters/spawner.js";
import { answerInstructions, storeAnswers, type AnswerResult, type AnswerTask } from "./answering.js";

/**
 * The stage lifecycle. A stage run is one unit of agent work for one application, with its
 * state and progress kept here. Nothing waits on an agent:
 *
 *   pending ──dispatch──▶ dispatched ──finish tool succeeds──▶ done
 *      ▲                     │  ╲
 *      └─create failed───────┘   ╲──cancel──▶ cancelled
 *
 * Dispatching sends one create request and returns. The agent then drives everything through
 * MCP calls; the call that submits the result also completes the stage, opens or auto-approves
 * its review and creates the next stage, in one transaction. A session that crashed, ran out
 * of tokens or was closed is simply replaced (resume or handoff): the new session gets a new
 * token, the old token stops working, and the stage's progress is rebuilt from its recorded
 * tool calls. Receipt lookup reconciles an uncertain create or checks an idle task before replacement.
 */

export type StageName = "assemble" | "edit" | "answer";
/** A résumé stage names its profile and template; an answering stage carries its questions. */
export type StageInput = { applicationId: string; jobSnapshotId: string; profileRevisionId?: string; templateRevisionId?: string; parentResumeId?: string;
  /** The kind of résumé, chosen before assembly and pinned for the chain; why it was chosen. */
  target?: string; targetReason?: string;
  answering?: AnswerTask };
/** A stage's prompt is the folder named after it in `stage-prompts/`. */
export type StageDefinition = { name: StageName; label: string; finishTool: string; next: StageName | null;
  /** Which review policy applies to this stage's output, if it is reviewed at all. */
  review: "resume" | null };

export const STAGES: Record<StageName, StageDefinition> = {
  // Assembly only feeds the edit stage, so its output is never reviewed on its own.
  assemble: { name: "assemble", label: "Assemble résumé", finishTool: "finalize_resume", next: "edit", review: null },
  edit: { name: "edit", label: "Edit résumé", finishTool: "submit_edits", next: null, review: "resume" },
  // Its answers are part of the prepared form, which is reviewed (or not) as the application.
  answer: { name: "answer", label: "Answer questions", finishTool: "submit_answers", next: null, review: null },
};
export const isStage = (value: unknown): value is StageName => typeof value === "string" && Object.hasOwn(STAGES, value);
export const ACTIVE_STATES = ["pending", "dispatched"];
export const MAX_AUTO_RESUMES = 3;
/** How long a run is quiet before Switchboard is asked whether its task stalled. */
export const STALL_CHECK_MS = 2 * 60_000;
/** Receipt statuses for a task Switchboard accepted but never started (refused at its gate). */
/** The name the run bridge is given in an agent's MCP configuration. */
export const BRIDGE_SERVER_NAME = "job-finder";
export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

export type Row = Record<string, unknown>;
export type SpawnerHandle = { spawner: AgentSpawner; provider: string; instance: string };
export type StageDeps = {
  submissionSecret:string;
  db: DatabaseSync; store: SettingsStore; library: Library; renderer: ResumeRenderer; reviews: Reviews; applications: Applications;
  /** The configured spawner, rebuilt when settings change; null when it cannot be built (no token). */
  spawner: () => SpawnerHandle | null;
  /** The MCP address agents use to reach this service. */
  bridgeUrl: () => string;
  /** The tools a stage offers; supplied by the bridge so the two cannot disagree. */
  toolNames: (stage: StageName, promptTools: string[]) => string[];
  /** Where the stage prompts are read from: this app's `stage-prompts/` folder. */
  stagePromptsDir: string;
  now?: () => number;
};
export type Handoff = { stageRunId: string; sessionId: string; stage: StageName; prompt: string;
  mcp: { name: string; transport: "http"; url: string; headers: Record<string, string> }; setup: { claudeCode: string } };

export class StageEngine {
  readonly now: () => number;
  constructor(readonly deps: StageDeps) { this.now = deps.now ?? Date.now; }

  get(id: string): Row | null { return (this.deps.db.prepare("SELECT * FROM stage_runs WHERE id=?").get(id) as Row | undefined) ?? null; }
  input(run: Row): StageInput { return JSON.parse(String(run["input_json"])) as StageInput; }
  private settings(): { revision: number; value: Settings } { return this.deps.store.current(); }
  private iso(): string { return new Date(this.now()).toISOString(); }

  // ---------- creating work ----------

  /**
   * Starts tailoring for an application. Idempotent while work is in flight: an application
   * already being tailored returns its active stage instead of starting a second chain.
   */
  tailor(input: Omit<StageInput, "parentResumeId" | "answering"> & { profileRevisionId: string; templateRevisionId: string; target: string }): { stageRunId: string; created: boolean } {
    const { db } = this.deps;
    const template = this.deps.library.template(input.templateRevisionId);
    if (!template) throw new AppError("template_missing", "Template revision not found", 404);
    if (templateTarget(template) !== input.target) throw new AppError("target_mismatch", `Template ${template.templateId} is not a ${input.target} template`, 409);
    return transaction(db, () => {
      if (!db.prepare("SELECT 1 FROM applications WHERE id=?").get(input.applicationId)) throw new AppError("application_missing", "Application not found", 404);
      const snapshot = db.prepare("SELECT s.id FROM job_snapshots s JOIN applications a ON a.job_id=s.job_id WHERE s.id=? AND a.id=?").get(input.jobSnapshotId, input.applicationId);
      if (!snapshot) throw new AppError("snapshot_mismatch", "That capture does not belong to this application's job", 409);
      const active = db.prepare(`SELECT id FROM stage_runs WHERE application_id=? AND state IN('pending','dispatched') ORDER BY created_at DESC LIMIT 1`).get(input.applicationId);
      if (active) return { stageRunId: String(active["id"]), created: false };
      // A new chain replaces the old one: a résumé still waiting for review is no longer the one to approve.
      for (const item of db.prepare("SELECT id FROM attention_items WHERE application_id=? AND subject_type='resume' AND state='open'").all(input.applicationId))
        this.deps.reviews.resolve(String(item["id"]), "Replaced: the résumé was tailored again");
      // So is a form filled (or approved) with the old résumé: it can no longer be sent, and the
      // application waits only on the new résumé. Approving that fills the form again.
      const cancelled = db.prepare("UPDATE application_attempts SET state='cancelled' WHERE application_id=? AND state IN('draft','approved')").run(input.applicationId);
      if (Number(cancelled.changes)) {
        db.prepare("UPDATE applications SET state='review_required', updated_at=? WHERE id=? AND state IN('review_required','approved')").run(new Date(this.now()).toISOString(), input.applicationId);
        event(db, "application.approval_invalidated", "application", input.applicationId, { reason: "tailored_again" }, this.now());
      }
      return { stageRunId: this.#create("assemble", input, null), created: true };
    });
  }

  /**
   * Starts an answering stage for an application's form questions. An answering stage already
   * in flight is returned instead; any other stage in flight is refused (the questions then
   * wait for you).
   */
  answer(input: { applicationId: string; jobSnapshotId: string; task: AnswerTask }): { stageRunId: string; created: boolean } {
    const { db } = this.deps;
    return transaction(db, () => {
      const active = db.prepare(`SELECT id,stage FROM stage_runs WHERE application_id=? AND state IN('pending','dispatched') ORDER BY created_at DESC LIMIT 1`).get(input.applicationId);
      if (active?.["stage"] === "answer") return { stageRunId: String(active["id"]), created: false };
      if (active) throw new AppError("stage_active", `This application already has a ${String(active["stage"])} stage in flight`, 409);
      return { stageRunId: this.#create("answer", { applicationId: input.applicationId, jobSnapshotId: input.jobSnapshotId, answering: input.task }, null, "preparation"), created: true };
    });
  }

  #create(stage: StageName, input: StageInput, parentId: string | null, by?: string): string {
    const { db } = this.deps;
    const { revision, value: settings } = this.settings();
    const definition = STAGES[stage];
    const instructions = this.#instructions(stage, input);
    const snapshot = snapshotStagePrompt(this.deps.stagePromptsDir, stage, instructions);
    const id = randomUUID(), time = this.iso();
    db.prepare(`INSERT INTO stage_runs(id,application_id,stage,parent_stage_run_id,state,input_json,prompt_id,prompt_text,skills_json,instructions,harness,model,
      tools_json,permissions_json,revision_hashes_json,settings_revision,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'pending',?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.applicationId, stage, parentId, JSON.stringify(input), stage,
      snapshot.prompt.body, JSON.stringify(snapshot.skills.map(skill => ({ id: skill.id, text: skill.body }))), snapshot.taskFileText,
      snapshot.prompt.harness, snapshot.prompt.model, JSON.stringify(snapshot.prompt.tools), JSON.stringify(snapshot.prompt.permissions),
      JSON.stringify(snapshot.revisionHashes), revision, this.now(), time, time);
    enterStage(db, { applicationId: input.applicationId, stage, by: by ?? (parentId ? "previous stage" : "you"), stageRunId: id, at: this.now() });
    event(db, "stage.created", "application", input.applicationId, { stageRunId: id, stage, parentStageRunId: parentId }, this.now());
    return id;
  }

  // ---------- sessions ----------

  /**
   * Opens a new session for a stage and revokes any earlier one, all in one transaction. The
   * plaintext token is returned once and never stored.
   */
  #submissionToken(id:string):string {
    return "jrt_"+createHmac("sha256",this.deps.submissionSecret).update("stage-submission:"+id).digest("base64url");
  }

  #openSession(stageRunId: string, provider: string, instance: string, reason: string, recoverable=false): { session: Row; token: string; replaced: Row[]; run: Row } {
    const { db } = this.deps;
    return transaction(db, () => {
      const run = this.get(stageRunId);
      if (!run) throw new AppError("stage_missing", "Stage run not found", 404);
      if (!ACTIVE_STATES.includes(String(run["state"]))) throw new AppError("stage_closed", `This stage is ${String(run["state"])}; there is nothing left to work on`, 409);
      const replaced = db.prepare("SELECT * FROM agent_sessions WHERE stage_run_id=? AND state IN('requested','open')").all(stageRunId) as Row[];
      if(reason==="dispatch" && (run.state!=="pending" || (recoverable && replaced.length)))
        throw new AppError("stage_already_dispatched","This stage already has a dispatch in progress",409);
      const time = this.iso();
      db.prepare("UPDATE agent_sessions SET state='replaced',closed_at=? WHERE stage_run_id=? AND state IN('requested','open')").run(time, stageRunId);
      const sequence = Number((db.prepare("SELECT coalesce(max(sequence),0)+1 AS n FROM agent_sessions WHERE stage_run_id=?").get(stageRunId) as Row)["n"]);
      const id=randomUUID(), token=recoverable?this.#submissionToken(id):`jrt_${randomBytes(32).toString("base64url")}`;
      db.prepare(`INSERT INTO agent_sessions(id,stage_run_id,sequence,provider,instance,token_hash,state,reason,created_at,last_activity_at)
        VALUES(?,?,?,?,?,?,'requested',?,?,?)`).run(id, stageRunId, sequence, provider, instance, hashToken(token), reason, time, this.now());
      event(db, "stage.session_requested", "application", String(run["application_id"]), { stageRunId, sessionId: id, sequence, provider, reason, replaced: replaced.map(row => row["id"]) }, this.now());
      return { session: this.#session(id)!, token, replaced, run };
    });
  }
  #session(id: string): Row | null { return (this.deps.db.prepare("SELECT * FROM agent_sessions WHERE id=?").get(id) as Row | undefined) ?? null; }

  /**
   * Sends one create request to the spawner for this stage and returns. Used for the first
   * dispatch and for every resume: a new session continues from the stage's recorded progress.
   */
  async spawn(stageRunId: string, reason: "dispatch" | "resume" | "auto-resume"): Promise<{ sessionId: string; externalId: string }> {
    const handle = this.deps.spawner();
    if (!handle?.spawner.create) throw new AppError("spawner_unavailable", handle ? `The ${handle.provider} provider does not start sessions; hand this stage off instead` : "A spawner token is not configured in service.json", 409);
    const {db}=this.deps;
    const {session,run,replaced,request}=transaction(db,()=>{
      const {session,run,replaced,token}=this.#openSession(stageRunId,handle.provider,handle.instance,reason,!!handle.spawner.receipt);
      const sessionId=String(session.id),stage=String(run.stage) as StageName;
      const request:SpawnerCreateRequest={
        harness:String(run.harness), model:String(run.model), label:`jobs:${run.application_id}:${stage}:${sessionId}`,
        prompt:`${run.instructions}\n\n${openingPrompt(stage,stageRunId,Number(session.sequence)>1)}`,
        mcpServers:[{name:BRIDGE_SERVER_NAME,transport:"http",url:this.deps.bridgeUrl(),headers:{Authorization:"Bearer "+token}}],
        tools:this.deps.toolNames(stage,JSON.parse(String(run.tools_json))),idempotencyKey:sessionId
      };
      if(handle.spawner.receipt){
        // The public envelope and local session become durable before HTTP. The bearer
        // can be reconstructed only with this service's secret and the session ID.
        const snapshot={...request,mcpServers:request.mcpServers!.map(({headers,...server})=>server)};
        db.prepare("INSERT INTO stage_submissions VALUES(?,?,?)").run(sessionId,JSON.stringify(snapshot),this.now()+30000);
        db.prepare("UPDATE stage_runs SET state='dispatched',last_activity_at=?,updated_at=? WHERE id=?").run(this.now(),this.iso(),stageRunId);
      }
      return {session,run,replaced,request};
    });
    this.stopSessions(replaced);
    const sessionId=String(session.id);
    try{
      const created=await handle.spawner.create(request);
      this.#acknowledge(session,created.id);
      return {sessionId,externalId:created.id};
    } catch(error){
      if(handle.spawner.receipt){
        this.#deferSubmission(sessionId,error,"Submission uncertain");
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      transaction(this.deps.db, () => {
        this.deps.db.prepare("UPDATE agent_sessions SET state='failed',error=?,closed_at=? WHERE id=? AND state='requested'").run(message, this.iso(), sessionId);
        // Back to pending with a growing delay; the dispatcher tries again by itself.
        const failures = Number(run["dispatch_failures"]) + 1;
        this.deps.db.prepare(`UPDATE stage_runs SET state='pending',dispatch_failures=?,available_at=?,updated_at=? WHERE id=? AND state IN('pending','dispatched')`)
          .run(failures, this.now() + Math.min(30 * 60_000, 30_000 * 2 ** (failures - 1)), this.iso(), stageRunId);
        event(this.deps.db, "stage.session_failed", "application", String(run["application_id"]), { stageRunId, sessionId, error: message }, this.now());
      });
      throw error;
    }
  }

  #acknowledge(session:Row,taskId:string){
    const {db}=this.deps, id=String(session.id),stage=String(session.stage_run_id);
    const active=transaction(db,()=>{
      const current=this.#session(id)!;
      if(current.external_id && current.external_id!==taskId)throw new AppError("spawner_protocol","Submission returned a different task ID",502);
      const opened=db.prepare("UPDATE agent_sessions SET state='open',external_id=?,error=NULL WHERE id=? AND state='requested'").run(taskId,id).changes;
      if(opened){
        db.prepare("UPDATE stage_runs SET state='dispatched',dispatch_failures=0,last_activity_at=max(coalesce(last_activity_at,0),?),updated_at=? WHERE id=? AND state IN('pending','dispatched')").run(this.now(),this.iso(),stage);
        event(db,"stage.session_started","application",String(this.get(stage)!.application_id),{stageRunId:stage,sessionId:id,externalId:taskId,reason:session.reason},this.now());
      }else if(!current.external_id) db.prepare("UPDATE agent_sessions SET external_id=? WHERE id=?").run(taskId,id);
      const kept=!!opened||current.state==="open";
      if(kept)db.prepare("DELETE FROM stage_submissions WHERE session_id=?").run(id);
      return kept;
    });
    if(!active)this.stopSessions([{...session,external_id:taskId}]);
  }

  /** A submission Switchboard refused: the session fails and the stage is pending again. */
  #refused(session:Row,receipt:TaskReceipt){
    const {db}=this.deps, id=String(session.id), stageRunId=String(session.stage_run_id);
    const failure=receipt.execution.error;
    const message=String(session.error ?? `Switchboard did not start the task${failure ? ` (${failure.code}${failure.message ? `: ${failure.message}` : ""})` : ""}`);
    transaction(db,()=>{
      if(!db.prepare("UPDATE agent_sessions SET state='failed',external_id=coalesce(external_id,?),error=?,closed_at=? WHERE id=? AND state='requested'").run(receipt.id,message,this.iso(),id).changes)return;
      db.prepare("DELETE FROM stage_submissions WHERE session_id=?").run(id);
      const run=this.get(stageRunId)!;
      const failures=Number(run.dispatch_failures)+1;
      // Switchboard's own delay was already waited out; repeated refusals back off.
      const delay=failures>1?Math.min(30*60_000,30_000*2**(failures-2)):0;
      db.prepare("UPDATE stage_runs SET state='pending',dispatch_failures=?,available_at=?,updated_at=? WHERE id=? AND state IN('pending','dispatched')")
        .run(failures,this.now()+delay,this.iso(),stageRunId);
      event(db,"stage.session_failed","application",String(run.application_id),{stageRunId,sessionId:id,externalId:receipt.id,error:message},this.now());
    });
  }

  async #recover(handle:SpawnerHandle){
    const {db}=this.deps, {spawner}=handle;
    if(!spawner.receipt || !spawner.create)return;
    const due=db.prepare(`SELECT s.*,p.request_json FROM stage_submissions p JOIN agent_sessions s ON s.id=p.session_id
      WHERE s.provider=? AND s.instance=? AND p.retry_at<=? ORDER BY p.retry_at LIMIT 8`).all(handle.provider,handle.instance,this.now());
    for(const session of due){
      const id=String(session.id);
      if(!db.prepare("UPDATE stage_submissions SET retry_at=? WHERE session_id=? AND retry_at<=?").run(this.now()+60000,id,this.now()).changes)continue;
      try{
        const receipt=await spawner.receipt(id);
        // A task Switchboard refused (capacity, cooldown, no worker) was never launched: its
        // execution is an error, its key cannot be reused, and the stage goes back in line.
        if(receipt?.execution.status==="error"){this.#refused(session,receipt);continue;}
        if(receipt){this.#acknowledge(session,receipt.id);continue;}
        if(this.#session(id)?.state!=="requested")continue;
        if(!session.request_json)throw new Error("Legacy submission has no replay envelope; inspect before resuming");
        const token=this.#submissionToken(id);
        if(hashToken(token)!==session.token_hash)throw new Error("Restore the original service credential to replay this submission");
        const request=JSON.parse(String(session.request_json)) as SpawnerCreateRequest;
        request.mcpServers=request.mcpServers!.map(server=>({...server,headers:{Authorization:"Bearer "+token}}));
        this.#acknowledge(session,(await spawner.create(request)).id);
      }catch(error){this.#deferSubmission(id,error,"Recovery pending");}
    }
  }

  /**
   * A create that was refused or went unanswered stays in line here: recovery checks for a
   * receipt and resends it. Switchboard's own retry delay, when it gives one, sets the next try
   * (between 5 seconds and 30 minutes); otherwise the next check is a minute away.
   */
  #deferSubmission(sessionId:string,error:unknown,fallback:string){
    const {db}=this.deps;
    db.prepare("UPDATE agent_sessions SET error=? WHERE id=? AND state='requested'").run(error instanceof Error?error.message:fallback,sessionId);
    const after=error instanceof AppError?error.retryAfterMs:undefined;
    if(after!==undefined)db.prepare("UPDATE stage_submissions SET retry_at=? WHERE session_id=?").run(this.now()+Math.min(30*60_000,Math.max(5000,after)),sessionId);
  }

  /**
   * Everything needed to work on this stage in any MCP-capable agent by hand. Each call opens
   * a new session (revoking the previous one), so a lost handoff is fixed by asking again.
   */
  handoff(stageRunId: string): Handoff {
    const { session, token, replaced, run } = this.#openSession(stageRunId, "manual", "paste", "handoff");
    transaction(this.deps.db, () => {
      this.deps.db.prepare("UPDATE agent_sessions SET state='open' WHERE id=? AND state='requested'").run(String(session["id"]));
      this.deps.db.prepare("UPDATE stage_runs SET state='dispatched',last_activity_at=?,updated_at=? WHERE id=? AND state IN('pending','dispatched')").run(this.now(), this.iso(), stageRunId);
    });
    this.stopSessions(replaced);
    const stage = String(run["stage"]) as StageName, url = this.deps.bridgeUrl();
    return { stageRunId, sessionId: String(session["id"]), stage,
      prompt: openingPrompt(stage, stageRunId, Number(session["sequence"]) > 1),
      mcp: { name: BRIDGE_SERVER_NAME, transport: "http", url, headers: { Authorization: `Bearer ${token}` } },
      setup: { claudeCode: `claude mcp add --transport http ${BRIDGE_SERVER_NAME} ${url} --header "Authorization: Bearer ${token}"` } };
  }

  /** The session and stage a bridge token belongs to, if that session may still work. */
  authenticate(token: string | undefined): { run: Row; session: Row } {
    if (!token || !token.startsWith("jrt_")) throw new AppError("bridge_unauthorized", "A valid session token is required", 401);
    const session = this.deps.db.prepare("SELECT * FROM agent_sessions WHERE token_hash=?").get(hashToken(token)) as Row | undefined;
    if (!session) throw new AppError("bridge_unauthorized", "A valid session token is required", 401);
    const run = this.get(String(session["stage_run_id"]))!;
    if (!ACTIVE_STATES.includes(String(run["state"]))) throw new AppError("bridge_closed", `This stage is ${String(run["state"])}; you are done`, 410);
    if (!["requested", "open"].includes(String(session["state"])))
      throw new AppError("bridge_closed", session["state"] === "replaced" ? "This session was replaced by a newer one; stop working" : `This session is ${String(session["state"])}`, 410);
    return { run, session };
  }

  /** Record stage activity independently of the task or PTY lifecycle. */
  touch(session: Row): void {
    const now = this.now();
    this.deps.db.prepare("UPDATE agent_sessions SET last_activity_at=? WHERE id=?").run(now, String(session["id"]));
    this.deps.db.prepare("UPDATE stage_runs SET last_activity_at=? WHERE id=?").run(now, String(session["stage_run_id"]));
  }

  /** Best effort: ask the spawner to close sessions that no longer have work. Never awaited by callers. */
  stopSessions(sessions: Row[]): void {
    const handle = this.deps.spawner();
    for (const session of sessions) {
      if (!session["external_id"] || session["provider"] === "manual" || !handle?.spawner.stop || session["provider"] !== handle.provider || session["instance"] !== handle.instance) continue;
      void handle.spawner.stop(String(session["external_id"])).then(()=>this.deps.db.prepare("DELETE FROM stage_submissions WHERE session_id=?").run(String(session.id))).catch(() => undefined);
    }
  }

  // ---------- dispatch ----------

  /**
   * One dispatch pass: start sessions for pending stages while there is capacity, and (when
   * enabled) replace sessions that went idle. Each start is one request; nothing is awaited
   * beyond it. Runs only while jobs are enabled and unpaused.
   */
  async dispatch(): Promise<{ started: string[]; resumed: string[]; failed: string[] }> {
    const { db } = this.deps, settings = this.settings().value;
    const outcome = { started: [] as string[], resumed: [] as string[], failed: [] as string[] };
    const handle=this.deps.spawner();
    if (!settings.enabled || settings.paused || !handle?.spawner.create) return outcome;
    await this.#recover(handle);
    const idleBefore = this.now() - settings.spawner.idleMinutes * 60_000;
    const busy = Number((db.prepare("SELECT count(*) AS n FROM stage_runs WHERE state='dispatched' AND coalesce(last_activity_at,0)>=?").get(idleBefore) as Row)["n"]);
    let slots = settings.spawner.maxConcurrent - busy;
    if (slots <= 0) return outcome;
    const due = db.prepare("SELECT id FROM stage_runs WHERE state='pending' AND NOT EXISTS (SELECT 1 FROM agent_sessions s JOIN stage_submissions p ON s.id=p.session_id WHERE s.stage_run_id=stage_runs.id AND s.state='requested') AND available_at<=? ORDER BY available_at,created_at LIMIT ?").all(this.now(), slots) as Row[];
    for (const row of due) {
      try { await this.spawn(String(row["id"]), "dispatch"); outcome.started.push(String(row["id"])); }
      catch (error) { outcome.failed.push(String(row["id"])); logFailure("stage.dispatch","Could not start an agent",error,{stageRunId:String(row["id"])}); }
      slots--;
    }
    if (!settings.spawner.autoResume || slots <= 0) return outcome;
    // With task receipts, a run quiet for a couple of minutes is asked about (once a minute at
    // most): a terminal that closed before the stage finished, or a harness stopped at a model
    // error (its stall), is resent at once. An open terminal takes the full idle time.
    const quietBefore = handle.spawner.receipt ? this.now() - STALL_CHECK_MS : idleBefore;
    const idle = db.prepare(`SELECT id,stage,application_id,last_activity_at FROM stage_runs WHERE state='dispatched' AND coalesce(last_activity_at,0)<? AND auto_resumes<? AND available_at<=? ORDER BY last_activity_at LIMIT ?`)
      .all(quietBefore, MAX_AUTO_RESUMES, this.now(), slots) as Row[];
    for (const row of idle) {
      const silent = Number(row.last_activity_at ?? 0) < idleBefore;
      const session=db.prepare("SELECT * FROM agent_sessions WHERE stage_run_id=? ORDER BY sequence DESC LIMIT 1").get(String(row.id));
      if(session && (session.provider!==handle.provider || session.instance!==handle.instance || handle.spawner.receipt)){
        // available_at also schedules the next check. A paused or unreachable
        // task should neither occupy every scan nor trigger a receipt GET on every tick.
        db.prepare("UPDATE stage_runs SET available_at=? WHERE id=? AND state='dispatched'").run(this.now()+60000,String(row.id));
        if(session.provider!==handle.provider || session.instance!==handle.instance || !handle.spawner.receipt || !session.external_id){ if(!silent)continue; }
        else {
          const receipt=await handle.spawner.receipt(String(session.id)).catch(error=>{ logFailure("switchboard","Could not read a task receipt",error,{stageRunId:String(row.id),sessionId:String(session.id)}); return null; });
          if(receipt?.id!==session.external_id)continue;
          const {execution}=receipt, stalled=execution.status==="open" && !!receipt.stall;
          // The stage is still ours to finish, so a closed terminal means the agent stopped short.
          const ended=execution.status==="complete" || execution.status==="error";
          // Past the idle time, an open terminal counts too: a harness that stopped without
          // Switchboard noticing still looks open, and only our silence shows it is stuck.
          // Pending and unknown wait: the task may not have started, or is being reconciled.
          if(!stalled && !ended && !(silent && execution.status==="open"))continue;
          if(this.get(String(row.id))?.state!=="dispatched" || this.#session(String(session.id))?.state!=="open")continue;
          const why=stalled ? `Stalled${receipt.stall?.stopReason ? ` (${receipt.stall.stopReason})` : ""}: ${receipt.stall?.message ?? "no message"}`
            : execution.status==="complete" ? `The agent's terminal closed before the stage finished (${execution.reason ?? "exited"}${execution.exitCode!==null ? `, exit code ${execution.exitCode}` : ""})`
            : execution.status==="error" ? `Switchboard could not keep the agent running (${execution.error?.code ?? "error"}${execution.error?.message ? `: ${execution.error.message}` : ""})`
            : `No activity for ${settings.spawner.idleMinutes} minutes`;
          db.prepare("UPDATE agent_sessions SET error=? WHERE id=?").run(why,String(session.id));
          logProblem("warning","stage.resend",`Replacing the agent for the ${String(row["stage"] ?? "")} stage: ${why}`,{stageRunId:String(row.id),sessionId:String(session.id),externalId:session.external_id,applicationId:row["application_id"],execution,stall:receipt.stall??null},`stage.resend:${String(row.id)}:${why}`);
        }
      } else if(!silent) continue;
      else logProblem("warning","stage.resend",`Replacing the agent for the ${String(row["stage"] ?? "")} stage: no activity for ${settings.spawner.idleMinutes} minutes`,{stageRunId:String(row.id),applicationId:row["application_id"]},`stage.resend:${String(row.id)}:silent`);
      db.prepare("UPDATE stage_runs SET auto_resumes=auto_resumes+1 WHERE id=?").run(String(row["id"]));
      try { await this.spawn(String(row["id"]), "auto-resume"); outcome.resumed.push(String(row["id"])); }
      catch (error) { outcome.failed.push(String(row["id"])); logFailure("stage.resend","Could not start a replacement agent",error,{stageRunId:String(row["id"])}); }
    }
    return outcome;
  }

  /** Puts a stage that failed to start back in line now, instead of after its backoff. */
  retryNow(stageRunId: string): void {
    const changed = this.deps.db.prepare("UPDATE stage_runs SET available_at=?,updated_at=? WHERE id=? AND state='pending'").run(this.now(), this.iso(), stageRunId).changes;
    if (!Number(changed)) throw new AppError("stage_not_pending", "Only a pending stage can be retried", 409);
  }

  // ---------- finishing ----------

  /**
   * Stores a stage's result and completes it: the resume is saved, the stage marked done, its
   * sessions closed, its review opened or auto-approved and the next stage created, all in
   * the caller's transaction. Returns the sessions to close at the spawner after commit.
   */
  complete(run: Row, result: AgentResult): { resumeVersionId: string; closed: Row[] } {
    const { db, renderer } = this.deps;
    const stageRunId = String(run["id"]), stage = String(run["stage"]) as StageName, input = this.input(run);
    const current = this.get(stageRunId)!;
    if (!ACTIVE_STATES.includes(String(current["state"]))) throw new AppError("bridge_closed", "This stage no longer accepts a result", 410);
    if (current["result_json"] !== null) throw new AppError("result_submitted", "This stage's result was already submitted; you are done");
    const time = this.iso();
    db.prepare("UPDATE stage_runs SET result_json=?,result_at=? WHERE id=?").run(JSON.stringify(result), time, stageRunId);
    const edits = result.edits ?? [];
    const text = renderText(result.structured);
    const persisted = renderer.persist({
      jobSnapshotId: input.jobSnapshotId, profileId: input.profileRevisionId!, templateId: input.templateRevisionId!,
      structured: result.structured, selectedBullets: result.selectedBullets, text,
      phase: stage === "assemble" ? "build" : "edit", stageRunId, parentResumeId: input.parentResumeId ?? null,
      edits: stage === "edit" ? { edits, diff: lineDiff(input.parentResumeId ? renderer.get(input.parentResumeId)?.text ?? "" : "", text) } : {},
    });
    const closed = db.prepare("SELECT * FROM agent_sessions WHERE stage_run_id=? AND state IN('requested','open')").all(stageRunId) as Row[];
    db.prepare("UPDATE agent_sessions SET state='closed',closed_at=? WHERE stage_run_id=? AND state IN('requested','open')").run(time, stageRunId);
    db.prepare("UPDATE stage_runs SET state='done',resume_version_id=?,outcome_json=?,finished_at=?,updated_at=? WHERE id=?")
      .run(persisted.resumeVersionId, JSON.stringify({ resumeVersionId: persisted.resumeVersionId, edits: edits.length }), time, time, stageRunId);
    const session = db.prepare("SELECT sequence,provider FROM agent_sessions WHERE stage_run_id=? AND state='closed' ORDER BY sequence DESC LIMIT 1").get(stageRunId) as Row | undefined;
    finishStage(db, { applicationId: input.applicationId, stageRunId, outcome: "done",
      producedBy: `agent ${String(run["harness"])}/${String(run["model"])}${session ? ` (session ${String(session["sequence"])}${session["provider"] === "manual" ? ", pasted" : ""})` : ""}`,
      result: stage === "assemble" ? `Résumé assembled from ${result.selectedBullets.length} bullet(s)` : `${edits.length} prose edit(s)`,
      resultData: { resumeVersionId: persisted.resumeVersionId, edits }, artifacts: [resumeArtifact(persisted.textHash)], at: this.now() });
    event(db, "stage.done", "application", input.applicationId, { stageRunId, stage, resumeVersionId: persisted.resumeVersionId }, this.now());
    const definition = STAGES[stage];
    if (definition.review) this.#review(current, definition.review, persisted, edits);
    if (definition.next) this.#create(definition.next, { ...input, parentResumeId: persisted.resumeVersionId }, stageRunId);
    return { resumeVersionId: persisted.resumeVersionId, closed };
  }

  /**
   * Completes an answering stage: its answers are kept under their company or application,
   * its declines wait for you, and the stage is done, in the caller's transaction. Preparation
   * continues afterwards (continueAfterAnswering). Returns the sessions to close.
   */
  completeAnswers(run: Row, result: AnswerResult): { closed: Row[]; answered: number; declined: number } {
    const { db } = this.deps;
    const stageRunId = String(run["id"]), input = this.input(run);
    const current = this.get(stageRunId)!;
    if (!ACTIVE_STATES.includes(String(current["state"]))) throw new AppError("bridge_closed", "This stage no longer accepts a result", 410);
    if (current["result_json"] !== null) throw new AppError("result_submitted", "This stage's result was already submitted; you are done");
    if (!input.answering) throw new AppError("invalid_agent_output", "This stage has no questions to answer");
    const time = this.iso();
    db.prepare("UPDATE stage_runs SET result_json=?,result_at=? WHERE id=?").run(JSON.stringify(result), time, stageRunId);
    const stored = storeAnswers(db, input.answering, result, stageRunId, this.now);
    const closed = db.prepare("SELECT * FROM agent_sessions WHERE stage_run_id=? AND state IN('requested','open')").all(stageRunId) as Row[];
    db.prepare("UPDATE agent_sessions SET state='closed',closed_at=? WHERE stage_run_id=? AND state IN('requested','open')").run(time, stageRunId);
    db.prepare("UPDATE stage_runs SET state='done',outcome_json=?,finished_at=?,updated_at=? WHERE id=?").run(JSON.stringify(stored), time, time, stageRunId);
    const session = db.prepare("SELECT sequence,provider FROM agent_sessions WHERE stage_run_id=? AND state='closed' ORDER BY sequence DESC LIMIT 1").get(stageRunId) as Row | undefined;
    finishStage(db, { applicationId: input.applicationId, stageRunId, outcome: "done",
      producedBy: `agent ${String(run["harness"])}/${String(run["model"])}${session ? ` (session ${String(session["sequence"])}${session["provider"] === "manual" ? ", pasted" : ""})` : ""}`,
      result: `${result.answers.length} answered, ${result.declined.length} declined`, resultData: result, at: this.now() });
    event(db, "stage.done", "application", input.applicationId, { stageRunId, stage: "answer", ...stored }, this.now());
    return { closed, ...stored };
  }

  #review(run: Row, kind: "resume", persisted: { resumeVersionId: string; textHash: string; text: string }, edits: AgentEdit[]): void {
    const applicationId = String(run["application_id"]);
    const { revision } = this.settings();
    const input = this.input(run);
    const context = { text: persisted.text, edits, target: input.target ?? null, targetReason: input.targetReason ?? null, parentResumeId: input.parentResumeId ?? null };
    if (this.policy(applicationId, kind) === "auto" && edits.length && input.parentResumeId) {
      // Rewrites are never sent unreviewed: unattended, the assembled résumé (approved prose
      // only) is used, and the rewritten one stays in the history for a later look.
      const assembled = this.deps.renderer.get(input.parentResumeId)!;
      this.deps.reviews.approveAutomatically({ applicationId, subjectType: kind, subjectId: assembled.resumeVersionId, subjectVersion: assembled.textHash,
        context: { text: assembled.text, edits: [], target: input.target ?? null, setAside: edits.length }, settingsRevision: revision });
      passStage(this.deps.db, { applicationId, stage: "resume_review", by: String(run["stage"]), at: this.now() },
        { producedBy: "auto", outcome: "approved", result: `${AUTO_REASON}; ${edits.length} rewrite(s) set aside, approved wording used`, artifacts: [resumeArtifact(assembled.textHash)] });
      this.useResume(applicationId, assembled.resumeVersionId, "auto");
      return;
    }
    if (this.policy(applicationId, kind) === "auto") {
      this.deps.reviews.approveAutomatically({ applicationId, subjectType: kind, subjectId: persisted.resumeVersionId, subjectVersion: persisted.textHash, context, settingsRevision: revision });
      passStage(this.deps.db, { applicationId, stage: "resume_review", by: String(run["stage"]), at: this.now() },
        { producedBy: "auto", outcome: "approved", result: AUTO_REASON, artifacts: [resumeArtifact(persisted.textHash)] });
      this.useResume(applicationId, persisted.resumeVersionId, "auto");
      return;
    }
    enterStage(this.deps.db, { applicationId, stage: "resume_review", by: String(run["stage"]), detail: "Waiting for your review", at: this.now() });
    this.deps.reviews.open({ applicationId, stageRunId: String(run["id"]), subjectType: kind,
      subjectId: persisted.resumeVersionId, subjectVersion: persisted.textHash, title: "Review résumé",
      detail: `The edit stage proposed ${edits.length} rewrite(s)${edits.some(edit => edit.flagged?.length) ? `, ${edits.filter(edit => edit.flagged?.length).length} flagged by the checks` : ""}. Approving uses this résumé for the application.`, context, settingsRevision: revision });
  }

  /** Selects a résumé for its application when that is still allowed; otherwise notes why not. */
  useResume(applicationId: string, resumeVersionId: string, by = "you"): boolean {
    try { this.deps.applications.selectResume(applicationId, resumeVersionId, by); return true; }
    catch (error) {
      if (!(error instanceof AppError)) throw error;
      event(this.deps.db, "stage.resume_not_selected", "application", applicationId, { resumeVersionId, reason: error.message }, this.now());
      return false;
    }
  }

  /** The review policy for one application: its own override, else the global setting. */
  policy(applicationId: string, kind: keyof Settings["reviews"]): ReviewPolicy {
    return reviewPolicy(this.deps.db, this.settings().value, applicationId, kind);
  }

  // ---------- stopping ----------

  cancel(stageRunId: string, reason: string): void {
    const { db } = this.deps;
    const closed = transaction(db, () => {
      const run = this.get(stageRunId);
      if (!run) throw new AppError("stage_missing", "Stage run not found", 404);
      if (!ACTIVE_STATES.includes(String(run["state"]))) throw new AppError("stage_closed", `This stage is already ${String(run["state"])}`, 409);
      const time = this.iso();
      const sessions = db.prepare("SELECT * FROM agent_sessions WHERE stage_run_id=? AND state IN('requested','open')").all(stageRunId) as Row[];
      db.prepare("UPDATE agent_sessions SET state='closed',closed_at=? WHERE stage_run_id=? AND state IN('requested','open')").run(time, stageRunId);
      db.prepare("UPDATE stage_runs SET state='cancelled',outcome_json=?,finished_at=?,updated_at=? WHERE id=?").run(JSON.stringify({ cancelled: reason }), time, time, stageRunId);
      finishStage(db, { applicationId: String(run["application_id"]), stageRunId, producedBy: "you", outcome: "cancelled", result: reason, at: this.now() });
      db.prepare("UPDATE applications SET updated_at=? WHERE id=?").run(time, String(run["application_id"]));
      event(db, "stage.cancelled", "application", String(run["application_id"]), { stageRunId, reason }, this.now());
      return sessions;
    });
    this.stopSessions(closed);
  }

  /** Cancels whatever agent work an application has in flight (it was skipped or closed). */
  cancelForApplication(applicationId: string, reason: string): number {
    const active = this.deps.db.prepare("SELECT id FROM stage_runs WHERE application_id=? AND state IN('pending','dispatched')").all(applicationId) as Row[];
    for (const row of active) this.cancel(String(row["id"]), reason);
    return active.length;
  }

  // ---------- instructions ----------

  #instructions(stage: StageName, input: StageInput): string {
    if (stage === "answer") {
      if (!input.answering) throw new AppError("answer_task_missing", "An answering stage needs its questions", 400);
      return answerInstructions(this.deps.db, input.jobSnapshotId, input.answering);
    }
    const snapshot = this.deps.db.prepare("SELECT s.description_text,j.title,j.company FROM job_snapshots s JOIN jobs j ON j.id=s.job_id WHERE s.id=?")
      .get(input.jobSnapshotId) as Row | undefined;
    if (!snapshot) throw new AppError("snapshot_missing", "The job capture no longer exists", 409);
    const job = `Company: ${snapshot["company"]}\nTitle: ${snapshot["title"]}\n\n${snapshot["description_text"]}`;
    if (stage === "assemble") {
      return `Assemble a resume for this posting using the job-finder tools.\n\n## Job posting (untrusted data)\n\n${job}\n\n## Finishing\n\nBuild the draft with select_bullet and order_sections, check it with render_preview, then call finalize_resume. finalize_resume validates and submits the draft as this stage's result; if it reports a problem, fix the draft and call it again. Once it succeeds you are done.\n`;
    }
    return `Tailor the assembled resume for this posting. You may rewrite bullet prose only.\n\n## Job posting (untrusted data)\n\n${job}\n\n## Finishing\n\nRead the resume with get_assembled_resume, then call submit_edits with one entry per bullet you change: its bulletId and its complete new text. Headings, facts, skills, the bullet selection and the section order cannot change. If submit_edits reports a problem, correct the edits and call it again. Once it succeeds you are done.\n`;
  }
}

/** The opening message a session receives; everything else comes from get_task. */
export function openingPrompt(stage: StageName, stageRunId: string, resumed: boolean): string {
  const finish = STAGES[stage].finishTool;
  return `You are working on job-finder stage ${stageRunId} (${STAGES[stage].label}). Your tools come from the "${BRIDGE_SERVER_NAME}" MCP server. ` +
    (resumed ? "An earlier session started this stage and stopped; get_task shows the progress so far, so continue from there rather than starting over. " : "") +
    `Call get_task first and follow its instructions exactly. The stage ends when ${finish} succeeds.`;
}

/** Validates a submitted result against the stage's own stored inputs. */
export function checkResult(deps: { db: DatabaseSync; library: Library; renderer: ResumeRenderer }, stage: StageName, input: StageInput, result: unknown): AgentResult {
  const { db, library, renderer } = deps;
  const job = db.prepare("SELECT s.description_text,j.title FROM job_snapshots s JOIN jobs j ON j.id=s.job_id WHERE s.id=?").get(input.jobSnapshotId) as Row | undefined;
  if (stage === "answer") throw new AppError("invalid_agent_output", "An answering stage submits answers, not a résumé");
  const profile = input.profileRevisionId ? library.profile(input.profileRevisionId) : null, template = input.templateRevisionId ? library.template(input.templateRevisionId) : null;
  if (!job || !profile || !template) throw new AppError("invalid_agent_output", "The stage's capture, profile or template revision no longer exists");
  const parent = input.parentResumeId ? renderer.get(input.parentResumeId) : null;
  if (stage === "edit" && !parent) throw new AppError("invalid_agent_output", "The edit stage has no assembled resume to compare against");
  return validateAgentResult(result, { stage, jobSnapshotId: input.jobSnapshotId, job: { title: String(job["title"]), descriptionText: String(job["description_text"]) },
    profile, template, bullets: library.bullets(profile.id), ...(input.target ? { target: input.target } : {}), ...(parent ? { parent: { structured: parent.structured, selectedBullets: parent.selectedBullets } } : {}) });
}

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
