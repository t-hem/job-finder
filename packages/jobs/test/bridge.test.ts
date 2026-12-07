import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { buildServer } from "../src/server.js";
import { createServices, logExchange } from "../src/services.js";
import { enqueueTailoring } from "../src/runner.js";
import { RunBridge } from "../src/bridge.js";
import { SwitchboardSpawner } from "../src/adapters/spawner.js";

const personasDir = new URL("../personas/", import.meta.url).pathname;
const TOKEN = "bridge-fixture-token-0123456789";

/** A service using the manual provider, with one application ready to tailor. */
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-bridge-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  const config = { port: 7795, token: TOKEN, allowedOrigins: [] };
  const services = createServices(config, store, dir, { tailoring: { pollMs: 1, sleep: async () => { await new Promise(resolve => setTimeout(resolve, 1)); } } });
  const app = buildServer(config, store, dir, { services });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { library, postings, queue } = services;
  const { jobId, applicationId } = postings.ingest({ adapterId: "fixture", company: "Acme", title: "Platform Engineer", originalUrl: "https://acme.example/b", descriptionText: "Go and PostgreSQL", provenance: "browser" });
  const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "We need Go and PostgreSQL.",
    screenshot: Buffer.from("png"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Ada Lovelace", email: "ada@example.com" }, summary: "Platform engineer.", facts: [], suggestions: [] } });
  const bullets = library.addBullets({ profileRevisionId: profile.id, bullets: [
    { bulletId: "b-go", prose: "Built Go services.", tags: ["go"] }, { bulletId: "b-db", prose: "Tuned PostgreSQL.", tags: ["postgresql"] }] });
  const template = library.addTemplate({ templateId: "base", data: { name: "Base", sections: [
    { id: "summary", title: "Summary", type: "facts", factKeys: ["summary"] }, { id: "experience", title: "Experience", type: "bullets", limit: 2 }] } });
  const current = store.current();
  store.update(current.revision, { ...current.value, enabled: true, paused: false, personaDirectory: personasDir, spawner: { ...current.value.spawner, provider: "manual" } });
  const worker = queue.acquireScheduler("bridge-worker", 300_000)!;
  const tailoring = { applicationId, jobSnapshotId: snapshotId, profileRevisionId: profile.id, templateRevisionId: template.id };
  return { dir, store, services, app, queue, worker, tailoring, bullets, profile, template, snapshotId };
}
type Fixture = ReturnType<typeof fixture>;

/** One JSON-RPC request to the bridge, as any MCP client sends it. */
async function mcp(f: Fixture, token: string, method: string, params: unknown = {}) {
  const response = await f.app.inject({ url: "/mcp", method: "POST", headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
    payload: { jsonrpc: "2.0", id: 1, method, params } });
  return { status: response.statusCode, body: response.statusCode === 202 ? null : response.json() };
}
const call = async (f: Fixture, token: string, name: string, args: Record<string, unknown> = {}) => (await mcp(f, token, "tools/call", { name, arguments: args })).body.result;

/** Claims the next stage and starts it; with the manual provider it waits for a submission. */
async function startStage(f: Fixture) {
  const runner = f.services.tailoring()!;
  assert.ok(runner, "the manual provider needs no spawner token");
  const running = runner.runClaimed(f.queue.claim(f.worker, 300_000)!);
  let run: Record<string, unknown> | undefined;
  for (let i = 0; i < 200 && !run; i++) {
    await new Promise(resolve => setTimeout(resolve, 2));
    run = f.store.db.prepare("SELECT * FROM agent_runs WHERE state='running' ORDER BY created_at DESC LIMIT 1").get() as Record<string, unknown> | undefined;
  }
  assert.ok(run, "the run started");
  const handoff = await f.app.inject({ url: `/api/runs/${String(run["id"])}/handoff`, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(handoff.statusCode, 200, handoff.body);
  return { running, runId: String(run["id"]), handoff: handoff.json() };
}

test("a manual run is handed off, worked entirely over MCP, and accepted from what the bridge stored", async t => {
  const f = fixture(t);
  enqueueTailoring(f.queue, f.tailoring, f.store.current().revision);
  const { running, runId, handoff } = await startStage(f);
  assert.equal(handoff.mcp.url, "http://127.0.0.1:7795/mcp");
  assert.match(handoff.prompt, /Call get_task first/);
  assert.match(handoff.setup.claudeCode, /^claude mcp add --transport http job-finder-run http:\/\/127\.0\.0\.1:7795\/mcp --header "Authorization: Bearer jrt_/);
  const token = String(handoff.mcp.headers.Authorization).replace("Bearer ", "");

  // The operator's service token does not open the bridge, and the run token does not open the API.
  assert.equal((await mcp(f, TOKEN, "tools/list")).status, 401);
  assert.equal((await f.app.inject({ url: "/api/settings", headers: { authorization: `Bearer ${token}` } })).statusCode, 401);

  const init = await mcp(f, token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(init.body.result.protocolVersion, "2025-06-18");
  const note = await f.app.inject({ url: "/mcp", method: "POST", headers: { authorization: `Bearer ${token}` }, payload: { jsonrpc: "2.0", method: "notifications/initialized" } });
  assert.equal(note.statusCode, 202, "a notification is acknowledged without a body");
  const tools = (await mcp(f, token, "tools/list")).body.result.tools.map((tool: { name: string }) => tool.name);
  assert.deepEqual(tools, ["get_task", "list_templates", "find_bullets", "select_bullet", "order_sections", "render_preview", "finalize_resume"]);
  const task = JSON.parse((await call(f, token, "get_task")).content[0].text);
  assert.match(task.instructions, /We need Go and PostgreSQL/);

  // A bad call is a readable tool error, not a protocol failure, and is on record.
  const bad = await call(f, token, "select_bullet", { sectionId: "experience", bulletId: "b-invented" });
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /unknown_bullet/);
  assert.equal((await call(f, token, "submit_edits", { edits: [] })).isError, true, "an edit-stage tool is not offered to an assembly run");
  assert.equal((await call(f, token, "select_bullet", { sectionId: "experience", bulletId: "b-go" })).isError, false);

  // A restarted service rebuilds the draft from the recorded calls.
  const fresh = new RunBridge({ db: f.store.db, library: f.services.library, renderer: f.services.renderer });
  const preview = fresh.call(fresh.authenticate(token), "render_preview", {}) as { selections: { sectionId: string; bullets: string[] }[] };
  assert.deepEqual(preview.selections, [{ sectionId: "experience", bullets: ["b-go"] }]);

  const finished = await call(f, token, "finalize_resume");
  assert.equal(finished.isError, false, finished.content[0].text);
  const outcome = await running;
  assert.equal(outcome.state, "waiting_review", outcome.error);
  assert.match(outcome.text!, /Built Go services\./);
  assert.equal((await mcp(f, token, "tools/list")).status, 410, "a finished run's token no longer works");
  assert.equal((await f.app.inject({ url: `/api/runs/${runId}/handoff`, headers: { authorization: `Bearer ${TOKEN}` } })).statusCode, 409);

  const detail = (await f.app.inject({ url: `/api/runs/${runId}`, headers: { authorization: `Bearer ${TOKEN}` } })).json();
  assert.deepEqual(detail.tools.map((row: { tool_id: string; state: string }) => `${row.tool_id}:${row.state}`),
    ["get_task:succeeded", "select_bullet:rejected", "submit_edits:rejected", "select_bullet:succeeded", "render_preview:succeeded", "finalize_resume:succeeded"]);
  assert.equal(fs.readdirSync(path.join(f.dir, "runs", runId)).includes("result.json"), false);
});

test("the edit stage reads the assembled resume and submits declared edits over MCP", async t => {
  const f = fixture(t);
  enqueueTailoring(f.queue, f.tailoring, f.store.current().revision);
  const assembly = await startStage(f);
  const assemblyToken = String(assembly.handoff.mcp.headers.Authorization).replace("Bearer ", "");
  await call(f, assemblyToken, "select_bullet", { sectionId: "experience", bulletId: "b-db" });
  await call(f, assemblyToken, "finalize_resume");
  assert.equal((await assembly.running).state, "waiting_review");

  const edit = await startStage(f);
  const token = String(edit.handoff.mcp.headers.Authorization).replace("Bearer ", "");
  const resume = JSON.parse((await call(f, token, "get_assembled_resume")).content[0].text);
  assert.deepEqual(resume.bullets, [{ sectionId: "experience", bulletId: "b-db", prose: "Tuned PostgreSQL." }]);
  const submitted = await call(f, token, "submit_edits", { edits: [{ bulletId: "b-db", after: "Tuned PostgreSQL for high-throughput workloads.", reason: "posting terms" }] });
  assert.equal(submitted.isError, false, submitted.content[0].text);
  const outcome = await edit.running;
  assert.equal(outcome.state, "waiting_review", outcome.error);
  assert.match(outcome.text!, /high-throughput/);
});

test("switchboard receives one generic request, and every exchange is logged with the run token redacted", async t => {
  const f = fixture(t);
  enqueueTailoring(f.queue, f.tailoring, f.store.current().revision);
  // A run row for the log to correlate with.
  const { running, runId } = await startStage(f);
  const sent: { url: string; init: RequestInit }[] = [];
  let polls = 0;
  const fakeFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push({ url: String(input), init: init ?? {} });
    if (init?.method === "POST") return new Response(JSON.stringify({ id: "s-1", label: "l", status: "running", exitCode: null }), { status: 201 });
    polls++;
    return new Response(JSON.stringify({ id: "s-1", label: "l", status: polls < 3 ? "running" : "exited", exitCode: polls < 3 ? null : 0 }), { status: 200 });
  }) as typeof fetch;
  const spawner = new SwitchboardSpawner({ baseUrl: "http://127.0.0.1:7777", token: "host-token-for-tests",
    onExchange: exchange => logExchange(f.store.db, "switchboard", "http://127.0.0.1:7777", exchange) }, fakeFetch);

  await spawner.create({ harness: "claude", model: "anthropic/claude-sonnet", cwd: "/tmp", label: `jobs:a:tailor:assemble:${runId}`, prompt: "Do the task.",
    mcpServers: [{ name: "job-finder", transport: "http", url: "http://127.0.0.1:7795/mcp", headers: { Authorization: "Bearer jrt_secretvalue" } }],
    tools: ["get_task", "finalize_resume"], idempotencyKey: "k-1" });
  const body = JSON.parse(String(sent[0]!.init.body));
  assert.deepEqual(body, { harness: "claude", cwd: "/tmp", label: `jobs:a:tailor:assemble:${runId}`, model: "anthropic/claude-sonnet", prompt: "Do the task.",
    mcpServers: [{ name: "job-finder", transport: "http", url: "http://127.0.0.1:7795/mcp", headers: { Authorization: "Bearer jrt_secretvalue" } }],
    tools: ["get_task", "finalize_resume"], idempotencyKey: "k-1" }, "no command line: the spawner adapts the request to its harness");

  const sessionId = String(f.store.db.prepare("SELECT spawner_session_id FROM agent_runs WHERE id=?").get(runId)!.spawner_session_id);
  for (let i = 0; i < 5; i++) await spawner.inspect(sessionId);
  const log = f.store.db.prepare("SELECT * FROM spawner_exchanges ORDER BY id").all();
  assert.deepEqual(log.map(row => `${row.method} ${row.status}`), ["POST 201", "GET 200", "GET 200"], "identical polls collapse; the change to exited is kept");
  assert.ok(log.every(row => row.run_id === runId), "each exchange is tied to its run");
  assert.match(String(log[0]!.request_json), /jrt_\[redacted\]/);
  assert.doesNotMatch(String(log[0]!.request_json), /secretvalue/);
  assert.match(String(log[2]!.response_text), /"exited"/);
  assert.doesNotMatch(JSON.stringify(log), /host-token-for-tests/, "the spawner's bearer is never logged");
  const api = (await f.app.inject({ url: `/api/spawner/exchanges?limit=2`, headers: { authorization: `Bearer ${TOKEN}` } })).json();
  assert.equal(api.exchanges.length, 2);

  // A failed request is logged too.
  const down = new SwitchboardSpawner({ baseUrl: "http://127.0.0.1:7777", token: "host-token-for-tests",
    onExchange: exchange => logExchange(f.store.db, "switchboard", "http://127.0.0.1:7777", exchange) },
    (async () => { throw new Error("connect ECONNREFUSED"); }) as typeof fetch);
  await assert.rejects(() => down.stop("s-1"), /Spawner request failed/);
  assert.match(String(f.store.db.prepare("SELECT error FROM spawner_exchanges ORDER BY id DESC LIMIT 1").get()!.error), /ECONNREFUSED/);

  // Let the manual run end.
  f.queue.cancel(String(f.store.db.prepare("SELECT task_id FROM agent_runs WHERE id=?").get(runId)!.task_id), "test");
  await running;
});

test("the pipeline derives each application's stage from what has happened to it", async t => {
  const f = fixture(t);
  const stage = async () => (await f.app.inject({ url: "/api/pipeline", headers: { authorization: `Bearer ${TOKEN}` } })).json();
  let view = await stage();
  assert.equal(view.items[0].stage, "ready_to_tailor", "a captured posting can be tailored");
  assert.deepEqual(view.defaults, { profile: f.profile.id, template: f.template.id });
  enqueueTailoring(f.queue, f.tailoring, f.store.current().revision);
  assert.equal((await stage()).items[0].stage, "tailoring");
  const { running, handoff } = await startStage(f);
  const token = String(handoff.mcp.headers.Authorization).replace("Bearer ", "");
  await call(f, token, "select_bullet", { sectionId: "experience", bulletId: "b-go" });
  await call(f, token, "finalize_resume");
  await running;
  view = await stage();
  // The edit stage is queued straight after assembly, so the job is still tailoring.
  assert.equal(view.items[0].stage, "tailoring");
  assert.equal(view.items[0].reviews.length, 1, "the assembled résumé waits for review");
  assert.equal(view.items[0].reviews[0].kind, "resume");
  f.queue.cancel(String(view.items[0].tailoring.taskId), "test");
  view = await stage();
  assert.equal(view.items[0].stage, "pick_resume");
  const resumeId = view.items[0].latestResume.id;
  await f.app.inject({ url: `/api/applications/${view.items[0].id}/resume`, method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, payload: { resumeVersionId: resumeId } });
  assert.equal((await stage()).items[0].stage, "ready_to_prepare");
  await f.app.inject({ url: `/api/jobs/${view.items[0].jobId}/skip`, method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, payload: { reason: "test" } });
  view = await stage();
  assert.equal(view.items[0].stage, "closed");
  assert.equal(view.counts.closed, 1);
});
