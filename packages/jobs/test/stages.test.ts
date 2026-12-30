import assert from "node:assert/strict";
import { AppError } from "../src/errors.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { buildServer } from "../src/server.js";
import { createServices, logExchange } from "../src/services.js";
import { SwitchboardSpawner, type AgentSpawner, type SpawnerCreateRequest } from "../src/adapters/spawner.js";
import { checkResult, lineDiff } from "../src/stages.js";
import { AUTO_REASON } from "../src/reviews.js";
import type { StructuredResume } from "../src/resume.js";
import type { Settings } from "../src/settings.js";

const TOKEN = "stages-fixture-token-0123456789";

/**
 * A spawner that only records what it is asked. It has no way to report a session's state:
 * the engine must never need one. `onCreate` plays whatever happens on the host while the
 * create request is out (an agent racing ahead, a refusal).
 */
class RecordingSpawner implements AgentSpawner {
  readonly provider = "fake";
  readonly created: SpawnerCreateRequest[] = [];
  readonly stopped: string[] = [];
  onCreate?: (request: SpawnerCreateRequest) => void | Promise<void>;
  async create(request: SpawnerCreateRequest) {
    this.created.push(request);
    await this.onCreate?.(request);
    return { id: `ext-${this.created.length}` };
  }
  async stop(id: string) { this.stopped.push(id); }
}
const tokenOf = (request: SpawnerCreateRequest) => request.mcpServers![0]!.headers!["Authorization"]!.replace(/^Bearer /, "");

/** Bullets the operator cleared for software résumés. */
const CLEARED = { kind: "employment", employer: "Acme", role: "Engineer", targets: ["software"], interviewReadiness: "ready" };

function fixture(t: TestContext, options: { applications?: number; provider?: "fake" | "manual"; spawner?: Partial<Settings["spawner"]>; reviews?: Partial<Settings["reviews"]> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-stages-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  const config = { port: 7796, token: TOKEN, allowedOrigins: [] };
  let clock = 1_800_000_000_000;
  const spawner = new RecordingSpawner();
  const services = createServices(config, store, dir, { now: () => clock,
    spawner: ({ provider }) => provider === "manual" ? { provider, instance: "paste", spawner: { provider } } : { provider, instance: "test", spawner } });
  const app = buildServer(config, store, dir, { services });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { library, postings } = services;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Ada Lovelace", email: "ada@example.com" }, summary: "Platform engineer.", facts: [], suggestions: [] } });
  const bullets = library.addBullets({ profileRevisionId: profile.id, bullets: [
    { bulletId: "b-go", prose: "Built Go services.", tags: ["go"], filters: CLEARED }, { bulletId: "b-db", prose: "Tuned PostgreSQL.", tags: ["postgresql"], filters: CLEARED }] });
  const template = library.addTemplate({ templateId: "base", data: { name: "Base", target: "software", sections: [
    { id: "summary", title: "Summary", type: "facts", factKeys: ["summary"] }, { id: "experience", title: "Experience", type: "bullets", limit: 2 }] } });
  const applications: { applicationId: string; snapshotId: string }[] = [];
  for (let i = 0; i < (options.applications ?? 1); i++) {
    const { jobId, applicationId } = postings.ingest({ adapterId: "fixture", company: `Acme ${i}`, title: "Platform Engineer", originalUrl: `https://acme.example/${i}`, descriptionText: "Go and PostgreSQL", provenance: "browser" });
    const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Platform Engineer\nWe need Go and PostgreSQL.",
      screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
    applications.push({ applicationId, snapshotId });
  }
  const current = store.current();
  store.update(current.revision, { ...current.value, enabled: true, paused: false,
    reviews: { ...current.value.reviews, ...options.reviews },
    spawner: { ...current.value.spawner, provider: options.provider ?? "fake", ...options.spawner } });
  const api = async (url: string, payload?: unknown) => {
    const response = await app.inject({ url, method: payload === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${TOKEN}` }, ...(payload === undefined ? {} : { payload }) });
    return { status: response.statusCode, body: response.json() };
  };
  const mcp = async (token: string, method: string, params: unknown = {}) => {
    const response = await app.inject({ url: "/mcp", method: "POST", headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: "2.0", id: 1, method, params } });
    return { status: response.statusCode, body: response.statusCode === 202 ? null : response.json() };
  };
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const response = await mcp(token, "tools/call", { name, arguments: args });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.result as { isError: boolean; structuredContent: Record<string, unknown>; content: { text: string }[] };
  };
  const tailor = async (index = 0) => {
    const response = await api(`/api/work/${applications[index]!.applicationId}/tailor`, { target: "software" });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return String(response.body.stageRunId);
  };
  const stage = (id: string) => services.db.prepare("SELECT * FROM stage_runs WHERE id=?").get(id)!;
  const stagesOf = (index = 0) => services.db.prepare("SELECT * FROM stage_runs WHERE application_id=? ORDER BY created_at, rowid").all(applications[index]!.applicationId);
  const advance = (ms: number) => { clock += ms; };
  return { dir, store, services, app, spawner, applications, profile, template, bullets, api, mcp, call, tailor, stage, stagesOf, advance, engine: services.engine };
}
type Fixture = ReturnType<typeof fixture>;

/** Plays a complete, honest agent for whichever stage the token belongs to. */
async function finishStage(f: Fixture, token: string) {
  const task = (await f.call(token, "get_task")).structuredContent;
  if (task["stage"] === "assemble") {
    assert.equal((await f.call(token, "select_bullet", { sectionId: "experience", bulletId: "b-go" })).isError, false);
    return f.call(token, "finalize_resume");
  }
  const resume = (await f.call(token, "get_assembled_resume")).structuredContent as { bullets: { bulletId: string }[] };
  return f.call(token, "submit_edits", { edits: [{ bulletId: resume.bullets[0]!.bulletId, after: "Built and operated Go services." }] });
}

const execution=(status:string,extra:Record<string,unknown>={})=>({version:2,id:"t",sessionId:null,status,reason:null,exitCode:null,signal:null,endedAt:null,error:null,...extra});

test("a stage handed off by paste is worked entirely over MCP, and finishing it creates the next stage", async t => {
  const f = fixture(t, { provider: "manual" });
  const assembleId = await f.tailor();
  assert.equal((await f.engine.dispatch()).started.length, 0, "the manual provider never spawns");
  assert.equal(f.stage(assembleId).state, "pending");

  const handoff = (await f.api(`/api/stages/${assembleId}/handoff`, {})).body;
  assert.equal(handoff.mcp.name, "job-finder");
  assert.match(handoff.setup.claudeCode, /claude mcp add --transport http job-finder/);
  const token = handoff.mcp.headers.Authorization.replace("Bearer ", "");
  assert.equal(f.stage(assembleId).state, "dispatched");
  const tools = (await f.mcp(token, "tools/list")).body.result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(tools.includes("finalize_resume") && !tools.includes("submit_edits"), "only the stage's own tools are offered");

  const finished = await finishStage(f, token);
  assert.equal(finished.isError, false, finished.content[0]?.text);
  assert.equal(f.stage(assembleId).state, "done", "the submitting call completed the stage itself");
  assert.equal((await f.mcp(token, "tools/call", { name: "get_task", arguments: {} })).status, 410, "a finished stage's token stops working");

  const [, edit] = f.stagesOf();
  assert.equal(edit!.stage, "edit");
  assert.equal(edit!.state, "pending");
  assert.equal(edit!.parent_stage_run_id, assembleId);
  const editToken = (await f.api(`/api/stages/${String(edit!.id)}/handoff`, {})).body.mcp.headers.Authorization.replace("Bearer ", "");
  assert.equal((await finishStage(f, editToken)).isError, false);

  // The résumé review defaults to auto: approved by policy and put to use, all on record.
  // Unattended, a rewrite is never used: the assembled résumé (approved prose) is.
  const application = f.services.db.prepare("SELECT selected_resume_id FROM applications WHERE id=?").get(f.applications[0]!.applicationId)!;
  assert.equal(application.selected_resume_id, f.stage(assembleId).resume_version_id);
  assert.notEqual(f.stage(String(edit!.id)).resume_version_id, f.stage(assembleId).resume_version_id, "the rewritten version is kept in the history");
  assert.equal(f.services.db.prepare("SELECT reason FROM review_decisions WHERE subject_type='resume'").get()!.reason, AUTO_REASON);
  assert.equal(f.services.db.prepare("SELECT count(*) AS n FROM attention_items WHERE state='open'").get()!.n, 0, "nothing waits for you");

  // The stage history: one row per stage entered, each with what produced it.
  const item = (await f.api(`/api/work/${f.applications[0]!.applicationId}`)).body;
  type Row = { stage: string; enteredBy: string; producedBy: string | null; outcome: string | null; result: string | null; artifacts: { kind: string; path: string }[]; finishedAt: string | null };
  const history = item.history as Row[];
  assert.deepEqual(history.map(row => row.stage), ["new", "captured", "assemble", "edit", "resume_review", "ready_to_prepare"]);
  const byStage = Object.fromEntries(history.map(row => [row.stage, row]));
  assert.match(String(byStage["assemble"]!.producedBy), /^agent pi\/.+\(session 1, pasted\)$/);
  assert.match(String(byStage["assemble"]!.result), /assembled from 1 bullet/);
  assert.equal(byStage["assemble"]!.artifacts[0]!.kind, "resume");
  assert.match(byStage["assemble"]!.artifacts[0]!.path, /^resume_texts\/[0-9a-f]{64}$/);
  assert.equal(byStage["edit"]!.enteredBy, "previous stage");
  assert.equal(byStage["resume_review"]!.producedBy, "auto");
  assert.equal(byStage["resume_review"]!.outcome, "approved");
  assert.match(String(byStage["resume_review"]!.result), /1 rewrite\(s\) set aside, approved wording used/);
  assert.equal(byStage["ready_to_prepare"]!.finishedAt, null, "the open row is where the application is now");
  assert.equal(item.stage.stage, "ready_to_prepare");
  assert.equal(item.needsYou, false);
  assert.ok(item.events.some((entry: { kind: string }) => entry.kind === "review.auto_approved"), "the raw event log is there too");
  assert.throws(() => f.services.db.exec("UPDATE stage_history SET result='changed' WHERE stage='assemble'"), /stage already finished/, "a finished row never changes");
  const stats = (await f.api("/api/stats")).body;
  assert.deepEqual(stats.stages.map((row: { stage: string }) => row.stage), ["new", "captured", "assemble", "edit", "resume_review", "ready_to_prepare"]);
  assert.equal(stats.stages.find((row: { stage: string }) => row.stage === "ready_to_prepare").current, 1);
});

test("stages for different applications run in parallel up to the limit, and finishing one frees its slot", async t => {
  const f = fixture(t, { applications: 3, spawner: { maxConcurrent: 2 } });
  const ids = [await f.tailor(0), await f.tailor(1), await f.tailor(2)];
  const first = await f.engine.dispatch();
  assert.deepEqual(first.started.sort(), [ids[0], ids[1]].sort(), "two start at once; nothing waits on either");
  assert.equal(f.stage(ids[2]!).state, "pending");
  assert.equal((await f.engine.dispatch()).started.length, 0, "no capacity is left");

  const request = f.spawner.created[0]!;
  assert.deepEqual(Object.keys(request).sort(), ["harness", "idempotencyKey", "label", "mcpServers", "model", "prompt", "tools"]);
  assert.equal(request.mcpServers![0]!.url, "http://127.0.0.1:7796/mcp");
  assert.ok(request.prompt!.includes("Call get_task first"));
  assert.deepEqual(request.tools!.sort(), ["finalize_resume", "find_bullets", "find_skills", "get_task", "list_templates", "order_sections", "render_preview", "select_bullet", "select_skills"].sort());

  // One agent finishes: its stage completes, its session is closed, and its edit stage is next in line.
  assert.equal((await finishStage(f, tokenOf(request))).isError, false);
  assert.deepEqual(f.spawner.stopped, ["ext-1"], "the finished session is closed at the spawner");
  const second = await f.engine.dispatch();
  assert.equal(second.started.length, 1, "the freed slot is used");
  assert.equal(f.services.db.prepare("SELECT count(*) AS n FROM stage_runs WHERE state='dispatched'").get()!.n, 2);
});

test("a crashed session is replaced, and the new one continues from the recorded progress", async t => {
  const f = fixture(t);
  const id = await f.tailor();
  await f.engine.dispatch();
  const first = tokenOf(f.spawner.created[0]!);
  assert.equal((await f.call(first, "select_bullet", { sectionId: "experience", bulletId: "b-db" })).isError, false);
  // The PTY dies here. A day later the stage is resumed in a new session.
  f.advance(24 * 3600_000);
  const resumed = (await f.api(`/api/stages/${id}/resume`, {})).body;
  assert.equal(resumed.externalId, "ext-2");
  assert.deepEqual(f.spawner.stopped, ["ext-1"], "the old session is asked to close");
  const request = f.spawner.created[1]!;
  assert.match(request.prompt!, /earlier session started this stage/);
  const second = tokenOf(request);
  assert.notEqual(second, first);

  const old = await f.mcp(first, "tools/call", { name: "get_task", arguments: {} });
  assert.equal(old.status, 410, "the replaced session's token no longer works");
  assert.match(JSON.stringify(old.body), /replaced by a newer one/);

  const task = (await f.call(second, "get_task")).structuredContent as { progress: { session: number; earlierToolCalls: number; draft: { text: string } } };
  assert.equal(task.progress.session, 2);
  assert.equal(task.progress.earlierToolCalls, 1);
  assert.match(task.progress.draft.text, /Tuned PostgreSQL/, "the draft already holds what the first session selected");
  const finished = await f.call(second, "finalize_resume");
  assert.equal(finished.isError, false, finished.content[0]?.text);
  assert.equal(f.stage(id).state, "done");
  const sessions = f.services.db.prepare("SELECT sequence,state,reason FROM agent_sessions WHERE stage_run_id=? ORDER BY sequence").all(id);
  assert.deepEqual(sessions.map(row => `${row.sequence}:${row.state}:${row.reason}`), ["1:replaced:dispatch", "2:closed:resume"]);
  const calls = f.services.db.prepare("SELECT tool_id,session_id FROM tool_events WHERE stage_run_id=? ORDER BY sequence").all(id);
  assert.equal(new Set(calls.map(row => row.session_id)).size, 2, "every call is recorded against the session that made it");
});

test("an idle session stops counting against the limit and, when enabled, is resumed automatically a bounded number of times", async t => {
  const f = fixture(t, { applications: 2, spawner: { maxConcurrent: 1, idleMinutes: 30, autoResume: true } });
  const a = await f.tailor(0), b = await f.tailor(1);
  assert.deepEqual((await f.engine.dispatch()).started, [a]);
  assert.equal((await f.engine.dispatch()).started.length, 0);
  // A tool call keeps it alive...
  f.advance(20 * 60_000);
  await f.call(tokenOf(f.spawner.created[0]!), "get_task");
  f.advance(20 * 60_000);
  assert.equal((await f.engine.dispatch()).started.length, 0, "active within the idle window");
  // ...and silence makes it idle: b starts, then a is resumed with the next free slot.
  f.advance(31 * 60_000);
  const next = await f.engine.dispatch();
  assert.deepEqual(next.started, [b]);
  assert.deepEqual(next.resumed, [], "no slot was left for a resume");
  const item = (await f.api(`/api/work/${f.applications[0]!.applicationId}`)).body;
  assert.equal(item.agent.idle, true);
  assert.equal(item.waiting[0].kind, "agent-idle");
  assert.equal(item.needsYou, true);
  // What needs you is counted over the whole active list, not only the page fetched.
  const whole = (await f.api("/api/work")).body;
  assert.ok(whole.needsYou >= 1);
  for (const limit of [1, 2]) assert.equal((await f.api(`/api/work?limit=${limit}`)).body.needsYou, whole.needsYou, `a page of ${limit}`);

  f.advance(31 * 60_000);
  for (let i = 0; i < 5; i++) { await f.engine.dispatch(); f.advance(31 * 60_000); }
  assert.equal(f.stage(a).auto_resumes, 3, "automatic resumes stop after three");
  assert.equal(f.services.db.prepare("SELECT count(*) AS n FROM agent_sessions WHERE stage_run_id=?").get(a)!.n, 4);
});

test("a refused create puts the stage back in line with a growing delay, and retry starts it now", async t => {
  const f = fixture(t);
  const id = await f.tailor();
  f.spawner.onCreate = () => { throw new Error("Spawner rejected the request (503)"); };
  assert.deepEqual((await f.engine.dispatch()).failed, [id]);
  const after = f.stage(id);
  assert.equal(after.state, "pending");
  assert.equal(after.dispatch_failures, 1);
  assert.ok(Number(after.available_at) > f.engine.now(), "it waits before trying again");
  assert.equal(f.services.db.prepare("SELECT state FROM agent_sessions WHERE stage_run_id=?").get(id)!.state, "failed");
  const item = (await f.api(`/api/work/${f.applications[0]!.applicationId}`)).body;
  assert.equal(item.waiting[0].kind, "agent-failed");
  assert.match(item.waiting[0].detail, /503/);
  assert.equal((await f.engine.dispatch()).failed.length, 0, "not retried before its time");
  f.spawner.onCreate = undefined;
  assert.equal((await f.api(`/api/stages/${id}/retry`, {})).status, 200);
  assert.deepEqual((await f.engine.dispatch()).started, [id]);
  assert.equal(f.stage(id).dispatch_failures, 0);
});

test("an agent that finishes before the create response arrives leaves no session running", async t => {
  const f = fixture(t);
  const id = await f.tailor();
  f.spawner.onCreate = async request => { await finishStage(f, tokenOf(request)); };
  await f.engine.dispatch();
  assert.equal(f.stage(id).state, "done");
  assert.deepEqual(f.spawner.stopped, ["ext-1"], "the session that turned out to be finished is closed");
});

test("a per-application required review opens an item, and approving it puts the résumé to use", async t => {
  const f = fixture(t, { applications: 2 });
  const applicationId = f.applications[0]!.applicationId;
  assert.equal((await f.api(`/api/work/${applicationId}/policy`, { resume: "required" })).status, 200);
  for (const index of [0, 1]) {
    await f.tailor(index);
    await f.engine.dispatch();
  }
  for (const request of [...f.spawner.created]) await finishStage(f, tokenOf(request));
  await f.engine.dispatch();
  for (const request of f.spawner.created.slice(2)) await finishStage(f, tokenOf(request));

  const other = f.services.db.prepare("SELECT selected_resume_id FROM applications WHERE id=?").get(f.applications[1]!.applicationId)!;
  assert.ok(other.selected_resume_id, "the application without an override follows the global auto setting");
  assert.equal(f.services.db.prepare("SELECT selected_resume_id FROM applications WHERE id=?").get(applicationId)!.selected_resume_id, null);
  const item = (await f.api(`/api/work/${applicationId}`)).body;
  assert.deepEqual(item.policies.overrides, { resume: "required" });
  assert.equal(item.stage.stage, "resume_review");
  const review = item.waiting.find((entry: { kind: string }) => entry.kind === "resume");
  const open = item.reviews.find((row: { id: string }) => row.id === review.reviewId);
  const settings = f.store.current().revision;
  const decided = await f.api(`/api/reviews/${review.reviewId}/decision`, { expectedVersion: open.version, expectedSettingsRevision: settings, decision: "approve", reason: "Looks right" });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  assert.equal(decided.body.resumeSelected, true);
  const again = (await f.api(`/api/work/${applicationId}`)).body;
  const reviewed = again.history.find((row: { stage: string }) => row.stage === "resume_review");
  assert.equal(reviewed.producedBy, "you");
  assert.equal(reviewed.outcome, "approved");
  assert.equal(again.stage.stage, "ready_to_prepare");
  assert.equal((await f.api(`/api/work/${applicationId}/policy`, { resume: null })).body.overrides.resume, undefined, "null returns it to the global setting");
});

test("cancelling an application cancels its stage and closes its session; the list is sorted by last update", async t => {
  const f = fixture(t, { applications: 3 });
  const id = await f.tailor(1);
  await f.engine.dispatch();
  const token = tokenOf(f.spawner.created[0]!);
  f.advance(1000);
  const skipped = await f.api(`/api/work/${f.applications[1]!.applicationId}/cancel`, { reason: "Not a fit" });
  assert.equal(skipped.body.cancelledStages, 1);
  assert.equal(f.stage(id).state, "cancelled");
  assert.deepEqual(f.spawner.stopped, ["ext-1"]);
  assert.equal((await f.mcp(token, "tools/call", { name: "get_task", arguments: {} })).status, 410);

  f.advance(1000);
  await f.tailor(2);
  const active = (await f.api("/api/work")).body;
  assert.deepEqual(active.items.map((item: { company: string }) => item.company), ["Acme 2", "Acme 0"], "most recently updated first; closed ones are history");
  assert.equal(active.counts.history, 1);
  // With excluded jobs shown, history's count is the list's own count.
  const was = String(f.store.db.prepare("SELECT state FROM applications WHERE id=?").get(f.applications[0]!.applicationId)!.state);
  f.store.db.prepare("UPDATE applications SET state='excluded' WHERE id=?").run(f.applications[0]!.applicationId);
  const withExcluded = (await f.api("/api/work?view=history&excluded=1")).body;
  assert.equal(withExcluded.total, 2);
  assert.equal(withExcluded.counts.history, 2);
  f.store.db.prepare("UPDATE applications SET state=? WHERE id=?").run(was, f.applications[0]!.applicationId);
  const history = (await f.api("/api/work?view=history")).body;
  assert.equal(history.items[0].company, "Acme 1");
  assert.equal(history.items[0].stage.stage, "cancelled");
  assert.equal(history.items[0].stateReason, "Cancelled by you: Not a fit");
  const rows = (await f.api(`/api/work/${f.applications[1]!.applicationId}`)).body.history;
  assert.deepEqual(rows.map((row: { stage: string; outcome: string }) => `${row.stage}:${row.outcome}`), ["new:done", "captured:left", "assemble:cancelled", "cancelled:null"]);
});

test("results are checked against the stage's stored inputs: invented content and undeclared edits are refused", async t => {
  const f = fixture(t);
  const { snapshotId } = f.applications[0]!;
  const input = { applicationId: f.applications[0]!.applicationId, jobSnapshotId: snapshotId, profileRevisionId: f.profile.id, templateRevisionId: f.template.id };
  const bullet = f.services.library.bullets(f.profile.id).find(entry => entry.bulletId === "b-go")!;
  const structured = (lines: string[], summary = ["Platform engineer."]): StructuredResume => ({ jobSnapshotId: snapshotId, profileRevisionId: f.profile.id, templateRevisionId: f.template.id,
    heading: { name: "Ada Lovelace", contact: ["ada@example.com"] }, sections: [{ id: "summary", title: "Summary", lines: summary }, { id: "experience", title: "Experience", lines }], missing: [] });
  const selected = [{ bulletId: bullet.bulletId, revisionId: bullet.id, prose: bullet.prose, tags: bullet.tags, matched: [], score: 0 }];
  const check = (result: unknown, extra: Record<string, unknown> = {}, stage: "assemble" | "edit" = "assemble") => checkResult(f.services, stage, { ...input, ...extra }, result);
  assert.throws(() => check({ structured: structured(["Led a team of 40 engineers at Google."]), selectedBullets: selected }), /not the stored prose of a selected bullet/);
  assert.throws(() => check({ structured: structured([bullet.prose], ["Staff engineer with 15 years at Google."]), selectedBullets: selected }), /only the profile's own facts/);
  assert.throws(() => check({ structured: { ...structured([bullet.prose]), heading: { name: "Ada Lovelace, PhD", contact: ["ada@example.com"] } }, selectedBullets: selected }), /heading must be the profile's own/);
  assert.throws(() => check({ structured: { ...structured([bullet.prose]), sections: [] }, selectedBullets: selected }), /every template section exactly once/);
  const valid = check({ structured: structured([bullet.prose]), selectedBullets: selected });
  const parent = f.services.renderer.persist({ jobSnapshotId: snapshotId, profileId: f.profile.id, templateId: f.template.id, structured: valid.structured, selectedBullets: valid.selectedBullets, text: "t", phase: "build" });
  const edited = "Built and operated Go services.";
  assert.throws(() => check({ structured: structured([edited]), selectedBullets: selected, edits: [] }, { parentResumeId: parent.resumeVersionId }, "edit"), /no declared edit/);
  assert.throws(() => check({ structured: structured([bullet.prose]), selectedBullets: selected, edits: [{ bulletId: bullet.bulletId, before: bullet.prose, after: edited }] }, { parentResumeId: parent.resumeVersionId }, "edit"), /were not applied/);
  assert.ok(check({ structured: structured([edited]), selectedBullets: selected, edits: [{ bulletId: bullet.bulletId, before: bullet.prose, after: edited }] }, { parentResumeId: parent.resumeVersionId }, "edit"));
});

test("the spawner gets one generic request per session, and every exchange is logged against its session with tokens redacted", async t => {
  const f = fixture(t);
  const id = await f.tailor();
  await f.engine.dispatch();
  const session = f.services.db.prepare("SELECT id FROM agent_sessions WHERE stage_run_id=?").get(id)!;
  const sent: { url: string; init: RequestInit }[] = [];
  const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push({ url: String(input), init: init ?? {} });
    return init?.method === "POST" ? new Response(JSON.stringify({ id: "s-1" }), { status: 202 }) : new Response(null, { status: 204 });
  }) as typeof fetch;
  const spawner = new SwitchboardSpawner({ baseUrl: "http://127.0.0.1:7777", token: "host-token-for-tests",
    onExchange: exchange => logExchange(f.store.db, "switchboard", "http://127.0.0.1:7777", exchange) }, fakeFetch);
  const request = { harness: "claude", model: "anthropic/claude-sonnet", label: `jobs:a:assemble:${String(session.id)}`, prompt: "Do the task.",
    mcpServers: [{ name: "job-finder", transport: "http" as const, url: "http://127.0.0.1:7796/mcp", headers: { Authorization: "Bearer jrt_secretvalue" } }],
    tools: ["get_task", "finalize_resume"], idempotencyKey: String(session.id) };
  assert.deepEqual(await spawner.create(request), { id: "s-1" });
  const { harness, label, model, prompt, mcpServers, tools, idempotencyKey } = request;
  assert.deepEqual(JSON.parse(String(sent[0]!.init.body)), { source: "job-finder", harness, label, model, prompt, mcpServers, tools, idempotencyKey }, "no command line: the spawner adapts it");
  assert.equal((sent[0]!.init.headers as Record<string, string>)["X-Switchboard-Source"], "job-finder");
  assert.equal(typeof (spawner as unknown as Record<string, unknown>)["inspect"], "undefined", "there is nothing to poll");

  const log = f.store.db.prepare("SELECT * FROM spawner_exchanges ORDER BY id").all();
  assert.equal(log.length, 1);
  assert.equal(log[0]!.session_id, session.id);
  assert.equal(log[0]!.stage_run_id, id);
  assert.match(String(log[0]!.request_json), /jrt_\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(log), /secretvalue|host-token-for-tests/);
  const down = new SwitchboardSpawner({ baseUrl: "http://127.0.0.1:7777", token: "host-token-for-tests",
    onExchange: exchange => logExchange(f.store.db, "switchboard", "http://127.0.0.1:7777", exchange) },
    (async () => { throw new Error("connect ECONNREFUSED"); }) as typeof fetch);
  await assert.rejects(() => down.stop("s-1"), /Spawner request failed/);
  assert.match(String(f.store.db.prepare("SELECT error FROM spawner_exchanges ORDER BY id DESC LIMIT 1").get()!.error), /ECONNREFUSED/);
  const stage = (await f.api(`/api/stages/${id}`)).body;
  assert.equal(stage.sessions.length, 1);
  assert.equal(stage.stage.state, "dispatched");
});

test("a refused create waits for Switchboard's retry delay and shows why on the application",async t=>{
  const f=fixture(t);
  const handle=f.engine.deps.spawner()!;
  let refuse=true;
  Object.assign(handle.spawner,{receipt:async()=>null});
  f.spawner.onCreate=()=>{if(refuse)throw new AppError("spawner_unavailable","Switchboard refused the request (429): Application concurrency limit reached",503,[],120000);};
  const id=await f.tailor();
  await f.engine.dispatch();
  const work=(await f.api(`/api/work/${f.stage(id).application_id}`)).body;
  assert.match(work.agent.notStarted.reason,/concurrency limit/);
  assert.equal(work.needsYou,false,"Switchboard's queue is not the operator's job");
  f.advance(61000);await f.engine.dispatch();
  assert.equal(f.spawner.created.length,1,"not before Switchboard's two minutes");
  refuse=false;f.advance(60000);await f.engine.dispatch();
  assert.equal(f.spawner.created.length,2);
  assert.deepEqual(f.spawner.created[1],f.spawner.created[0],"the identical request, same key");
  assert.equal((await f.api(`/api/work/${f.stage(id).application_id}`)).body.agent.notStarted,null);
});

test("a refusal Switchboard records as a failed task starts a new session, not a phantom open one",async t=>{
  const f=fixture(t);
  const handle=f.engine.deps.spawner()!;
  let refuse=true;
  // Switchboard keeps the refused task under its key, with status failed.
  const refused=new Set<string>();
  Object.assign(handle.spawner,{receipt:async(key:string)=>refused.has(key)?{id:"ext-refused-"+key,execution:execution("error",{error:{code:"not_launched",message:"Application cooldown is active"}})}:null});
  f.spawner.onCreate=request=>{const key=request.idempotencyKey!;
    if(refuse){refused.add(key);throw new AppError("spawner_unavailable","Switchboard refused the request (429): Application cooldown is active",503,[],5000);}};
  const id=await f.tailor();
  await f.engine.dispatch();
  assert.equal(f.spawner.created.length,1);
  refuse=false;f.advance(6000);await f.engine.dispatch();
  const sessions=f.store.db.prepare("SELECT state,external_id FROM agent_sessions WHERE stage_run_id=? ORDER BY sequence").all(id);
  assert.equal(sessions[0]!.state,"failed","the refused task is not taken as running");
  assert.equal(f.spawner.created.length,2,"a new session is sent once the refusal is known");
  assert.notEqual(f.spawner.created[1]!.idempotencyKey,f.spawner.created[0]!.idempotencyKey,"under a new key");
  assert.equal(sessions.length,2);assert.equal(sessions[1]!.state,"open");
  assert.equal(f.stage(id).state,"dispatched");
});

test("line diff marks added and removed prose", () => {
  assert.deepEqual(lineDiff("a\nb", "a\nc"), [{ type: "same", text: "a" }, { type: "remove", text: "b" }, { type: "add", text: "c" }]);
});

test("an uncertain task retries the identical envelope and a held task cannot auto-resume",async t=>{
  const f=fixture(t,{spawner:{autoResume:true,idleMinutes:1}});
  const handle=f.engine.deps.spawner()!;
  let accepted=false;
  Object.assign(handle.spawner,{receipt:async()=>accepted?{id:"ext-2",execution:execution("pending")}:null});
  f.spawner.onCreate=()=>{if(f.spawner.created.length===1)throw Error("lost connection");accepted=true;};
  const id=await f.tailor();
  await f.engine.dispatch();
  assert.equal(f.stage(id).state,"dispatched");
  const pending=f.store.db.prepare("SELECT * FROM stage_submissions").get()!;
  assert.ok(!String(pending.request_json).includes(tokenOf(f.spawner.created[0]!)));
  f.advance(61000);
  await f.engine.dispatch();
  assert.deepEqual(f.spawner.created[1],f.spawner.created[0]);
  f.advance(61000);await f.engine.dispatch();
  assert.equal(f.spawner.created.length,2);
  const sessions=f.store.db.prepare("SELECT external_id FROM agent_sessions WHERE stage_run_id=?").all(id);
  assert.equal(sessions.length,1);assert.equal(sessions[0]!.external_id,"ext-2");
});

test("skip works at any point short of a send, put back returns it to the queue, and an automatic pass never overrules either", async t => {
  const f = fixture(t, { applications: 2 });
  const { applicationId } = f.applications[0]!;
  const db = f.services.db;
  const jobId = String(db.prepare("SELECT job_id FROM applications WHERE id=?").get(applicationId)!["job_id"]);
  // Far along: a filled form waiting for approval, and a review open.
  db.prepare("UPDATE applications SET state='review_required' WHERE id=?").run(applicationId);
  // A stand-in filled form: only its state matters here, so its references are placeholders.
  db.exec("PRAGMA foreign_keys=OFF");
  db.prepare(`INSERT INTO application_attempts(id,application_id,idempotency_key,adapter_id,state,snapshot_id,resume_id,settings_revision,policy_id,manifest_json,preflight_at,created_at)
    VALUES('attempt-1',?,'key-1','fixture','draft',?,'resume-x',1,'policy-x','{}',?,?)`).run(applicationId, f.applications[0]!.snapshotId, new Date().toISOString(), new Date().toISOString());
  db.exec("PRAGMA foreign_keys=ON");
  f.services.reviews.open({ applicationId, subjectType: "resume", subjectId: "resume-x", subjectVersion: "v1", title: "Review résumé", detail: "", context: {}, settingsRevision: f.store.current().revision });

  const skipped = await f.api(`/api/work/${applicationId}/cancel`, { reason: "Not for me" });
  assert.equal(skipped.status, 200, JSON.stringify(skipped.body));
  assert.equal(skipped.body.cancelledAttempts, 1);
  assert.equal(db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!["state"], "cancelled");
  assert.equal(db.prepare("SELECT state FROM application_attempts WHERE id='attempt-1'").get()!["state"], "cancelled", "the unsent form cannot be sent any more");
  assert.equal(db.prepare("SELECT count(*) AS n FROM attention_items WHERE application_id=? AND state='open'").get(applicationId)!["n"], 0, "nothing waits on you for it");

  // An automatic pass that finds it eligible again does not bring it back.
  f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, family: null, reasons: [{ code: "country_matched", detail: "US" }] });
  assert.equal(db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!["state"], "cancelled");

  // Put back: in the queue again, saying so in its history; an automatic exclusion then changes nothing.
  const back = await f.api(`/api/work/${applicationId}/add-to-queue`, {});
  assert.equal(back.body.added, true);
  const row = db.prepare("SELECT state,current_stage FROM applications WHERE id=?").get(applicationId)!;
  assert.deepEqual([row["state"], row["current_stage"]], ["screened", "screened"]);
  const last = (await f.api(`/api/work/${applicationId}`)).body.history.at(-1);
  assert.equal(last.detail, "Added to the queue by you");
  f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "excluded", score: 0, family: null, reasons: [{ code: "location_mismatch", detail: "No" }] });
  assert.equal(db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!["state"], "screened");

  // A sent application can be neither skipped nor put back.
  db.prepare("UPDATE applications SET state='submitted' WHERE id=?").run(applicationId);
  assert.equal((await f.api(`/api/work/${applicationId}/cancel`, { reason: "late" })).status, 409);
  assert.equal((await f.api(`/api/work/${applicationId}/add-to-queue`, {})).status, 409);
});

test("tailoring again cancels a form filled or approved with the old résumé, so only the new résumé waits on you", async t => {
  const f = fixture(t, { applications: 1 });
  const { applicationId } = f.applications[0]!;
  const db = f.services.db;
  db.prepare("UPDATE applications SET state='approved' WHERE id=?").run(applicationId);
  db.exec("PRAGMA foreign_keys=OFF");
  db.prepare(`INSERT INTO application_attempts(id,application_id,idempotency_key,adapter_id,state,snapshot_id,resume_id,settings_revision,policy_id,manifest_json,preflight_at,created_at)
    VALUES('attempt-1',?,'key-1','fixture','approved',?,'resume-x',1,'policy-x','{}',?,?)`).run(applicationId, f.applications[0]!.snapshotId, new Date().toISOString(), new Date().toISOString());
  db.exec("PRAGMA foreign_keys=ON");
  await f.tailor();
  assert.equal(db.prepare("SELECT state FROM application_attempts WHERE id='attempt-1'").get()!["state"], "cancelled", "the old approval cannot be sent");
  assert.equal(db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!["state"], "review_required");
  const item = (await f.api(`/api/work/${applicationId}`)).body.item ?? (await f.api(`/api/work/${applicationId}`)).body;
  assert.ok(!JSON.stringify(item.waiting ?? []).includes("ready to send"));
});

test("a job excluded by mistake and then found eligible says it is back in the queue", async t => {
  const f = fixture(t, { applications: 1 });
  const { applicationId } = f.applications[0]!;
  const db = f.services.db;
  const jobId = String(db.prepare("SELECT job_id FROM applications WHERE id=?").get(applicationId)!["job_id"]);
  f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "excluded", score: 0, family: null, reasons: [{ code: "location_mismatch", detail: "Tampa, FL does not match United States" }] });
  f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, family: null, reasons: [{ code: "country_matched", detail: "Tampa, FL (US)" }] });
  const row = db.prepare("SELECT state,current_stage FROM applications WHERE id=?").get(applicationId)!;
  assert.deepEqual([row["state"], row["current_stage"]], ["screened", "screened"]);
  assert.match(String((await f.api(`/api/work/${applicationId}`)).body.history.at(-1).detail), /^Back in the queue: Tampa, FL \(US\)/);
});

test("a held job you put back stays in the queue past its company's limit", async t => {
  const f = fixture(t, { applications: 1 });
  const db = f.services.db;
  const { rebalance } = await import("../src/priority.js");
  const ids = [0, 1, 2].map(n => {
    const { jobId, applicationId } = f.services.postings.ingest({ adapterId: "fixture", company: "Same Co", title: `Engineer ${n}`, originalUrl: `https://same.example/${n}`, descriptionText: "Body", provenance: "browser" });
    f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, family: null, reasons: [] });
    return { jobId, applicationId };
  });
  rebalance(db, 1);
  const held = ids.filter(({ applicationId }) => db.prepare("SELECT state FROM applications WHERE id=?").get(applicationId)!["state"] === "held");
  assert.equal(held.length, 2);
  assert.equal((await f.api(`/api/work/${held[0]!.applicationId}/add-to-queue`, {})).body.added, true);
  rebalance(db, 1);
  assert.equal(db.prepare("SELECT state FROM applications WHERE id=?").get(held[0]!.applicationId)!["state"], "screened");
  assert.equal(db.prepare("SELECT state FROM applications WHERE id=?").get(held[1]!.applicationId)!["state"], "held");
});

test("Start tailors with the recommended kind; the background job starts the next jobs once per interval and records why one could not start", async t => {
  const f = fixture(t, { applications: 2 });
  const db = f.services.db;
  const { applicationId } = f.applications[0]!;
  const started = await f.api(`/api/work/${applicationId}/start`, {});
  assert.equal(started.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.state, "tailoring");
  assert.equal(started.body.target, "software");
  const input = JSON.parse(String(f.stage(started.body.stageRunId)["input_json"]));
  assert.match(input.targetReason, /^You started it with the recommended kind, software/);
  assert.equal((await f.api(`/api/work/${applicationId}/start`, {})).body.created, false, "starting again finds the same stage");

  // A job with no capture and no browser: the background job records why and moves on.
  const { applicationId: bare, jobId } = f.services.postings.ingest({ adapterId: "fixture", company: "Bare Co", title: "Engineer", originalUrl: "https://bare.example/1", descriptionText: "Body", provenance: "browser" });
  f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, family: null, reasons: [] });
  db.prepare("UPDATE applications SET priority=100 WHERE id=?").run(bare);
  db.prepare("UPDATE applications SET state='screened', priority=50 WHERE id=?").run(f.applications[1]!.applicationId);
  const { autoStart } = await import("../src/start.js");
  assert.deepEqual(await autoStart(f.services, () => 1_800_000_000_000), [], "off until switched on");
  const current = f.store.current();
  f.store.update(current.revision, { ...current.value, autoStart: { perRun: 2, everyMinutes: 30 } });
  const first = await autoStart(f.services, () => 1_800_000_000_000);
  assert.deepEqual(first, [f.applications[1]!.applicationId], "the captured job starts; the bare one cannot");
  assert.match(String(db.prepare("SELECT block_reason FROM applications WHERE id=?").get(bare)!["block_reason"]), /^start_failed: No browser is configured/);
  const work = (await f.api(`/api/work/${bare}`)).body;
  assert.equal(work.waiting[0].kind, "start-failed");
  assert.deepEqual(await autoStart(f.services, () => 1_800_000_000_000 + 10 * 60_000), [], "not again within the interval");
});

test("a close call goes to Jev: taken at 0.8 or more, else yours; every exchange is kept", async t => {
  const { decideKind } = await import("../src/jev.js");
  const f = fixture(t, { applications: 1 });
  const db = f.services.db;
  const { applicationId } = f.applications[0]!;
  const question = { model: "typesafe/jev-test", state: "<<TITLE>> at <<COMPANY>>: <<SCORES>>", instructions: "Which kind?",
    criteria: { pega: "Pega", ai: "AI", software: "Software", uncertain: "Unclear" } };
  const reply = (choice: string, p: number) => (async (_url: unknown, init?: RequestInit) => {
    const sent = JSON.parse(String(init!.body));
    assert.deepEqual(Object.keys(sent.questions.kind.criteria), ["pega", "software", "uncertain"], "only the library's kinds, and uncertain");
    assert.ok(!String(init!.body).includes("secret-key"), "the key is never in the stored body");
    return new Response(JSON.stringify({ model: "typesafe/jev-test", answers: { kind: { type: "choice", choice, probabilities: { [choice]: p }, confidence: p } } }), { status: 200 });
  }) as typeof fetch;
  const ask = (send: typeof fetch, key: string | undefined = "secret-key") => decideKind({ db, key, applicationId, kinds: ["pega", "software"], job: { title: "Engineer", company: "Initech", descriptionText: "Body" }, scores: "close", question, send });
  assert.equal((await ask(reply("software", 0.91))).outcome, "chosen");
  const hesitant = await ask(reply("pega", 0.62));
  assert.equal(hesitant.outcome, "unsure");
  assert.match(hesitant.detail, /leaned pega at 0\.62, below 0\.8/);
  assert.equal((await ask(reply("uncertain", 0.95))).outcome, "unsure");
  assert.equal((await ask(reply("ai", 0.95))).outcome, "unsure", "a kind the library lacks is not taken");
  assert.equal((await ask(reply("software", 0.99), "")).outcome, "unavailable", "no key, no request");
  const rows = db.prepare("SELECT outcome, choice, probability, response_json FROM model_decisions WHERE application_id=? ORDER BY created_at, rowid").all(applicationId);
  assert.equal(rows.length, 5);
  assert.equal(rows[4]!["response_json"], null);
  const record = (await f.api(`/api/applications/${applicationId}/record`)).body;
  assert.equal(record.modelDecisions?.length, 5);
});

test("a title that says Pega means a Pega résumé", async () => {
  const { adviseTarget } = await import("../src/targets.js");
  const library = { bullets: () => [], templates: () => [
    { id: "t1", templateId: "pega", data: { name: "Pega", target: "pega" } }, { id: "t2", templateId: "ai", data: { name: "AI", target: "ai" } }] } as never;
  const advice = adviseTarget(library, { id: "p", data: { facts: [] } } as never, { title: "Pega + LLM Engineer", descriptionText: "Build agents with LLMs" });
  assert.equal(advice.recommended, "pega");
  assert.equal(advice.ambiguous, false);
});

test("a session whose terminal Switchboard still reports open is replaced once it has been silent for the idle time, and the history says so", async t => {
  const f = fixture(t, { spawner: { idleMinutes: 30, autoResume: true } });
  const handle = f.engine.deps.spawner()!;
  // A harness stopped at an upstream model error still looks like a running task.
  const id = await f.tailor();
  await f.engine.dispatch();
  const first = f.services.db.prepare("SELECT external_id FROM agent_sessions WHERE stage_run_id=?").get(id)!;
  Object.assign(handle.spawner, { receipt: async () => ({ id: String(first.external_id), execution: execution("open") }) });
  f.advance(10 * 60_000);
  assert.deepEqual((await f.engine.dispatch()).resumed, [], "not yet silent for the idle time");
  f.advance(25 * 60_000);
  assert.deepEqual((await f.engine.dispatch()).resumed, [id]);
  const item = (await f.api(`/api/work/${f.applications[0]!.applicationId}`)).body;
  const row = item.history.find((entry: { stageRunId: string | null }) => entry.stageRunId === id);
  assert.equal(row.resends.length, 1);
  assert.equal(row.resends[0].by, "automatic");
  assert.ok(row.resends[0].previousLastActivity);
});

test("a task Switchboard reports as stalled is resent after a couple of quiet minutes, with its reason in the history", async t => {
  const f = fixture(t, { spawner: { idleMinutes: 30, autoResume: true } });
  const handle = f.engine.deps.spawner()!;
  const id = await f.tailor();
  await f.engine.dispatch();
  const first = f.services.db.prepare("SELECT external_id FROM agent_sessions WHERE stage_run_id=?").get(id)!;
  let status = "running";
  Object.assign(handle.spawner, { receipt: async () => ({ id: String(first.external_id), execution: execution("open"),
    ...(status === "stalled" ? { stall: { stopReason: "error", message: "Upstream error from InferenceNet: Inference request failed", at: 1 } } : {}) }) });
  f.advance(3 * 60_000);
  assert.deepEqual((await f.engine.dispatch()).resumed, [], "running and quiet for less than the idle time");
  status = "stalled";
  f.advance(30_000);
  assert.deepEqual((await f.engine.dispatch()).resumed, [], "asked at most once a minute");
  f.advance(31_000);
  assert.deepEqual((await f.engine.dispatch()).resumed, [id]);
  const row = (await f.api(`/api/work/${f.applications[0]!.applicationId}`)).body.history.find((entry: { stageRunId: string | null }) => entry.stageRunId === id);
  assert.equal(row.resends[0].by, "automatic");
  assert.equal(row.resends[0].why, "Stalled (error): Upstream error from InferenceNet: Inference request failed");
});

test("cancelling a case at its company's limit lets the best held job in; above the limit nothing moves", async t => {
  const f = fixture(t, { applications: 0 });
  const db = f.services.db;
  const { rebalance } = await import("../src/priority.js");
  const ids = [0, 1, 2, 3].map(n => {
    const { jobId, applicationId } = f.services.postings.ingest({ adapterId: "fixture", company: "Cap Co", title: `Engineer ${n}`, originalUrl: `https://cap.example/${n}`, descriptionText: "Body", provenance: "browser" });
    f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, family: null, reasons: [] });
    return applicationId;
  });
  rebalance(db, 2);
  const state = (id: string) => String(db.prepare("SELECT state FROM applications WHERE id=?").get(id)!["state"]);
  const queued = ids.filter(id => state(id) === "screened"), held = ids.filter(id => state(id) === "held");
  assert.deepEqual([queued.length, held.length], [2, 2]);
  // Added by hand past the limit: three in the queue, one held.
  assert.equal((await f.api(`/api/work/${held[0]}/add-to-queue`, {})).body.added, true);
  assert.equal(state(held[0]!), "screened");
  // Cancelling one of three leaves two: at the limit, so the last held job stays held.
  // (Settings say 3 by default; this test ranks with 2 by asking rebalance directly.)
  const store = f.store, current = store.current();
  store.update(current.revision, { ...current.value, perCompany: 2 });
  const cancelled = await f.api(`/api/work/${queued[0]}/cancel`, { reason: "Not this one" });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(state(held[1]!), "held", "above the limit, a cancel moves nothing up");
  // Cancelling another brings it below the limit: the held job moves into the queue.
  await f.api(`/api/work/${queued[1]}/cancel`, { reason: "Nor this one" });
  assert.equal(state(held[1]!), "screened");
  const row = db.prepare("SELECT state,state_code,state_reason FROM applications WHERE id=?").get(queued[1]!)!;
  assert.deepEqual([row["state"], row["state_code"], row["state_reason"]], ["cancelled", "by_you", "Cancelled by you: Nor this one"]);
});

test("a posting missing from the last two complete scans of its board is closed, held ones too; a closed posting cannot be added back", async t => {
  const f = fixture(t, { applications: 2 });
  const db = f.services.db;
  f.services.sources.upsert({ id: "board", adapterId: "fixture", sourceKey: "board", config: { companyName: "Acme", boardId: "board" } });
  const jobOf = (id: string) => String(db.prepare("SELECT job_id FROM applications WHERE id=?").get(id)!["job_id"]);
  const [gone, live] = f.applications.map(a => a.applicationId) as [string, string];
  for (const id of [gone, live]) db.prepare("INSERT INTO job_aliases(id,job_id,source_id,external_id,original_url,discovered_at) VALUES(?,?,?,?,?,?)").run(`alias-${id}`, jobOf(id), "board", id.slice(0, 6), "u", "2026-01-01T00:00:00Z");
  db.prepare("UPDATE jobs SET discovered_at='2026-01-01T00:00:00Z', last_seen_at='2026-01-01T00:00:00Z'").run();
  db.prepare("UPDATE jobs SET last_seen_at='2026-01-03T00:00:00Z' WHERE id=?").run(jobOf(live));
  db.prepare("UPDATE applications SET state='held' WHERE id=?").run(gone);
  const { closedPostingCases } = await import("../src/closed-postings.js");
  const run = (at: string, state = "completed") => db.prepare("INSERT INTO search_runs(id,source_id,settings_revision,state,created_at,finished_at) VALUES(?,?,1,?,?,?)").run(`run-${at}`, "board", state, at, at);
  run("2026-01-02T00:00:00Z");
  assert.equal(closedPostingCases(db).length, 0, "one scan is not enough");
  run("2026-01-02T06:00:00Z", "blocked");
  assert.equal(closedPostingCases(db).length, 0, "a scan that stopped early closes nothing");
  run("2026-01-02T12:00:00Z");
  assert.deepEqual(closedPostingCases(db).map(row => row.applicationId), [gone]);
  const checked = await f.api("/api/postings/check-closed", {});
  assert.equal(checked.body.cancelled, 1);
  const row = db.prepare("SELECT state,state_code,state_reason FROM applications WHERE id=?").get(gone)!;
  assert.deepEqual([row["state"], row["state_code"], row["state_reason"]], ["cancelled", "posting_closed", "Job posting no longer available"]);
  assert.equal(String(db.prepare("SELECT state FROM applications WHERE id=?").get(live)!["state"]) === "cancelled", false);
  assert.equal((await f.api(`/api/work/${gone}/add-to-queue`, {})).status, 409);
  // Automatic screening never brings it back.
  f.services.screening.record({ jobId: jobOf(gone), settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, family: null, reasons: [] });
  assert.equal(String(db.prepare("SELECT state FROM applications WHERE id=?").get(gone)!["state"]), "cancelled");
  const { closedCheckDue } = await import("../src/closed-postings.js");
  const at = (hour: number) => new Date(2030, 0, 5, hour).getTime();
  db.prepare("INSERT INTO events(occurred_at,kind,subject_type,subject_id,payload_json) VALUES(?,?,?,?,?)").run(new Date(at(5) - 86400000).toISOString(), "postings.closed_checked", "system", "x", "{}");
  assert.equal(closedCheckDue(db, at(3)), false, "not before 4am");
  assert.equal(closedCheckDue(db, at(4)), true, "once a day from 4am");
});

test("interviews on a submitted case need a time and a type; an empty round is refused and never counts", async t => {
  const f = fixture(t, { applications: 1 });
  const db = f.services.db;
  const { applicationId } = f.applications[0]!;
  const send = (method: "PUT" | "DELETE", url: string, payload?: unknown) => f.app.inject({ url, method, headers: { authorization: `Bearer ${TOKEN}` }, ...(payload ? { payload } : {}) });
  assert.equal((await f.api(`/api/work/${applicationId}/interviews`, { scheduledAt: "2030-01-02T10:00", type: "HR Screening" })).status, 409, "only on a submitted case");
  db.prepare("UPDATE applications SET state='submitted' WHERE id=?").run(applicationId);
  const empty = await f.api(`/api/work/${applicationId}/interviews`, { scheduledAt: "", type: "", notes: "" });
  assert.equal(empty.status, 400);
  assert.match(empty.body.error.message, /date and time.*interview type/);
  const submitted = async () => (await f.api("/api/work?view=submitted")).body.items[0];
  assert.equal((await submitted()).interviewScheduled, false);
  const added = await f.api(`/api/work/${applicationId}/interviews`, { scheduledAt: "2030-01-02T10:00", type: "Technical Interview" });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.equal((await submitted()).interviewScheduled, true);
  assert.equal((await send("PUT", `/api/interviews/${added.body.id}`, { scheduledAt: "2030-01-03T10:00", type: "Team Interview", notes: "Panel of four" })).statusCode, 200);
  assert.equal((await f.api(`/api/work/${applicationId}`)).body.interviews[0].notes, "Panel of four");
  assert.equal((await send("DELETE", `/api/interviews/${added.body.id}`)).statusCode, 200);
  assert.equal((await submitted()).interviewScheduled, false);
});

test("a case in error waits on you; trying again fills the form again", async t => {
  const f = fixture(t, { applications: 1 });
  const db = f.services.db;
  const { applicationId } = f.applications[0]!;
  const { enterError } = await import("../src/cases.js");
  const logged: string[] = [];
  t.mock.method(console, "error", (line: string) => { logged.push(String(line)); });
  enterError(db, applicationId, "send_refused", "The site refused the send: already applied", Date.now());
  assert.match(logged[0]!, /^<3>ERROR job-finder case error \[send_refused\]/, "logged plainly as an error");
  const item = (await f.api(`/api/work/${applicationId}`)).body;
  assert.equal(item.needsYou, true);
  assert.deepEqual(item.waiting.map((entry: { kind: string }) => entry.kind), ["error"]);
  assert.ok((await f.api("/api/work")).body.items.some((one: { id: string }) => one.id === applicationId), "an error is on the main list");
  assert.equal((await f.api(`/api/work/${applicationId}/retry`, {})).body.retried, true);
  const row = db.prepare("SELECT state,current_stage,state_code FROM applications WHERE id=?").get(applicationId)!;
  assert.deepEqual([row["state"], row["current_stage"], row["state_code"]], ["review_required", "ready_to_prepare", null]);
});

test("a job whose boards are all switched off is parked, and screened again when one is switched back on", async t => {
  const f = fixture(t, { applications: 2 });
  const db = f.services.db;
  f.services.sources.upsert({ id: "off-board", adapterId: "fixture", sourceKey: "off-board", config: { companyName: "Acme", boardId: "off" }, enabled: false });
  const [parked, started] = f.applications.map(a => a.applicationId) as [string, string];
  for (const id of [parked, started]) db.prepare("INSERT INTO job_aliases(id,job_id,source_id,external_id,original_url,discovered_at) VALUES(?,(SELECT job_id FROM applications WHERE id=?),?,?,?,?)").run(`alias-${id}`, id, "off-board", id.slice(0, 6), "u", "2026-01-01T00:00:00Z");
  db.prepare("UPDATE applications SET state='screened'").run();
  await f.tailor(1);
  const { syncSwitchedOffBoards } = await import("../src/closed-postings.js");
  assert.deepEqual(syncSwitchedOffBoards(f.services), { parked: 1, unparked: 0 }, "only a case not yet started is parked");
  const state = (id: string) => String(db.prepare("SELECT state FROM applications WHERE id=?").get(id)!["state"]);
  assert.equal(state(parked), "board_off");
  assert.equal((await f.api("/api/work?view=history")).body.items[0].state, "board_off");
  assert.ok(!(await f.api("/api/work")).body.items.some((item: { id: string }) => item.id === parked));
  f.services.sources.upsert({ id: "off-board", adapterId: "fixture", sourceKey: "off-board", config: { companyName: "Acme", boardId: "off" }, enabled: true });
  assert.deepEqual(syncSwitchedOffBoards(f.services), { parked: 0, unparked: 1 });
  assert.equal(state(parked), "screened", "screened again: eligible, so back in the queue");
});

test("after the pay reader changes, screening reasons are read again without moving any case", async t => {
  const f = fixture(t, { applications: 2 });
  const db = f.services.db;
  const [first, second] = f.applications.map(a => String(db.prepare("SELECT job_id FROM applications WHERE id=?").get(a.applicationId)!["job_id"]));
  f.advance(1000);
  f.services.postings.recordSnapshot({ jobId: first!, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Platform Engineer\nGo\nUS Salary Range\n$132,000 — $198,000 USD",
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" });
  const old = [{ code: "family", detail: "software" }, { code: "salary", detail: "USD 132000–132000 (period unstated)" }];
  for (const jobId of [first!, second!]) f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, family: "software", reasons: jobId === first ? old : [{ code: "family", detail: "software" }] });
  db.prepare("UPDATE applications SET state='held'").run();
  const rows = () => Number(db.prepare("SELECT count(*) AS n FROM screening_decisions").get()!["n"]);
  const before = rows();
  f.advance(1000);
  const counts = f.services.screening.refreshPayReasons(1);
  assert.equal(counts?.updated, 1, "only the job whose pay reading changed gets a new row");
  assert.equal(rows(), before + 1);
  assert.deepEqual(f.services.screening.latest(first!)!.reasons.find(reason => reason.code === "salary"),
    { code: "salary", detail: 'USD 132,000–198,000 (period unstated); posted as "$132,000 — $198,000 USD"' });
  assert.equal(db.prepare("SELECT count(*) AS n FROM screening_decisions WHERE job_id=? AND reasons_json LIKE '%132000–132000%'").get(first!)!["n"], 1, "the old reading stays in the history");
  assert.deepEqual(db.prepare("SELECT DISTINCT state FROM applications").all().map(row => row["state"]), ["held"], "no case moved");
  assert.equal(f.services.screening.refreshPayReasons(1), null, "once per reader version");
});

test("a terminal that closed before the stage finished is resent after a couple of quiet minutes, not the idle time", async t => {
  const f = fixture(t, { spawner: { idleMinutes: 30, autoResume: true } });
  const handle = f.engine.deps.spawner()!;
  const id = await f.tailor();
  await f.engine.dispatch();
  const first = f.services.db.prepare("SELECT external_id FROM agent_sessions WHERE stage_run_id=?").get(id)!;
  let state = "open";
  Object.assign(handle.spawner, { receipt: async () => ({ id: String(first.external_id),
    execution: execution(state, state === "complete" ? { reason: "exited", exitCode: 1 } : {}) }) });
  f.advance(3 * 60_000);
  assert.deepEqual((await f.engine.dispatch()).resumed, [], "open and quiet for less than the idle time");
  state = "unknown";
  f.advance(61_000);
  assert.deepEqual((await f.engine.dispatch()).resumed, [], "unknown waits for Switchboard to reconcile");
  state = "complete";
  f.advance(61_000);
  assert.deepEqual((await f.engine.dispatch()).resumed, [id]);
  const row = (await f.api(`/api/work/${f.applications[0]!.applicationId}`)).body.history.find((entry: { stageRunId: string | null }) => entry.stageRunId === id);
  assert.equal(row.resends[0].why, "The agent's terminal closed before the stage finished (exited, exit code 1)");
});

test("the tool server serves only the stage's own tools and refuses, and records, a call to any other", async t => {
  const f = fixture(t);
  const id = await f.tailor();
  await f.engine.dispatch();
  const token = tokenOf(f.spawner.created[0]!);
  const rpc = async (method: string, params: unknown = {}) => (await f.mcp(token, method, params)).body;
  const listed = (await rpc("tools/list")).result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(listed.includes("finalize_resume"));
  assert.ok(!listed.includes("submit_edits") && !listed.includes("submit_answers"), "the edit and answer stages' tools are not offered");
  const refused = await rpc("tools/call", { name: "submit_edits", arguments: {} });
  assert.match(JSON.stringify(refused), /not available in this stage/);
  const recorded = f.services.db.prepare("SELECT state FROM tool_events WHERE stage_run_id=? AND tool_id='submit_edits'").get(id);
  assert.equal(recorded?.state, "rejected");
});

test("two Starts of one application at once capture the posting and start tailoring once", async t => {
  const f = fixture(t, { applications: 1 });
  const db = f.services.db;
  const { applicationId, jobId } = f.services.postings.ingest({ adapterId: "fixture", company: "Twice Co", title: "Software Engineer", originalUrl: "https://twice.example/1", descriptionText: "Build software in TypeScript", provenance: "browser" });
  f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, family: null, reasons: [] });
  db.prepare("UPDATE applications SET state='screened' WHERE id=?").run(applicationId);
  let captures = 0;
  const capture = { capture: async (url: string) => {
    captures++;
    await new Promise(resolve => setTimeout(resolve, 50));
    return { fetchedUrl: url, finalUrl: url, descriptionText: "Twice Co\nSoftware Engineer\nBuild software in TypeScript and Node.", screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"),
      captureJson: { captureVersion: 1 }, completeness: "complete" as const };
  } };
  const { startApplication } = await import("../src/start.js");
  const deps = { ...f.services, capture } as unknown as Parameters<typeof startApplication>[0];
  const [first, second] = await Promise.all([
    startApplication(deps, applicationId, { by: "automatic", target: "software" }),
    startApplication(deps, applicationId, { by: "you", target: "software" }),
  ]);
  assert.equal(captures, 1, "one capture");
  assert.equal(db.prepare("SELECT count(*) AS n FROM job_snapshots WHERE job_id=?").get(jobId)!["n"], 1);
  assert.equal(first.state, "tailoring"); assert.equal(second.state, "tailoring");
  assert.equal((first as { created: boolean }).created, true);
  assert.equal((second as { created: boolean }).created, false, "the second gets the first one's start");
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE kind='application.started' AND subject_id=?").get(applicationId)!["n"], 1);
});

test("a Start with a chosen kind that waits on an automatic start left waiting for a kind starts with the chosen kind", async t => {
  const f = fixture(t, { applications: 1 });
  const db = f.services.db;
  const { applicationId, jobId } = f.services.postings.ingest({ adapterId: "fixture", company: "Vague Co", title: "Chef", originalUrl: "https://vague.example/1", descriptionText: "Cooking and gardening", provenance: "browser" });
  f.services.screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, family: null, reasons: [] });
  db.prepare("UPDATE applications SET state='screened' WHERE id=?").run(applicationId);
  let captures = 0;
  const capture = { capture: async (url: string) => {
    captures++;
    await new Promise(resolve => setTimeout(resolve, 50));
    return { fetchedUrl: url, finalUrl: url, descriptionText: "Vague Co\nChef\nCooking and gardening, nothing else.", screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"),
      captureJson: { captureVersion: 1 }, completeness: "complete" as const };
  } };
  const { startApplication } = await import("../src/start.js");
  const deps = { ...f.services, capture, config: { ...f.services.config, openRouterKey: "" } } as unknown as Parameters<typeof startApplication>[0];
  const [automatic, yours] = await Promise.all([
    startApplication(deps, applicationId, { by: "automatic" }),
    startApplication(deps, applicationId, { by: "you", target: "software" }),
  ]);
  assert.equal(automatic.state, "needs_kind", "the automatic start has no kind to go on");
  assert.equal(yours.state, "tailoring", "yours starts with the kind you chose");
  assert.equal((yours as { target: string }).target, "software");
  assert.equal(captures, 1, "the posting is captured once");
});
