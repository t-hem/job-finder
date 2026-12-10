// Real local jobs and Switchboard daemons, tmux and Pi. Only the model is scripted.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SettingsStore } from "../dist/store.js";
import { createServices } from "../dist/services.js";

const sb = process.env.SWITCHBOARD_HOST_ENTRY,
  pi = process.env.PI_BIN;
assert.ok(
  sb && fs.existsSync(sb) && pi && fs.existsSync(pi),
  "Set SWITCHBOARD_HOST_ENTRY and PI_BIN to built CLI entry points",
);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-draft-")),
  jobs = path.join(root, "jobs"),
  worker = path.join(root, "worker");
for (const dir of [jobs, worker]) fs.mkdirSync(dir);
const socket = path.join(root, "tmux.sock"),
  owner = "sw-draft-" + process.pid,
  children = new Set();
const admin = "local-fixture-worker-administrator",
  app = "local-fixture-task-application",
  jobSecret = "local-fixture-jobs-service-credential";
let journal,
  startedOwner = false,
  accepted,
  posts = 0,
  turns = 0;
const served = [];
const httpJson = (res, code, value) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
async function freePort() {
  const s = net.createServer();
  const p = await listen(s);
  await new Promise((resolve) => s.close(resolve));
  return p;
}
async function wait(fn, label, seconds = 70) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw Error("Timed out: " + label);
}
function start(entry, env) {
  const child = spawn(process.execPath, [entry], { env: { ...process.env, ...env }, stdio: "ignore" });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}
async function stop(child, signal = "SIGTERM") {
  if (children.has(child)) {
    const done = once(child, "exit");
    child.kill(signal);
    await done;
  }
}
async function json(url, token, method = "GET", body) {
  const response = await fetch(url, {
    method,
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  assert.ok(response.ok, method + " " + new URL(url).pathname + " " + response.status);
  return response.json();
}
const health = (url) =>
  fetch(url + "/health").then(
    (r) => r.ok,
    () => false,
  );
try {
  const jobsPort = await freePort(),
    sbPort = await freePort();
  const jobsUrl = "http://127.0.0.1:" + jobsPort,
    sbUrl = "http://127.0.0.1:" + sbPort;
  const mcpUrl = jobsUrl + "/mcp";
  // Withhold the create acknowledgement until the caller dies. Other requests pass through.
  const proxy = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const upstream = await fetch(sbUrl + req.url, {
        method: req.method,
        headers: { authorization: req.headers.authorization, "content-type": "application/json" },
        body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const text = await upstream.text();
      if (req.method === "POST" && req.url === "/tasks") {
        posts++;
        if (!accepted && upstream.ok) {
          accepted = JSON.parse(text).id;
          return;
        }
      }
      res.writeHead(upstream.status, { "content-type": "application/json" });
      res.end(text);
    } catch {
      res.destroy();
    }
  });
  const proxyPort = await listen(proxy);
  served.push(proxy);
  const script = [
    ["get_task", {}],
    ["select_bullet", { sectionId: "experience", bulletId: "go" }],
    ["finalize_resume", {}],
  ];
  const model = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.url !== "/v1/chat/completions") return httpJson(res, 404, {});
    const input = JSON.parse(Buffer.concat(chunks));
    const step = script[turns++];
    if (step && !input.tools.some((t) => t.function.name === step[0]))
      return httpJson(res, 400, { error: "Fixture tool unavailable" });
    const delta = step
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_" + turns,
              type: "function",
              function: { name: step[0], arguments: JSON.stringify(step[1]) },
            },
          ],
        }
      : { role: "assistant", content: "Finished." };
    const stream = [
      { delta, finish_reason: null },
      { delta: {}, finish_reason: step ? "tool_calls" : "stop" },
    ].map(
      (choice) =>
        "data: " +
        JSON.stringify({
          id: "draft",
          object: "chat.completion.chunk",
          created: 1,
          model: "draft",
          choices: [{ index: 0, ...choice }],
        }) +
        "\n\n",
    );
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(stream.join("") + "data: [DONE]\n\n");
  });
  const modelPort = await listen(model);
  served.push(model);
  const write = (dir, name, value) =>
    fs.writeFileSync(path.join(dir, name), JSON.stringify(value), { mode: 0o600 });
  write(root, "models.json", {
    providers: {
      fixture: {
        baseUrl: "http://127.0.0.1:" + modelPort + "/v1",
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "draft" }],
      },
    },
  });
  const gate = path.join(root, "release-fixture");
  fs.writeFileSync(
    path.join(root, "pi"),
    `#!${process.execPath}
process.env.HOME=${JSON.stringify(root)};process.env.PI_CODING_AGENT_DIR=process.env.HOME;process.env.PI_OFFLINE="1";
process.argv=[process.execPath,${JSON.stringify(pi)},"--offline","--no-approve","--no-session",...process.argv.slice(2)];
const timer=setInterval(()=>{if(require("node:fs").existsSync(${JSON.stringify(gate)})){clearInterval(timer);import(require("node:url").pathToFileURL(process.argv[1]).href);}},100);
`,
    { mode: 0o700 },
  );
  fs.writeFileSync(
    path.join(root, "tmux.conf"),
    `set -g exit-empty off\nset -g remain-on-exit on\nset -g @switchboard-owner ${owner}\n`,
  );
  execFileSync("systemd-run", [
    "--user",
    "--unit=" + owner,
    "--property=Type=exec",
    "--",
    "/usr/bin/tmux",
    "-D",
    "-S",
    socket,
    "-f",
    path.join(root, "tmux.conf"),
  ]);
  startedOwner = true;
  await wait(() => fs.existsSync(socket), "private tmux");
  fs.chmodSync(socket, 0o600);
  write(worker, "agents.json", { updatedAt: 1, agents: { pi: { cmd: path.join(root, "pi"), args: [] } } });
  write(worker, "host.json", {
    port: sbPort,
    token: admin,
    sessionBackend: "tmux",
    tmux: { socketPath: socket, ownerId: owner },
    taskApplications: { draft: app },
    taskGate: { cooldownMs: 0 },
    taskLaunch: {
      hosts: { local: { url: sbUrl, token: admin } },
      applications: {
        draft: {
          defaultProfile: "assembly",
          mcpUrls: [mcpUrl],
          resultTools: { "job-finder": ["finalize_resume"] },
          profiles: {
            assembly: [{ host: "local", agent: "pi", workspace: "draft", cwd: root, onCompletion: "close" }],
          },
        },
      },
    },
  });
  start(sb, { SWITCHBOARD_DIR: worker });
  await wait(() => health(sbUrl), "intake startup");
  const config = { port: jobsPort, token: jobSecret, spawnerToken: app, allowedOrigins: [] };
  write(jobs, "service.json", config);
  const prompts = path.join(root, "stage-prompts");
  fs.cpSync(fileURLToPath(new URL("../stage-prompts", import.meta.url)), prompts, { recursive: true });
  const assemblePrompt = path.join(prompts, "assemble", "prompt.md");
  fs.writeFileSync(
    assemblePrompt,
    fs.readFileSync(assemblePrompt, "utf8").replace(/^model: .+$/m, "model: fixture/draft"),
  );
  const file = path.join(jobs, "jobs.sqlite"),
    store = new SettingsStore(file),
    services = createServices(config, store, jobs, { stagePromptsDir: prompts });
  const settings = store.current();
  store.update(settings.revision, {
    ...settings.value,
    enabled: true,
    paused: false,
    mode: "draft",
    spawner: { ...settings.value.spawner, baseUrl: "http://127.0.0.1:" + proxyPort, bridgeUrl: mcpUrl },
  });
  const profile = services.library.addProfile({
    profileId: "primary",
    data: {
      contact: { name: "Fixture Engineer" },
      summary: "Platform engineer.",
      facts: [],
      suggestions: [],
    },
  });
  services.library.addBullets({
    profileRevisionId: profile.id,
    bullets: [{ bulletId: "go", prose: "Built Go services.", tags: ["go"],
      filters: { kind: "employment", employer: "Example", role: "Engineer", targets: ["software"], interviewReadiness: "ready" } }],
  });
  const template = services.library.addTemplate({
    templateId: "base",
    data: { name: "Draft", target: "software", sections: [{ id: "experience", title: "Experience", type: "bullets", limit: 2 }] },
  });
  const { jobId, applicationId } = services.postings.ingest({
    adapterId: "fixture",
    company: "Example",
    title: "Platform Engineer",
    originalUrl: "https://example.test/posting",
    descriptionText: "Go experience",
    provenance: "browser",
  });
  const { snapshotId } = services.postings.recordSnapshot({
    jobId,
    purpose: "discovery",
    fetchedUrl: "fixture",
    finalUrl: "fixture",
    descriptionText: "Go experience",
    captureVersion: "fixture",
    capture: {},
    completeness: "complete",
    screenshot: Buffer.from("RIFF\0\0\0\0WEBPfixture"),
  });
  const { stageRunId } = services.engine.tailor({
    applicationId,
    jobSnapshotId: snapshotId,
    profileRevisionId: profile.id,
    templateRevisionId: template.id,
    target: "software",
  });
  store.close();
  const jobsEntry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
  const first = start(jobsEntry, { JOBS_DIR: jobs });
  await wait(() => accepted, "Switchboard accepted the create");
  await stop(first, "SIGKILL");
  journal = new DatabaseSync(file, { readOnly: true });
  const session = () =>
    journal.prepare("SELECT id,external_id FROM agent_sessions WHERE stage_run_id=?").get(stageRunId);
  assert.equal(session().external_id, null);
  start(jobsEntry, { JOBS_DIR: jobs });
  await wait(() => session().external_id === accepted, "recovered receipt after jobs crash");
  const current = await json(jobsUrl + "/api/settings", jobSecret);
  await json(jobsUrl + "/api/settings", jobSecret, "PUT", {
    expectedRevision: current.revision,
    value: { ...current.value, paused: true },
  });
  fs.writeFileSync(gate, "go");
  const task = await wait(async () => {
    const t = await json(sbUrl + "/tasks/" + accepted, app);
    return t.status === "completed" && t;
  }, "explicit final tool result");
  assert.equal(task.result.tool, "finalize_resume");
  assert.equal(task.attempts.length, 1);
  assert.equal(posts, 1);
  await wait(async () => !(await json(sbUrl + "/sessions", admin)).length, "PTY teardown");
  const draft = journal
    .prepare(
      "SELECT t.text FROM resume_versions v JOIN resume_texts t ON t.hash=v.text_hash WHERE v.stage_run_id=?",
    )
    .get(stageRunId);
  assert.match(draft.text, /Built Go services/);
  assert.equal(journal.prepare("SELECT state FROM stage_runs WHERE id=?").get(stageRunId).state, "done");
  assert.equal(journal.prepare("SELECT count(*) n FROM application_attempts").get().n, 0);
  assert.equal(journal.prepare("SELECT count(*) n FROM agent_sessions").get().n, 1);
  console.log(
    "PASS draft assembly, lost acknowledgement and jobs restart; one POST, one PTY, validated résumé in SQLite, no employer attempts",
  );
} finally {
  journal?.close();
  for (const child of [...children]) await stop(child);
  if (startedOwner) execFileSync("systemctl", ["--user", "stop", owner], { stdio: "ignore" });
  for (const server of served) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(root, { recursive: true, force: true });
}
