import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Library } from "../src/library.js";
import { Postings } from "../src/postings.js";
import { Sources } from "../src/sources.js";
import { Discovery } from "../src/discovery.js";
import type { HttpClient } from "../src/net.js";
import { registerSourceAdapter, type SourceConfig, type SourceAdapter } from "../src/adapters/source.js";
import "../src/adapters/fixture.js";

const offline: HttpClient = { async get() { throw new Error("discovery fixture must not use the network"); } };
function fixture(t: TestContext, configs: Record<string, SourceConfig>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-discovery-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const postings = new Postings(store.db, () => 1_800_000_000_000);
  const sources = new Sources(store.db, () => 1_800_000_000_000);
  for (const [id, config] of Object.entries(configs)) sources.upsert({ id, adapterId: "fixture", sourceKey: id, config, enabled: true });
  const discovery = new Discovery(store.db, sources, postings, offline, () => 1_800_000_000_000);
  return { store, sources, postings, discovery };
}
const job = (id: string) => ({ id, url: `https://acme.example/${id}`, title: `Role ${id}`, location: "Remote", body: `Body ${id}` });

test("a paginated source is checkpointed, resumed and never duplicated", async (t) => {
  const { store, discovery } = fixture(t, { acme: { companyName: "Acme", boardId: "acme", requests: { maxPostingsPerRun: 10 },
    fixture: { pagination: { pageSize: 2 }, postings: [1, 2, 3, 4, 5].map(n => job(`j${n}`)) } } });

  const first = await discovery.run("acme", { settingsRevision: 1, cap: 3 });
  assert.equal(first.discovered, 3);
  assert.equal(first.pages, 2);
  assert.equal(first.complete, false, "a cap is not exhaustion");
  assert.deepEqual(first.checkpoint, { offset: 3 });
  assert.equal(store.db.prepare("SELECT state FROM search_runs WHERE id=?").get(first.searchRunId)!.state, "blocked");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM jobs").get()!.n, 3);

  // Resume from the stored checkpoint rather than restarting the scan.
  const resumed = await discovery.run("acme", { settingsRevision: 1, cap: 10, resume: true });
  assert.equal(resumed.discovered, 2);
  assert.equal(resumed.complete, true);
  assert.equal(resumed.checkpoint, null);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM jobs").get()!.n, 5);

  // A completed scan supersedes the old partial one: the next resumable run starts over.
  assert.equal(discovery.resumeCheckpoint("acme"), null);
  const rescan = await discovery.run("acme", { settingsRevision: 1, cap: 10, resume: true });
  assert.equal(rescan.discovered, 5, "a stale checkpoint must not skip the start of the board forever");

  // Repeating a full discovery creates no duplicates and no duplicate applications.
  const repeat = await discovery.run("acme", { settingsRevision: 1, cap: 10 });
  assert.equal(repeat.created, 0);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM applications").get()!.n, 5);
});

test("a stopping service ends a scan between pages and keeps its checkpoint", async (t) => {
  const { store, discovery } = fixture(t, { acme: { companyName: "Acme", boardId: "acme",
    fixture: { pagination: { pageSize: 2 }, postings: [1, 2, 3, 4, 5].map(n => job(`j${n}`)) } } });
  const stopping = new AbortController();
  const first = discovery.run("acme", { settingsRevision: 1, cap: 10, signal: stopping.signal });
  stopping.abort();
  const outcome = await first;
  assert.equal(outcome.complete, false);
  const run = store.db.prepare("SELECT state,error_json FROM search_runs WHERE id=?").get(outcome.searchRunId)!;
  assert.equal(run.state, "blocked", "an interrupted scan is resumable, not failed or left running");
  assert.equal(JSON.parse(String(run.error_json)).code, "stopped");
  const resumed = await discovery.run("acme", { settingsRevision: 1, cap: 10, resume: true });
  assert.equal(outcome.discovered + resumed.discovered, 5, "the next run resumes where the stop left off");
});

test("a scan cut off by a crash is closed as interrupted and resumed from its last checkpoint", async (t) => {
  const { store, discovery } = fixture(t, { acme: { companyName: "Acme", boardId: "acme",
    fixture: { pagination: { pageSize: 2 }, postings: [1, 2, 3, 4, 5].map(n => job(`j${n}`)) } } });
  // What a SIGKILL after the first page leaves behind: a running row with its saved checkpoint.
  const first = await discovery.run("acme", { settingsRevision: 1, cap: 2 });
  store.db.prepare("UPDATE search_runs SET state='running',finished_at=NULL,error_json=NULL WHERE id=?").run(first.searchRunId);
  const resumed = await discovery.run("acme", { settingsRevision: 1, cap: 10, resume: true });
  const crashed = store.db.prepare("SELECT state,finished_at,error_json FROM search_runs WHERE id=?").get(first.searchRunId)!;
  assert.equal(crashed.state, "blocked", "never left running forever");
  assert.ok(crashed.finished_at);
  assert.equal(JSON.parse(String(crashed.error_json)).code, "interrupted");
  assert.equal(resumed.discovered, 3, "resumed after the two postings already saved");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM search_runs WHERE state='running'").get()!.n, 0);
});

test("a rate limit is retried with the stated backoff and then succeeds", async (t) => {
  const { discovery } = fixture(t, { acme: { companyName: "Acme", boardId: "acme",
    fixture: { rateLimit: { firstAttempts: 1, retryAfterMs: 1 }, postings: [job("a"), job("b")] } } });
  const result = await discovery.run("acme", { settingsRevision: 1, maxRetries: 2 });
  assert.equal(result.complete, true);
  assert.equal(result.discovered, 2);
});

test("exhausted retries fail the run visibly and create nothing", async (t) => {
  const { store, discovery } = fixture(t, { acme: { companyName: "Acme", boardId: "acme",
    fixture: { rateLimit: { firstAttempts: 9, retryAfterMs: 1 }, postings: [job("a")] } } });
  await assert.rejects(discovery.run("acme", { settingsRevision: 1, maxRetries: 1 }), /Fixture rate limit/);
  const run = store.db.prepare("SELECT state,error_json FROM search_runs ORDER BY rowid DESC LIMIT 1").get()!;
  assert.equal(run["state"], "failed");
  assert.equal(JSON.parse(String(run["error_json"]))["code"], "rate_limited");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM jobs").get()!.n, 0);
});

test("a partial scan is blocked, not complete, and closes nothing", async (t) => {
  const { store, discovery } = fixture(t, { acme: { companyName: "Acme", boardId: "acme",
    fixture: { partial: true, postings: [job("a"), job("b")] } } });
  const result = await discovery.run("acme", { settingsRevision: 1 });
  assert.equal(result.complete, false);
  assert.equal(result.discovered, 2, "what was seen is still stored");
  assert.equal(store.db.prepare("SELECT state FROM search_runs WHERE id=?").get(result.searchRunId)!.state, "blocked");
});

test("a disabled source refuses discovery", async (t) => {
  const { sources, discovery } = fixture(t, { acme: { companyName: "Acme", boardId: "acme", fixture: { postings: [job("a")] } } });
  sources.upsert({ id: "acme", adapterId: "fixture", sourceKey: "acme", enabled: false, config: { companyName: "Acme", boardId: "acme" } });
  await assert.rejects(discovery.run("acme", { settingsRevision: 1 }), (error: unknown) => (error as { code?: string }).code === "source_disabled");
});

test("jobs the board still lists count as seen, even outside this run's window", async (t) => {
  // A board read whole on every call, served one posting per run from an offset, like the
  // Greenhouse-style adapters with a cap: the window moves, but every listed id is reported.
  const board = ["a", "b", "c"];
  registerSourceAdapter("listing-test", () => ({
    id: "listing-test", version: "1", capabilities: {} as SourceAdapter["capabilities"],
    normalize: () => { throw new Error("unused"); },
    async discover(config, context) {
      const offset = Number((context.checkpoint as { offset?: number } | null)?.offset ?? 0);
      const postings = board.slice(offset, offset + 1).map(id => ({ externalId: id, originalUrl: `https://acme.example/${id}`, company: "Acme", title: `Role ${id}`, descriptionText: "Body" }));
      const next = offset + postings.length;
      return { postings, checkpoint: next < board.length ? { offset: next } : null, complete: next >= board.length, listed: [...board] };
    },
  }));
  let clock = 1_800_000_000_000;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-discovery-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const postings = new Postings(store.db, () => clock);
  const sources = new Sources(store.db, () => clock);
  sources.upsert({ id: "acme", adapterId: "listing-test", sourceKey: "acme", config: { companyName: "Acme", boardId: "acme" }, enabled: true });
  const discovery = new Discovery(store.db, sources, postings, offline, () => clock);
  await discovery.run("acme", { settingsRevision: 1 });
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM jobs").get()!.n, 3);

  clock += 6 * 3_600_000;
  board.splice(1, 1); // "b" is taken down
  await discovery.run("acme", { settingsRevision: 1, cap: 1 }); // reads only "a"'s window
  const seen = Object.fromEntries((store.db.prepare("SELECT title,last_seen_at FROM jobs").all() as { title: string; last_seen_at: string }[])
    .map(row => [row.title, Date.parse(row.last_seen_at)]));
  assert.equal(seen["Role c"], clock, "a listed job outside the window is still seen");
  assert.equal(seen["Role a"], clock);
  assert.equal(seen["Role b"], clock - 6 * 3_600_000, "a job the board no longer lists is not");
});

test("a source filtered only by country or title screens its new jobs", async (t) => {
  const { store, discovery } = fixture(t, {
    countries: { companyName: "Acme", boardId: "c", filters: { countries: ["US"] }, fixture: { postings: [job("c1")] } },
    titles: { companyName: "Acme", boardId: "t", filters: { titleKeywords: ["role"] }, fixture: { postings: [job("t1")] } },
    none: { companyName: "Acme", boardId: "n", filters: {}, fixture: { postings: [job("n1")] } },
  });
  for (const id of ["countries", "titles", "none"]) await discovery.run(id, { settingsRevision: 1 });
  const screened = (store.db.prepare("SELECT source_id FROM screening_decisions ORDER BY source_id").all() as { source_id: string }[]).map(row => row.source_id);
  assert.deepEqual(screened, ["countries", "titles"], "empty filters decide nothing");
});

test("a source naming a region its adapter cannot read is refused, not quietly read from the global board", async (t) => {
  await import("../src/adapters/greenhouse.js");
  await import("../src/adapters/lever.js");
  const { sources } = fixture(t, {});
  assert.throws(() => sources.upsert({ id: "gh-eu", adapterId: "greenhouse", sourceKey: "acme", config: { companyName: "Acme", boardId: "acme", region: "eu" } }),
    (error: unknown) => (error as { code?: string }).code === "invalid_source" && /reads only global boards/.test(String((error as Error).message)));
  assert.equal(sources.upsert({ id: "gh", adapterId: "greenhouse", sourceKey: "acme", config: { companyName: "Acme", boardId: "acme", region: "global" } }).id, "gh");
  assert.equal(sources.upsert({ id: "lever-eu", adapterId: "lever", sourceKey: "acme", config: { companyName: "Acme", boardId: "acme", region: "eu" } }).id, "lever-eu", "Lever reads EU sites");
});
