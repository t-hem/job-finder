import type { FastifyInstance } from "fastify";
import type { Services } from "./services.js";
import { AppError } from "./errors.js";
import { enqueueTailoring, openingPrompt, type TailoringStage } from "./runner.js";
import { TOKENLESS_PROVIDERS } from "./adapters/manual.js";

/**
 * Operator-triggered tailoring and run diagnostics. `POST /api/tailoring` queues the assembly
 * stage; the service's worker claims it (only while jobs are enabled and unpaused), runs it
 * under a fenced lease, and queues the edit stage after it. Without a private host token the
 * route reports the missing capability instead of queueing work that could never spawn.
 */
export function runnerRoutes(app: FastifyInstance, { store, db, config, now, queue, bridge }: Services): void {
  app.get<{ Params: { id: string } }>("/api/runs/:id", async req => {
    const run = db.prepare("SELECT * FROM agent_runs WHERE id=?").get(req.params.id);
    if (!run) throw new AppError("run_missing", "Agent run not found", 404);
    return { run,
      tools: db.prepare("SELECT * FROM tool_events WHERE run_id=? ORDER BY sequence").all(req.params.id),
      exchanges: db.prepare("SELECT * FROM spawner_exchanges WHERE run_id=? ORDER BY id").all(req.params.id),
      messages: db.prepare("SELECT * FROM run_messages WHERE run_id=? ORDER BY sequence").all(req.params.id),
      resumes: db.prepare("SELECT id,phase,parent_resume_id,text_artifact_hash,pdf_artifact_hash,created_at FROM resume_versions WHERE agent_run_id=?").all(req.params.id) };
  });

  app.post<{ Body: { applicationId: string; jobSnapshotId: string; profileRevisionId: string; templateRevisionId: string } }>("/api/tailoring", {
    schema: { body: { type: "object", additionalProperties: false, required: ["applicationId", "jobSnapshotId", "profileRevisionId", "templateRevisionId"],
      properties: { applicationId: { type: "string", minLength: 1 }, jobSnapshotId: { type: "string", minLength: 1 },
        profileRevisionId: { type: "string", minLength: 1 }, templateRevisionId: { type: "string", minLength: 1 } } } },
  }, async req => {
    if (!config.spawnerToken && !TOKENLESS_PROVIDERS.has(store.current().value.spawner.provider)) throw new AppError("spawner_unconfigured", "A host token is not configured in service.json; tailoring cannot spawn", 409);
    const { revision, value: settings } = store.current();
    const task = enqueueTailoring(queue, req.body, revision, now?.());
    const dispatch = !settings.enabled ? "waits until jobs are enabled" : settings.paused ? "waits until jobs are unpaused" : "the worker will start it shortly";
    return { queued: true, taskId: task.id, state: task.state, dispatch, ...req.body, settingsRevision: revision };
  });

  /**
   * Everything needed to run this stage in any MCP-capable agent by hand: the opening prompt,
   * the bridge address and the run's token. Available only while the run can take calls.
   */
  app.get<{ Params: { id: string } }>("/api/runs/:id/handoff", async req => {
    const run = db.prepare("SELECT r.*,t.input_json FROM agent_runs r JOIN tasks t ON t.id=r.task_id WHERE r.id=?").get(req.params.id) as Record<string, unknown> | undefined;
    if (!run) throw new AppError("run_missing", "Agent run not found", 404);
    if (!["prepared", "starting", "running"].includes(String(run["state"])) || run["result_json"] !== null)
      throw new AppError("run_closed", `This run is ${run["result_json"] !== null ? "already submitted" : String(run["state"])}; there is nothing to hand off`, 409);
    const token = bridge.token(String(run["run_directory"]));
    if (!token) throw new AppError("handoff_unavailable", "This run has no bridge token on record", 409);
    const stage = (JSON.parse(String(run["input_json"])) as { stage: TailoringStage }).stage;
    const url = store.current().value.spawner.bridgeUrl ?? `http://127.0.0.1:${config.port}/mcp`;
    return { runId: run["id"], stage, deadline: new Date(Number(run["deadline_at"])).toISOString(),
      prompt: openingPrompt(stage, String(run["id"])),
      mcp: { transport: "http", url, headers: { Authorization: `Bearer ${token}` } },
      setup: { claudeCode: `claude mcp add --transport http job-finder-run ${url} --header "Authorization: Bearer ${token}"` } };
  });

  /** Recent spawner requests and responses, newest first. */
  app.get<{ Querystring: { limit?: string } }>("/api/spawner/exchanges", async req => {
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new AppError("invalid_request", "limit must be 1–500", 400);
    return { exchanges: db.prepare("SELECT * FROM spawner_exchanges ORDER BY id DESC LIMIT ?").all(limit) };
  });
}
