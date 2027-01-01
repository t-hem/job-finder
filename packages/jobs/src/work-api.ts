import { WAITING_ON_SEND } from "./send-queue.js";
import { APPLY_YOURSELF } from "./submission.js";
import { event } from "./events.js";
import { cancelCase, ENDED_STATES, hasSend, sqlList } from "./cases.js";
import { enterStage } from "./history.js";
import { rebalanceNow } from "./priority.js";
import { INTERVIEW_TYPES } from "./schema.js";
import { randomUUID } from "node:crypto";
import { cancelClosedPostings } from "./closed-postings.js";
import { ensureCapture, notThePosting, startApplication } from "./start.js";
import { adapterTodo } from "./adapter-todo.js";
import { adviseTarget, resolveTarget } from "./targets.js";
import type { AgentEdit } from "./agent-result.js";
import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { Services } from "./services.js";
import { AppError } from "./errors.js";
import { AUTO_REASON, LAZY_REASON } from "./reviews.js";
import { reviewPolicy } from "./applications.js";
import { STAGES, type StageEngine } from "./stages.js";
import type { Settings } from "./settings.js";

/**
 * Applications as work items. The list is every application, most recently updated first;
 * one item is its stage history (one row per stage entered: what produced it, its result and
 * artifacts), the agent work in flight, and whatever waits on you.
 */

type Row = Record<string, unknown>;

const CLOSED_STATES: readonly string[] = ENDED_STATES;
const decidedBy = (reason: unknown): "auto" | "lazy" | "you" => reason === AUTO_REASON ? "auto" : reason === LAZY_REASON ? "lazy" : "you";

/** An application that was never sent, else a refusal: a sent one is never skipped or redone. */
function notSentIn(db: DatabaseSync, id: string, verb: string): Row {
  const application = db.prepare("SELECT id,job_id,state,state_code,current_stage FROM applications WHERE id=?").get(id) as Row | undefined;
  if (!application) throw new AppError("application_missing", "Application not found", 404);
  const sent = application["state"] === "submitted" || hasSend(db, id);
  if (sent) throw new AppError("application_sent", `This application was sent (or its send is unconfirmed), so it cannot be ${verb}`, 409);
  return application;
}

export function workRoutes(app: FastifyInstance, services: Services): void {
  const { db, store, engine, library, screening } = services;
  const notSent = (id: string, verb: string) => notSentIn(db, id, verb);

  /**
   * The lists: active (queued, under way, or in error), held (behind the per-company limit),
   * submitted, and history (cancelled; excluded too when asked). Company, role and id narrow it
   * on the server, for history's thousands of excluded jobs.
   */
  app.get<{ Querystring: { view?: string; limit?: string; excluded?: string; ended?: string; company?: string; role?: string; id?: string } }>("/api/work", async req => {
    const view = req.query.view ?? "active";
    if (!["active", "held", "submitted", "history", "all"].includes(view)) throw new AppError("invalid_request", "view must be active, held, submitted, history or all", 400);
    const limit = req.query.limit === undefined ? 500 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw new AppError("invalid_request", "limit must be 1–2000", 400);
    const excluded = req.query.excluded === "1" || req.query.excluded === "true";
    const where: Record<string, string> = {
      active: `a.state NOT IN(${sqlList(ENDED_STATES)}) AND a.state NOT IN('held','board_off')`, held: "a.state='held'", submitted: "a.state='submitted'",
      history: excluded ? "a.state IN('cancelled','board_off','excluded')" : "a.state IN('cancelled','board_off')", all: "1=1" };
    const clauses = [where[view]!], params: string[] = [];
    // How it ended: excluded by screening, or cancelled for one reason.
    if (req.query.ended === "excluded" || req.query.ended === "board_off") { clauses.push("a.state=?"); params.push(req.query.ended); }
    else if (["posting_closed", "by_you", "duplicate"].includes(req.query.ended ?? "")) { clauses.push("a.state='cancelled' AND a.state_code=?"); params.push(req.query.ended!); }
    if (req.query.company?.trim()) { clauses.push("lower(j.company) LIKE ?"); params.push(`%${req.query.company.trim().toLowerCase()}%`); }
    if (req.query.role?.trim()) { clauses.push("lower(j.title) LIKE ?"); params.push(`%${req.query.role.trim().toLowerCase()}%`); }
    if (req.query.id?.trim()) {
      clauses.push("(a.id LIKE ? OR j.id LIKE ? OR EXISTS (SELECT 1 FROM job_aliases al WHERE al.job_id=j.id AND al.external_id LIKE ?))");
      const like = `%${req.query.id.trim()}%`; params.push(like, like, like);
    }
    const order = view === "active" || view === "held" ? "a.priority IS NULL, a.priority DESC, a.updated_at DESC" : "a.updated_at DESC";
    const rows = db.prepare(`SELECT a.id FROM applications a JOIN jobs j ON j.id=a.job_id WHERE ${clauses.join(" AND ")} ORDER BY ${order}, a.rowid DESC LIMIT ?`)
      .all(...params, limit) as Row[];
    const total = Number((db.prepare(`SELECT count(*) AS n FROM applications a JOIN jobs j ON j.id=a.job_id WHERE ${clauses.join(" AND ")}`).get(...params) as Row)["n"]);
    const settings = store.current().value;
    const items = rows.map(row => summary(db, engine, settings, String(row["id"])));
    const count = (clause: string) => Number((db.prepare(`SELECT count(*) AS n FROM applications a WHERE ${clause}`).get() as Row)["n"]);
    const counts = { active: count(where["active"]!), held: count("a.state='held'"), submitted: count("a.state='submitted'"),
      // The same clause as the list, so history's count matches its items with or without excluded.
      history: count(where["history"]!), excluded: count("a.state='excluded'") };
    // What needs you is counted over the whole active list (the header badge and "Only what needs
    // me" use it), not only the page fetched; other lists count the items they return.
    let needsYou = items.filter(item => item.needsYou).length;
    if (view === "active" && total > rows.length) {
      const rest = db.prepare(`SELECT a.id FROM applications a JOIN jobs j ON j.id=a.job_id WHERE ${clauses.join(" AND ")} ORDER BY ${order}, a.rowid DESC LIMIT -1 OFFSET ?`)
        .all(...params, rows.length) as Row[];
      needsYou += rest.filter(row => build(db, engine, settings, String(row["id"])).needsYou).length;
    }
    return { view, counts, total, needsYou, items };
  });

  /** Cancels now every case whose posting was taken down (the daily check, run by hand). */
  app.post("/api/postings/check-closed", async () => cancelClosedPostings(services));

  /** Interview rounds on a submitted case: each needs a time and a type; notes are optional. */
  const interviewBody = { type: "object", additionalProperties: false, required: ["scheduledAt", "type"], properties: {
    scheduledAt: { type: "string", maxLength: 40 }, type: { type: "string", maxLength: 60 }, notes: { type: "string", maxLength: 10000 } } };
  const checkInterview = (body: { scheduledAt: string; type: string }) => {
    const fields = [
      ...(!body.scheduledAt.trim() || Number.isNaN(Date.parse(body.scheduledAt)) ? [{ path: "/scheduledAt", message: "Choose the date and time" }] : []),
      ...(!(INTERVIEW_TYPES as readonly string[]).includes(body.type) ? [{ path: "/type", message: "Choose the interview type" }] : []),
    ];
    if (fields.length) throw new AppError("invalid_interview", fields.map(field => field.message).join("; "), 400, fields);
  };
  app.post<{ Params: { id: string }; Body: { scheduledAt: string; type: string; notes?: string } }>("/api/work/:id/interviews", { schema: { body: interviewBody } }, async req => {
    const application = db.prepare("SELECT state FROM applications WHERE id=?").get(req.params.id) as Row | undefined;
    if (!application) throw new AppError("application_missing", "Application not found", 404);
    if (application["state"] !== "submitted") throw new AppError("not_submitted", "Interviews are kept on a submitted application", 409);
    checkInterview(req.body);
    const id = randomUUID(), time = new Date(engine.now()).toISOString();
    db.prepare("INSERT INTO interviews(id,application_id,scheduled_at,type,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?)")
      .run(id, req.params.id, req.body.scheduledAt.trim(), req.body.type, req.body.notes?.trim() || null, time, time);
    return { id };
  });
  app.put<{ Params: { id: string }; Body: { scheduledAt: string; type: string; notes?: string } }>("/api/interviews/:id", { schema: { body: interviewBody } }, async req => {
    checkInterview(req.body);
    const changed = db.prepare("UPDATE interviews SET scheduled_at=?, type=?, notes=?, updated_at=? WHERE id=?")
      .run(req.body.scheduledAt.trim(), req.body.type, req.body.notes?.trim() || null, new Date(engine.now()).toISOString(), req.params.id).changes;
    if (!Number(changed)) throw new AppError("interview_missing", "Interview not found", 404);
    return { id: req.params.id };
  });
  app.delete<{ Params: { id: string } }>("/api/interviews/:id", async req => {
    if (!Number(db.prepare("DELETE FROM interviews WHERE id=?").run(req.params.id).changes)) throw new AppError("interview_missing", "Interview not found", 404);
    return { deleted: true };
  });

  app.get<{ Params: { id: string } }>("/api/work/:id", async req => detail(db, engine, store.current().value, req.params.id));

  /** The capture tailoring works from, and the profile it uses. */
  const tailoringInputs = (applicationId: string) => {
    const application = db.prepare("SELECT job_id FROM applications WHERE id=?").get(applicationId) as Row | undefined;
    if (!application) throw new AppError("application_missing", "Application not found", 404);
    const snapshot = db.prepare(`SELECT s.id,s.description_text,j.title FROM job_snapshots s JOIN jobs j ON j.id=s.job_id WHERE s.job_id=? AND s.completeness!='failed'
      ORDER BY s.completeness='complete' DESC, s.captured_at DESC, s.rowid DESC LIMIT 1`).get(String(application["job_id"])) as Row | undefined;
    return { snapshot, profile: library.profiles().at(-1) ?? null };
  };

  /** Which kind of résumé fits this posting: a recommendation for you to confirm or change. */
  app.get<{ Params: { id: string } }>("/api/work/:id/targets", async req => {
    const { snapshot, profile } = tailoringInputs(req.params.id);
    if (!profile) return { options: [], recommended: null, ambiguous: true, reason: "Import a career library first" };
    if (!snapshot) return { ...adviseTarget(library, profile, { title: "", descriptionText: "" }), recommended: null, ambiguous: true, reason: "Capture the posting first" };
    return adviseTarget(library, profile, { title: String(snapshot["title"]), descriptionText: String(snapshot["description_text"]) });
  });

  /**
   * Starts tailoring with the latest profile and the newest usable capture, as the kind of
   * résumé you chose (a target, or a template revision that declares one). It is pinned for
   * the whole chain; to change it, tailor again.
   */
  app.post<{ Params: { id: string }; Body: { profileRevisionId?: string; templateRevisionId?: string; target?: string } }>("/api/work/:id/tailor", {
    schema: { body: { type: "object", additionalProperties: false, properties: { profileRevisionId: { type: "string", minLength: 1 }, templateRevisionId: { type: "string", minLength: 1 },
      target: { type: "string", pattern: "^[a-z0-9-]+$" } } } },
  }, async req => {
    let { snapshot, profile } = tailoringInputs(req.params.id);
    // A stored capture of some other page (a careers search, a closed posting) is taken again first.
    if (snapshot && services.capture && notThePosting(String(snapshot["title"]), String(snapshot["description_text"]), "")) {
      const fresh = await ensureCapture(services, req.params.id, engine.now, true);
      if ("cancelled" in fresh) return { cancelled: true, detail: fresh.cancelled };
      ({ snapshot, profile } = tailoringInputs(req.params.id));
    }
    if (!snapshot) throw new AppError("snapshot_missing", "Capture the posting (or paste its text) before tailoring", 409);
    const profileRevisionId = req.body?.profileRevisionId ?? profile?.id;
    if (!profileRevisionId || !library.templates().length) throw new AppError("library_missing", "Import a profile and a template first", 409);
    if (!req.body?.target && !req.body?.templateRevisionId) {
      const advice = profile ? adviseTarget(library, profile, { title: String(snapshot["title"]), descriptionText: String(snapshot["description_text"]) }) : null;
      throw new AppError("target_required", `Choose which kind of résumé to build${advice?.recommended ? ` (recommended: ${advice.recommended}; ${advice.reason})` : ""}`, 409);
    }
    const { target, template } = resolveTarget(library, { ...(req.body.target ? { target: req.body.target } : {}), ...(req.body.templateRevisionId ? { templateRevisionId: req.body.templateRevisionId } : {}) });
    const advice = profile ? adviseTarget(library, profile, { title: String(snapshot["title"]), descriptionText: String(snapshot["description_text"]) }) : null;
    const targetReason = `You picked the ${target} résumé${advice?.recommended ? advice.recommended === target ? `, which was the recommended kind: ${advice.reason}` : `; ${advice.recommended} was recommended (${advice.reason})` : ""}.`;
    const started = engine.tailor({ applicationId: req.params.id, jobSnapshotId: String(snapshot["id"]), profileRevisionId, templateRevisionId: template.id, target, targetReason });
    const settings = store.current().value;
    const dispatch = settings.spawner.provider === "manual" ? "hand it off from the application page"
      : !settings.enabled ? "starts once jobs are enabled" : settings.paused ? "starts once jobs are unpaused" : "starts shortly";
    return { ...started, dispatch };
  });

  /** This application's own review policies; null returns a kind to the global setting. */
  app.post<{ Params: { id: string }; Body: { resume?: "auto" | "required" | null; application?: "auto" | "required" | null } }>("/api/work/:id/policy", {
    schema: { body: { type: "object", additionalProperties: false, minProperties: 1, properties: {
      resume: { enum: ["auto", "required", null] }, application: { enum: ["auto", "required", null] } } } },
  }, async req => ({ overrides: services.applications.setReviewOverrides(req.params.id, req.body) }));

  /** Cancels the case with your reason, at any point short of a send. */
  app.post<{ Params: { id: string }; Body: { reason: string } }>("/api/work/:id/cancel", {
    schema: { body: { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", minLength: 1, maxLength: 2000 } } } },
  }, async req => ({ cancelled: true, ...cancelCase(services, req.params.id, { code: "by_you", reason: req.body.reason }) }));

  /**
   * An error you have looked at: the form is filled again with the selected résumé, for you to
   * approve and send. An unconfirmed send is settled first (it was sent, or it was not).
   */
  app.post<{ Params: { id: string } }>("/api/work/:id/retry", async req => {
    const application = db.prepare("SELECT state,state_code FROM applications WHERE id=?").get(req.params.id) as Row | undefined;
    if (!application) throw new AppError("application_missing", "Application not found", 404);
    if (application["state"] !== "error") throw new AppError("not_error", "Only a case in error is tried again this way", 409);
    if (hasSend(db, req.params.id)) throw new AppError("application_sent", "Say first whether the last send went through", 409);
    const time = new Date(engine.now()).toISOString();
    db.prepare("UPDATE applications SET state='review_required', state_code=NULL, state_reason=NULL, block_reason=NULL, updated_at=? WHERE id=?").run(time, req.params.id);
    enterStage(db, { applicationId: req.params.id, stage: "ready_to_prepare", by: "you", detail: "Tried again after an error: the form is filled again", at: engine.now() });
    return { retried: true };
  });

  /**
   * Starts an application: captures the posting if needed, then tailors as the kind named, else
   * the recommended kind. A close call waits for you to choose.
   */
  app.post<{ Params: { id: string }; Body: { target?: string } }>("/api/work/:id/start", {
    schema: { body: { type: "object", additionalProperties: false, properties: { target: { type: "string", pattern: "^[a-z0-9-]+$" } } } },
  }, async req => startApplication(services, req.params.id, { by: "you", ...(req.body?.target ? { target: req.body.target } : {}) }, engine.now));

  /**
   * Adds a case to the queue: one cancelled, excluded by screening, or held behind its company's
   * limit. It stays in the queue (past the company's limit) and starts again from tailoring. One
   * that was sent, or whose posting is gone, cannot be added.
   */
  app.post<{ Params: { id: string } }>("/api/work/:id/add-to-queue", async req => {
    const application = notSent(req.params.id, "added to the queue");
    if (application["state_code"] === "posting_closed") throw new AppError("posting_closed", "The job posting is no longer available", 409);
    if (!["cancelled", "excluded", "held", "discovered", "board_off"].includes(String(application["state"])))
      return { added: false, detail: "Already in the queue" };
    screening.requeue(String(application["job_id"]), store.current().revision);
    rebalanceNow(services);
    return { added: true };
  });

  /**
   * Decides a possible duplicate. The same job: this application is cancelled (its stages
   * cancelled), pointing at the other. Different jobs: the question is closed and nothing else
   * changes.
   */
  app.post<{ Params: { id: string; matchId: string }; Body: { same: boolean } }>("/api/work/:id/duplicates/:matchId", {
    schema: { body: { type: "object", additionalProperties: false, required: ["same"], properties: { same: { type: "boolean" } } } },
  }, async req => {
    // Either listing's page may decide it; the other listing is whichever side this one is not.
    const match = db.prepare(`SELECT m.state,o.id AS other_job_id,o.company,o.title,(SELECT id FROM applications WHERE job_id=o.id) AS other_application
      FROM job_matches m JOIN applications a ON a.job_id IN(m.job_id,m.other_job_id)
      JOIN jobs o ON o.id=CASE WHEN m.job_id=a.job_id THEN m.other_job_id ELSE m.job_id END
      WHERE m.id=? AND a.id=?`).get(req.params.matchId, req.params.id) as Row | undefined;
    if (!match) throw new AppError("match_missing", "No such possible duplicate for this application", 404);
    if (match["state"] !== "open") throw new AppError("match_decided", `Already decided: ${String(match["state"])}`, 409);
    // "Same job" skips this application; one sent, or whose send is unconfirmed, cannot be skipped,
    // so nothing is recorded (decide it from the other listing's page, or settle the send first).
    if (req.body.same && hasSend(db, req.params.id))
      throw new AppError("application_sent", "This application was sent (or its send is unconfirmed), so it cannot be the one skipped; decide from the other listing's page", 409);
    const time = new Date(engine.now()).toISOString();
    db.prepare("UPDATE job_matches SET state=?,decided_at=?,decided_by='you' WHERE id=? AND state='open'").run(req.body.same ? "same" : "different", time, req.params.matchId);
    event(db, "posting.duplicate_decided", "application", req.params.id, { matchId: req.params.matchId, same: req.body.same, otherJobId: match["other_job_id"] }, engine.now());
    if (!req.body.same) return { same: false };
    const reason = `Same job as ${String(match["company"])}: ${String(match["title"])} (application ${String(match["other_application"])})`;
    try { return { same: true, ...cancelCase(services, req.params.id, { code: "duplicate", reason }) }; }
    catch (error) {
      // Without the cancellation the decision would hold both listings with nothing left to ask: it is undone.
      db.prepare("UPDATE job_matches SET state='open', decided_at=NULL, decided_by=NULL WHERE id=? AND state='same'").run(req.params.matchId);
      throw error;
    }
  });

  app.get<{ Params: { id: string } }>("/api/stages/:id", async req => {
    const run = engine.get(req.params.id);
    if (!run) throw new AppError("stage_missing", "Stage run not found", 404);
    return { applicationId: run["application_id"], stage: stageView(db, engine, store.current().value, run),
      sessions: db.prepare("SELECT id,sequence,provider,instance,external_id,state,reason,error,created_at,closed_at,last_activity_at FROM agent_sessions WHERE stage_run_id=? ORDER BY sequence").all(req.params.id),
      tools: db.prepare("SELECT * FROM tool_events WHERE stage_run_id=? ORDER BY sequence").all(req.params.id),
      exchanges: db.prepare("SELECT * FROM spawner_exchanges WHERE stage_run_id=? ORDER BY id").all(req.params.id),
      instructions: run["instructions"], prompt: { id: run["prompt_id"], harness: run["harness"], model: run["model"], tools: JSON.parse(String(run["tools_json"])) },
      result: run["result_json"] === null ? null : JSON.parse(String(run["result_json"])) };
  });
  app.post<{ Params: { id: string } }>("/api/stages/:id/resume", async req => engine.spawn(req.params.id, "resume"));
  app.post<{ Params: { id: string } }>("/api/stages/:id/handoff", async req => engine.handoff(req.params.id));
  app.post<{ Params: { id: string } }>("/api/stages/:id/retry", async req => { engine.retryNow(req.params.id); return { queued: true }; });
  app.post<{ Params: { id: string }; Body: { reason?: string } }>("/api/stages/:id/cancel", async req => {
    engine.cancel(req.params.id, (req.body as { reason?: string } | undefined)?.reason ?? "Cancelled by you");
    return { cancelled: true };
  });

  /**
   * Stats straight from the stage history: per stage, how many applications entered it, how
   * many are in it now, how long it took, and how it ended. Stages are whatever was written.
   */
  app.get<{ Querystring: { since?: string } }>("/api/stats", async req => {
    const since = req.query.since ?? "0000";
    const rows = db.prepare(`SELECT stage, count(*) AS entered, sum(finished_at IS NULL) AS current,
        min(entered_at) AS first_entered, max(entered_at) AS last_entered
      FROM stage_history WHERE entered_at>=? GROUP BY stage ORDER BY min(id)`).all(since) as Row[];
    const durations = db.prepare(`SELECT stage, (julianday(finished_at)-julianday(entered_at))*86400000 AS ms FROM stage_history
      WHERE entered_at>=? AND finished_at IS NOT NULL ORDER BY stage, ms`).all(since) as Row[];
    const outcomes = db.prepare(`SELECT stage, coalesce(outcome,'open') AS outcome, count(*) AS n FROM stage_history WHERE entered_at>=? GROUP BY stage, outcome`).all(since) as Row[];
    return { since, stages: rows.map(row => {
      const ms = durations.filter(entry => entry["stage"] === row["stage"]).map(entry => Number(entry["ms"]));
      return { stage: row["stage"], entered: Number(row["entered"]), current: Number(row["current"]),
        medianMs: ms.length ? Math.round(ms[Math.floor(ms.length / 2)]!) : null,
        outcomes: Object.fromEntries(outcomes.filter(entry => entry["stage"] === row["stage"]).map(entry => [String(entry["outcome"]), Number(entry["n"])])) };
    }) };
  });

  /** Recent spawner requests and responses, newest first. */
  app.get<{ Querystring: { limit?: string } }>("/api/spawner/exchanges", async req => {
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new AppError("invalid_request", "limit must be 1–500", 400);
    return { exchanges: db.prepare("SELECT * FROM spawner_exchanges ORDER BY id DESC LIMIT ?").all(limit) };
  });
}

// ---------- derivation ----------

function stageView(db: DatabaseSync, engine: StageEngine, settings: Settings, run: Row) {
  const id = String(run["id"]);
  const session = db.prepare("SELECT id,sequence,provider,state,external_id,created_at FROM agent_sessions WHERE stage_run_id=? ORDER BY sequence DESC LIMIT 1").get(id) as Row | undefined;
  const failure = db.prepare("SELECT error FROM agent_sessions WHERE stage_run_id=? AND state='failed' ORDER BY sequence DESC LIMIT 1").get(id) as Row | undefined;
  // A create Switchboard refused (or never answered) waits here and is resent by itself.
  const queued = db.prepare("SELECT s.error,p.retry_at FROM agent_sessions s JOIN stage_submissions p ON p.session_id=s.id WHERE s.stage_run_id=? AND s.state='requested' AND s.error IS NOT NULL ORDER BY s.sequence DESC LIMIT 1").get(id) as Row | undefined;
  const calls = Number((db.prepare("SELECT count(*) AS n FROM tool_events WHERE stage_run_id=?").get(id) as Row)["n"]);
  const last = run["last_activity_at"] === null ? null : Number(run["last_activity_at"]);
  const idle = run["state"] === "dispatched" && (last ?? 0) < engine.now() - settings.spawner.idleMinutes * 60_000;
  return { id, stage: run["stage"], label: (STAGES as Record<string, { label: string } | undefined>)[String(run["stage"])]?.label ?? String(run["stage"]), state: run["state"], idle,
    lastActivityAt: last === null ? null : new Date(last).toISOString(), createdAt: run["created_at"], finishedAt: run["finished_at"],
    sessions: session ? Number(session["sequence"]) : 0, session: session ?? null, toolCalls: calls,
    dispatchFailures: Number(run["dispatch_failures"]), lastError: failure?.["error"] ?? null,
    nextAttemptAt: run["state"] === "pending" ? new Date(Number(run["available_at"])).toISOString() : null,
    resumeVersionId: run["resume_version_id"] ?? null,
    notStarted: queued ? { reason: String(queued["error"]), retryAt: new Date(Number(queued["retry_at"])).toISOString() } : null };
}

/**
 * Each time a stage's agent was sent again (by you, or automatically after it went quiet): when,
 * by whom, and when the agent it replaced was last heard from.
 */
function resends(db: DatabaseSync, row: Row): { at: string; by: "you" | "automatic"; previousLastActivity: string | null; previousState: string | null; why: string | null }[] {
  if (!row["stage_run_id"]) return [];
  const sessions = db.prepare("SELECT sequence,reason,state,error,created_at,last_activity_at FROM agent_sessions WHERE stage_run_id=? ORDER BY sequence").all(String(row["stage_run_id"])) as Row[];
  return sessions.flatMap((session, index) => {
    if (index === 0 || session["reason"] === "dispatch") return [];
    const previous = sessions[index - 1]!;
    return [{ at: String(session["created_at"]), by: session["reason"] === "auto-resume" ? "automatic" as const : "you" as const,
      previousLastActivity: previous["last_activity_at"] == null ? null : new Date(Number(previous["last_activity_at"])).toISOString(),
      previousState: previous["state"] == null ? null : String(previous["state"]), why: previous["error"] == null ? null : String(previous["error"]) }];
  });
}

/** One stage history row, as the client shows it. */
function historyRow(row: Row) {
  const entered = Date.parse(String(row["entered_at"])), finished = row["finished_at"] ? Date.parse(String(row["finished_at"])) : null;
  return { id: row["id"], stage: row["stage"], enteredAt: row["entered_at"], enteredBy: row["entered_by"], detail: row["detail"] ?? null,
    stageRunId: row["stage_run_id"] ?? null, finishedAt: row["finished_at"] ?? null, outcome: row["outcome"] ?? null,
    producedBy: row["produced_by"] ?? null, result: row["result"] ?? null,
    resultData: row["result_json"] ? JSON.parse(String(row["result_json"])) : null,
    artifacts: row["artifacts_json"] ? JSON.parse(String(row["artifacts_json"])) : [],
    durationMs: finished === null ? null : finished - entered };
}

/**
 * What a résumé review shows: the kind of résumé and why, and each rewrite beside its approved
 * prose with what the checks flagged and the operator's evidence (for you, never the employer).
 */
function resumeReview(db: DatabaseSync, review: Row) {
  const context = JSON.parse(String(review["context_json"] ?? "{}")) as { edits?: AgentEdit[]; target?: string | null; targetReason?: string | null };
  const evidenceOf = (revisionId?: string): string | null => {
    if (!revisionId) return null;
    const row = db.prepare("SELECT evidence_json FROM bullet_revisions WHERE id=?").get(revisionId) as Row | undefined;
    const evidence = row ? JSON.parse(String(row["evidence_json"])) as { details?: string; approximateMetrics?: boolean } : {};
    return evidence.details ? `${evidence.details}${evidence.approximateMetrics ? " (figures approximate)" : ""}` : null;
  };
  return { resumeVersionId: String(review["subject_id"]), detail: String(review["detail"]), target: context.target ?? null, targetReason: context.targetReason ?? null,
    edits: (context.edits ?? []).map(edit => ({ bulletId: edit.bulletId, before: edit.before, after: edit.after, reason: edit.reason ?? null, flagged: edit.flagged ?? [], evidence: evidenceOf(edit.revisionId) })) };
}

/**
 * Where an application stands: its open history row, the agent work in flight, and whatever
 * waits on you. Nothing here knows the list of stages; it reads what was written.
 */
function build(db: DatabaseSync, engine: StageEngine, settings: Settings, id: string) {
  const application = db.prepare(`SELECT a.*,j.company,j.title,j.location,j.canonical_url FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=?`).get(id) as Row | undefined;
  if (!application) throw new AppError("application_missing", "Application not found", 404);
  const state = String(application["state"]);
  const closed = CLOSED_STATES.includes(state);
  const open = db.prepare("SELECT * FROM stage_history WHERE application_id=? AND finished_at IS NULL ORDER BY id DESC LIMIT 1").get(id) as Row | undefined;
  const last = open ?? db.prepare("SELECT * FROM stage_history WHERE application_id=? ORDER BY id DESC LIMIT 1").get(id) as Row | undefined;
  const activeRun = db.prepare("SELECT * FROM stage_runs WHERE application_id=? AND state IN('pending','dispatched') ORDER BY created_at DESC LIMIT 1").get(id) as Row | undefined;
  const agent = activeRun ? stageView(db, engine, settings, activeRun) : null;
  const reviews = db.prepare("SELECT id,subject_type,subject_id,subject_version,title,detail,version,created_at,context_json FROM attention_items WHERE application_id=? AND state='open' ORDER BY created_at").all(id) as Row[];
  const attempt = db.prepare("SELECT id,state,manifest_json,outcome_json,created_at,finished_at FROM application_attempts WHERE application_id=? AND state!='cancelled' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id) as Row | undefined;
  const policies = { resume: reviewPolicy(db, settings, id, "resume"), application: reviewPolicy(db, settings, id, "application") };
  // Each thing that cannot move without you, in words.
  const waiting: { kind: string; detail: string; code?: string; reviewId?: string; version?: number; stageRunId?: string; attemptId?: string; manifestHash?: string;
    matchId?: string; otherApplicationId?: string; resume?: ReturnType<typeof resumeReview> }[] = [];
  if (!closed) {
    // A possible duplicate is only yours to decide; nothing approves it in bulk.
    // Asked on both listings' pages, either may be the one you skip; only while the other listing
    // is alive (one cancelled or excluded will never be sent, so there is nothing to decide).
    for (const match of db.prepare(`SELECT m.id,m.reasons_json,o.company,o.title,o.location,oa.id AS other_application,oa.state AS other_state
        FROM job_matches m JOIN jobs o ON o.id=CASE WHEN m.job_id=?1 THEN m.other_job_id ELSE m.job_id END JOIN applications oa ON oa.job_id=o.id
        WHERE ?1 IN(m.job_id,m.other_job_id) AND m.state='open' AND oa.state NOT IN('cancelled','excluded') ORDER BY m.created_at, m.rowid`).all(String(application["job_id"])) as Row[])
      waiting.push({ kind: "possible-duplicate", matchId: String(match["id"]), otherApplicationId: String(match["other_application"]),
        detail: `Possibly the same job as ${String(match["company"])}: ${String(match["title"])}${match["location"] ? ` (${String(match["location"])})` : ""}, which is ${String(match["other_state"])}. ${(JSON.parse(String(match["reasons_json"])) as string[]).join("; ")}.` });
    for (const review of reviews) {
      // Waiting on answers is not something to approve: it is done on the Answers page, and the
      // application carries on by itself once they are in.
      if (review["subject_type"] === "application-handoff" && String(review["subject_version"]).startsWith("unanswered_questions:")) {
        // Found while filling: which question appeared, and what the page showed when it stopped.
        const found = (JSON.parse(String(review["context_json"] ?? "{}")) as { foundWhileFilling?: { at: string; questions: string[]; formScreenshots: string[] } }).foundWhileFilling;
        waiting.push({ kind: "questions", detail: String(review["detail"]), ...(found ? { found: { at: found.at, questions: found.questions, formScreenshots: found.formScreenshots } } : {}) });
        continue;
      }
      // A handoff (a puzzle, a step only you can do) and an unconfirmed send are done, not
      // approved: they carry no review id, so neither Approve nor a Lazy pass can close them.
      if (review["subject_type"] === "application-handoff") { waiting.push({ kind: "handoff", detail: String(review["title"]) }); continue; }
      if (review["subject_type"] === "submission-reconcile") {
        // With what the send saw (what the site answered once submit was pressed), to decide by.
        const saw = attempt?.["state"] === "unknown" ? (JSON.parse(String(attempt["outcome_json"] ?? "{}")) as { detail?: string }).detail : undefined;
        waiting.push({ kind: "confirm-outcome", detail: saw ? `${String(review["title"])}. ${saw}` : String(review["title"]) }); continue;
      }
      waiting.push({ kind: String(review["subject_type"]), detail: String(review["title"]), reviewId: String(review["id"]), version: Number(review["version"]),
        ...(review["subject_type"] === "resume" ? { resume: resumeReview(db, review) } : {}) });
    }
    // Started, but the recommendation was a close call: the kind of résumé is yours to choose.
    const reason = String(application["block_reason"] ?? "");
    if (reason.startsWith("choose_kind:")) waiting.push({ kind: "choose-kind", detail: reason.slice("choose_kind:".length).trim() });
    // Screening could not decide (a location or role it could not read): start it or skip it.
    if (state === "discovered" && (db.prepare("SELECT decision FROM screening_decisions WHERE job_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(String(application["job_id"])) as Row | undefined)?.["decision"] === "needs_review")
      waiting.push({ kind: "screening", detail: `Screening could not decide${reason ? `: ${reason}` : ""}. Start it or cancel it.` });
    // An error waits on you, with what went wrong.
    // An unknown send is one thing to do (confirm it), not also an error beside it.
    if (state === "error" && !(attempt?.["state"] === "unknown" && waiting.some(entry => entry.kind === "confirm-outcome"))) waiting.push({ kind: "error", detail: String(application["state_reason"] ?? "Something went wrong"), code: String(application["state_code"] ?? "") });
    // You ended its send (the site flagged it): you apply on the site yourself.
    if (reason.startsWith(`${APPLY_YOURSELF}:`)) waiting.push({ kind: "apply-yourself", detail: reason.slice(APPLY_YOURSELF.length + 1).trim() });
    if (reason.startsWith("start_failed:")) waiting.push({ kind: "start-failed", detail: reason.slice("start_failed:".length).trim() });
    if (attempt?.["state"] === "draft") waiting.push({ kind: "application-approval", detail: "Approve the filled application", attemptId: String(attempt["id"]),
      manifestHash: String((JSON.parse(String(attempt["manifest_json"])) as Row)["manifestHash"]) });
    // Queued for the send job, it waits on nothing of yours.
    if (attempt?.["state"] === "approved" && application["current_stage"] !== WAITING_ON_SEND) waiting.push({ kind: "send", detail: "Approved and ready to send", attemptId: String(attempt["id"]) });
    if (agent?.idle) waiting.push({ kind: "agent-idle", detail: `${agent.label}: no tool call since ${agent.lastActivityAt}`, stageRunId: agent.id });
    if (agent && agent.state === "pending" && agent.dispatchFailures) waiting.push({ kind: "agent-failed", detail: `${agent.label}: ${agent.lastError}`, stageRunId: agent.id });
  }
  const stage = last ? { stage: String(last["stage"]), enteredAt: last["entered_at"], enteredBy: last["entered_by"], detail: last["detail"] ?? null, open: Boolean(open) } : null;
  return { application, state, closed, stage, agent, reviews, attempt, policies, waiting, needsYou: waiting.length > 0,
    adapterTodo: closed ? null : adapterTodo(db, String(application["job_id"])) };
}

function summary(db: DatabaseSync, engine: StageEngine, settings: Settings, id: string) {
  const { application, state, closed, stage, agent, waiting, needsYou, policies, attempt, adapterTodo: todo } = build(db, engine, settings, id);
  const stages = Number((db.prepare("SELECT count(*) AS n FROM stage_history WHERE application_id=?").get(id) as Row)["n"]);
  return { id, company: application["company"], title: application["title"], location: application["location"], url: application["canonical_url"],
    state, closed, needsYou, waiting, updatedAt: application["updated_at"], createdAt: application["created_at"], blockReason: application["block_reason"],
    sending: attempt?.["state"] === "submitting", stage, stages, agent: agent ? { id: agent.id, stage: agent.stage, state: agent.state, idle: agent.idle, toolCalls: agent.toolCalls, sessions: agent.sessions } : null, policies,
    adapterTodo: todo, priority: application["priority_json"] ? JSON.parse(String(application["priority_json"])) : null, ...caseFacts(db, application) };
}

/** What every view of a case shows: its ids, how it ended (or why it waits), and whether an interview is set. */
function caseFacts(db: DatabaseSync, application: Row) {
  const jobId = String(application["job_id"]);
  return { jobId, postingIds: (db.prepare("SELECT DISTINCT external_id FROM job_aliases WHERE job_id=? AND external_id IS NOT NULL").all(jobId) as Row[]).map(row => String(row["external_id"])),
    stateCode: application["state_code"] ?? null, stateReason: application["state_reason"] ?? null,
    interviewScheduled: db.prepare("SELECT 1 FROM interviews WHERE application_id=? AND length(trim(scheduled_at))>0 AND length(trim(type))>0 LIMIT 1").get(String(application["id"])) !== undefined };
}

function detail(db: DatabaseSync, engine: StageEngine, settings: Settings, id: string) {
  const built = build(db, engine, settings, id);
  const { application } = built;
  const overrides = JSON.parse(String(application["review_overrides_json"])) as Partial<Settings["reviews"]>;
  const attempts = (db.prepare("SELECT id FROM application_attempts WHERE application_id=?").all(id) as Row[]).map(row => String(row["id"]));
  const items = (db.prepare("SELECT id FROM attention_items WHERE application_id=?").all(id) as Row[]).map(row => String(row["id"]));
  const subjects = [...attempts, ...items];
  const events = db.prepare(`SELECT id,occurred_at,kind,subject_type,subject_id,payload_json FROM events
    WHERE (subject_type='application' AND subject_id=?) ${subjects.length ? `OR subject_id IN(${subjects.map(() => "?").join(",")})` : ""}
    ORDER BY id`).all(id, ...subjects) as Row[];
  const resumes = db.prepare(`SELECT r.id,r.phase,r.parent_resume_id,r.stage_run_id,lower(hex(r.text_hash)) AS text_hash,r.created_at FROM resume_versions r JOIN job_snapshots s ON s.id=r.job_snapshot_id
    WHERE s.job_id=? ORDER BY r.created_at DESC, r.rowid DESC`).all(String(application["job_id"])) as Row[];
  const decisions = db.prepare(`SELECT id,subject_type,subject_id,decision,reason,created_at FROM review_decisions WHERE subject_id IN(${["?", ...resumes.map(() => "?"), ...attempts.map(() => "?")].join(",")}) ORDER BY created_at`)
    .all(id, ...resumes.map(row => String(row["id"])), ...attempts) as Row[];
  const snapshot = db.prepare("SELECT id,completeness,captured_at FROM job_snapshots WHERE job_id=? ORDER BY completeness='complete' DESC, captured_at DESC, rowid DESC LIMIT 1").get(String(application["job_id"])) ?? null;
  return {
    id, company: application["company"], title: application["title"], location: application["location"], url: application["canonical_url"],
    state: built.state, closed: built.closed, needsYou: built.needsYou, waiting: built.waiting, adapterTodo: built.adapterTodo, blockReason: application["block_reason"], sending: built.attempt?.["state"] === "submitting", updatedAt: application["updated_at"],
    selectedResumeId: application["selected_resume_id"] ?? null, snapshot, stage: built.stage, agent: built.agent, ...caseFacts(db, application),
    interviews: (db.prepare("SELECT id,scheduled_at,type,notes,created_at,updated_at FROM interviews WHERE application_id=? ORDER BY scheduled_at, created_at").all(id) as Row[])
      .map(row => ({ id: row["id"], scheduledAt: row["scheduled_at"], type: row["type"], notes: row["notes"] ?? "", createdAt: row["created_at"], updatedAt: row["updated_at"] })),
    // The stage history: one row per stage entered, oldest first.
    history: (db.prepare("SELECT * FROM stage_history WHERE application_id=? ORDER BY id").all(id) as Row[]).map(row => ({ ...historyRow(row), resends: resends(db, row) })),
    policies: { effective: built.policies, overrides, global: settings.reviews },
    stageRuns: (db.prepare("SELECT * FROM stage_runs WHERE application_id=? ORDER BY created_at DESC, rowid DESC").all(id) as Row[]).map(run => stageView(db, engine, settings, run)),
    reviews: built.reviews,
    attempt: built.attempt ? { id: built.attempt["id"], state: built.attempt["state"], manifestHash: (JSON.parse(String(built.attempt["manifest_json"])) as Row)["manifestHash"] ?? null } : null,
    resumes, decisions: decisions.map(row => ({ ...row, by: decidedBy(row["reason"]) })),
    events: events.map(row => ({ id: row["id"], at: row["occurred_at"], kind: row["kind"], subjectType: row["subject_type"], subjectId: row["subject_id"], payload: JSON.parse(String(row["payload_json"])) })),
  };
}
