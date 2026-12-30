import assert from "node:assert/strict";
import { SCHEMA_VERSION as SCHEMA_VERSION_NOW } from "../src/database.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Sources } from "../src/sources.js";
import { BoardFinder, COMMON_CRAWL_INDEX, HN_SEARCH } from "../src/board-finder.js";
import { boardFromUrl, boardKey, urlsIn } from "../src/boards.js";
import type { HttpClient, HttpResponse } from "../src/net.js";
import "../src/adapters/greenhouse.js";
import "../src/adapters/lever.js";
import "../src/adapters/ashby.js";

test("a board is recognised from any address on it", () => {
  const cases: [string, ReturnType<typeof boardFromUrl>][] = [
    ["https://job-boards.greenhouse.io/anthropic/jobs/4020305008", { adapterId: "greenhouse", boardId: "anthropic" }],
    ["https://boards.greenhouse.io/embed/job_app?for=datadog&token=6793408", { adapterId: "greenhouse", boardId: "datadog" }],
    ["https://boards.greenhouse.io/embed/job_board?for=Acme_Co", { adapterId: "greenhouse", boardId: "Acme_Co" }],
    ["https://jobs.lever.co/palantir/2a1b0c7e-0000-4000-8000-000000000000/apply", { adapterId: "lever", boardId: "palantir" }],
    ["https://jobs.eu.lever.co/acme", { adapterId: "lever", boardId: "acme", region: "eu" }],
    ["https://jobs.ashbyhq.com/Linear?utm_source=hn", { adapterId: "ashby", boardId: "Linear" }],
    ["https://apply.workable.com/HuggingFace/j/ABC123/", { adapterId: "workable", boardId: "huggingface" }],
    ["https://ats.rippling.com/en-GB/acme-inc/jobs/0b5c8f7e-1111-4222-8333-444455556666", { adapterId: "rippling", boardId: "acme-inc" }],
    ["https://ats.rippling.com/acme-inc/jobs", { adapterId: "rippling", boardId: "acme-inc" }],
    ["https://careers.smartrecruiters.com/ServiceNow", { adapterId: "smartrecruiters", boardId: "ServiceNow" }],
    ["https://acme.breezy.hr/p/abc123def-engineer", { adapterId: "breezy", boardId: "acme" }],
    ["https://acme.teamtailor.com/jobs/123-dev", { adapterId: "teamtailor", boardId: "acme" }],
    ["https://acme.recruitee.com/o/backend-engineer", { adapterId: "recruitee", boardId: "acme" }],
    ["https://acme.jobs.personio.de/job/12345", { adapterId: "personio", boardId: "acme" }],
    ["https://acme.jobs.personio.com/job/12345", { adapterId: "personio", boardId: "acme.jobs.personio.com" }],
  ];
  for (const [url, expected] of cases) assert.deepEqual(boardFromUrl(url), expected, url);
  // Vendor pages, other sites and the EU Greenhouse host (its adapter reads the global API) are not boards.
  for (const url of ["https://www.breezy.hr/pricing", "https://app.teamtailor.com/login", "https://boards.greenhouse.io/", "https://example.com/jobs",
    "https://job-boards.eu.greenhouse.io/acme", "https://apply.workable.com/api/v1/widget", "ftp://jobs.lever.co/acme", "not a url"]) {
    assert.equal(boardFromUrl(url), null, url);
  }
  assert.equal(boardKey({ adapterId: "ashby", boardId: "Linear" }), boardKey({ adapterId: "ashby", boardId: "linear" }));
  assert.notEqual(boardKey({ adapterId: "lever", boardId: "acme" }), boardKey({ adapterId: "lever", boardId: "acme", region: "eu" }));
});

test("addresses are read from HN's HTML, links and bare text alike", () => {
  const html = `Acme | Backend Engineer | Remote<p>Apply: <a href="https:&#x2F;&#x2F;jobs.ashbyhq.com&#x2F;acme" rel="nofollow">https:&#x2F;&#x2F;jobs.ashbyhq.com&#x2F;acme</a>. Or https://jobs.lever.co/acme2, thanks!`;
  assert.deepEqual(urlsIn(html).sort(), ["https://jobs.ashbyhq.com/acme", "https://jobs.lever.co/acme2"]);
});

function respond(url: string, body: unknown, status = 200): HttpResponse {
  return { url, status, contentType: "application/json", body: typeof body === "string" ? body : JSON.stringify(body), fetchedAt: new Date(0).toISOString(), headers: {} };
}
/** Serves the routes it is given and records every request; anything else is a 404. */
function fakeHttp(routes: Record<string, unknown | ((url: string) => HttpResponse)>): HttpClient & { calls: string[] } {
  const calls: string[] = [];
  return { calls, async get(url) {
    calls.push(url);
    for (const [prefix, answer] of Object.entries(routes)) if (url.startsWith(prefix)) return typeof answer === "function" ? (answer as (u: string) => HttpResponse)(url) : respond(url, answer);
    return respond(url, { error: "not found" }, 404);
  } };
}
function fixture(t: TestContext, http: HttpClient) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-board-finder-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  let clock = 1_800_000_000_000;
  const now = () => (clock += 1000);
  const sources = new Sources(store.db, now);
  return { store, sources, finder: new BoardFinder(store.db, sources, http, now) };
}

const hnSearch = { hits: [
  { objectID: "900", title: "Ask HN: Who is hiring? (November 2026)", created_at_i: 1_793_000_000 },
  { objectID: "950", title: "Ask HN: Who wants to be hired? (December 2026)", created_at_i: 1_795_000_000 },
  { objectID: "990", title: "Ask HN: Who is hiring? (December 2026)", created_at_i: 1_795_000_100 },
] };
const hnItem = { id: 990, title: "Ask HN: Who is hiring? (December 2026)", children: [
  { id: 1, text: `Acme AI | ML Infrastructure Engineer | Remote (US)<p><a href="https:&#x2F;&#x2F;jobs.ashbyhq.com&#x2F;acme-ai&#x2F;0f5dbf59-687b-4d88-88a7-73ee0a66b48d">apply</a>` },
  { id: 2, text: `Globex | SRE | NYC<p>https://job-boards.greenhouse.io/globex/jobs/123 and https://job-boards.greenhouse.io/globex/jobs/456`, children: [
    { id: 3, text: "a reply with https://jobs.lever.co/notatoplevel" }] },
  { id: 4, text: "Initech | email us at jobs@initech.example" },
  { id: 5, text: "Existing Co | https://jobs.lever.co/existing" },
] };

test("HN Who's Hiring yields the boards the newest thread links, once each, skipping sources you have", async (t) => {
  const http = fakeHttp({ [`${HN_SEARCH}/search_by_date`]: hnSearch, [`${HN_SEARCH}/items/990`]: hnItem });
  const { finder, sources } = fixture(t, http);
  sources.upsert({ id: "existing-lever", adapterId: "lever", sourceKey: "existing", config: { companyName: "Existing", boardId: "existing" } });

  const run = await finder.harvest("hn");
  assert.deepEqual({ boards: run.boards, created: run.created, alreadySources: run.alreadySources, complete: run.complete }, { boards: 3, created: 2, alreadySources: 1, complete: true });
  assert.ok(!http.calls.some(url => url.includes("/items/900")), "only the newest thread by default");
  const found = finder.list({ state: "found" });
  assert.deepEqual(found.map(c => `${c.adapterId}:${c.boardId}`).sort(), ["ashby:acme-ai", "greenhouse:globex"]);
  assert.equal(found.find(c => c.boardId === "acme-ai")!.companyName, "Acme AI");
  assert.equal(found.find(c => c.boardId === "globex")!.foundVia[0]!.detail, "Who is hiring December 2026");
  assert.ok(!found.some(c => c.boardId === "notatoplevel"), "replies are not company posts");

  // A second run adds nothing new.
  const again = await finder.harvest("hn");
  assert.equal(again.created, 0);
  assert.equal(finder.list().length, 2);
});

test("Common Crawl is read a page per host per run and resumes from its checkpoint", async (t) => {
  const crawl = "CC-MAIN-2026-49";
  const api = `${COMMON_CRAWL_INDEX}/${crawl}-index`;
  const pages: Record<string, string[]> = {
    "jobs.lever.co": ["https://jobs.lever.co/alpha/1", "https://jobs.lever.co/alpha/2", "https://jobs.lever.co/beta"],
    "jobs.lever.co#1": ["https://jobs.lever.co/gamma/x"],
  };
  const http = fakeHttp({
    [`${COMMON_CRAWL_INDEX}/collinfo.json`]: [{ id: crawl, "cdx-api": api }, { id: "CC-MAIN-2026-40", "cdx-api": `${COMMON_CRAWL_INDEX}/CC-MAIN-2026-40-index` }],
    [api]: (url: string) => {
      const query = new URL(url).searchParams;
      if (query.get("url") !== "jobs.lever.co/*") return respond(url, "No Captures found", 404);
      if (query.get("showNumPages")) return respond(url, { pages: 2, pageSize: 5, blocks: 9 });
      const page = Number(query.get("page"));
      return respond(url, pages[page === 0 ? "jobs.lever.co" : "jobs.lever.co#1"]!.map(u => JSON.stringify({ url: u })).join("\n") + "\n");
    },
  });
  const { finder } = fixture(t, http);
  const first = await finder.harvest("commoncrawl", { hosts: ["lever", "ashby"] });
  assert.equal(first.complete, false);
  assert.deepEqual(finder.list().map(c => c.boardId).sort(), ["alpha", "beta"]);
  assert.match(first.note!, /lever 1\/2/);
  assert.match(first.note!, /ashby 0\/0/, "a host with no captures is finished, not a failure");

  const second = await finder.harvest("commoncrawl", { hosts: ["lever", "ashby"] });
  assert.equal(second.complete, true);
  assert.deepEqual(finder.list().map(c => c.boardId).sort(), ["alpha", "beta", "gamma"]);
  assert.equal(http.calls.filter(url => url.includes("showNumPages")).length, 2, "page counts are kept in the checkpoint");
  assert.equal(finder.runs()[0]!["state"], "completed");
});

test("a slow Common Crawl host is skipped for the next run, and a second start while one runs is refused", async (t) => {
  const crawl = "CC-MAIN-2026-49", api = `${COMMON_CRAWL_INDEX}/${crawl}-index`;
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  const http = fakeHttp({
    [`${COMMON_CRAWL_INDEX}/collinfo.json`]: [{ id: crawl, "cdx-api": api }],
    [api]: (url: string) => {
      const query = new URL(url).searchParams;
      if (query.get("url") === "jobs.ashbyhq.com/*") return respond(url, "Gateway Timeout", 504);
      if (query.get("showNumPages")) return respond(url, { pages: 1 });
      return respond(url, JSON.stringify({ url: "https://jobs.lever.co/alpha/1" }) + "\n");
    },
  });
  const slow: HttpClient = { async get(url, options) { await gate; return http.get(url, options); } };
  const { finder } = fixture(t, slow);
  const first = finder.harvest("commoncrawl", { hosts: ["lever", "ashby"] });
  await assert.rejects(finder.harvest("commoncrawl", { hosts: ["lever"] }), /already running/);
  assert.deepEqual(finder.running(), ["commoncrawl"]);
  release();
  const result = await first;
  assert.equal(result.complete, false, "the slow host is read again next run");
  assert.match(result.note!, /not answering, tried again next run: ashby/);
  assert.deepEqual(finder.list().map(c => c.boardId), ["alpha"], "the hosts that answered still count");
  assert.deepEqual(finder.running(), []);
  assert.equal(finder.runs().length, 1, "the refused start left no run behind");
});

const greenhouseBoard = { jobs: [
  { id: 1, title: "Platform Engineer", absolute_url: "https://job-boards.greenhouse.io/globex/jobs/1", location: { name: "Remote, US" }, content: "Kubernetes and Go", departments: [] },
  { id: 2, title: "Account Executive", absolute_url: "https://job-boards.greenhouse.io/globex/jobs/2", location: { name: "Remote, US" }, content: "Quota", departments: [] },
  { id: 3, title: "Backend Engineer", absolute_url: "https://job-boards.greenhouse.io/globex/jobs/3", location: { name: "Berlin" }, content: "Python", departments: [] },
] };

test("a check reads one page through the board's adapter and counts what your filters keep", async (t) => {
  const http = fakeHttp({
    [`${HN_SEARCH}/search_by_date`]: hnSearch, [`${HN_SEARCH}/items/990`]: hnItem,
    "https://boards-api.greenhouse.io/v1/boards/globex/jobs": greenhouseBoard,
    // Ashby's board for acme-ai does not exist: a 404, so the candidate is invalid.
  });
  const { finder, sources } = fixture(t, http);
  sources.upsert({ id: "mine", adapterId: "lever", sourceKey: "mine", enabled: true,
    config: { companyName: "Mine", boardId: "mine", filters: { titleKeywords: ["engineer"], countries: ["US"] } } });
  await finder.harvest("hn");
  const result = await finder.check();
  assert.deepEqual({ checked: result.checked, invalid: result.invalid, failed: result.failed }, { checked: 1, invalid: 2, failed: 0 });
  const globex = finder.list({ state: "checked" })[0]!;
  assert.equal(globex.check!.postings, 3);
  assert.equal(globex.check!.wanted, 1, "only the US engineering role passes your filters");
  assert.equal(globex.check!.titles[0], "Platform Engineer");
  assert.equal(globex.check!.filtersFrom, "mine");
  // Neither board exists here (each answers 404), so both are invalid.
  assert.deepEqual(finder.list({ state: "invalid" }).map(c => c.boardId).sort(), ["acme-ai", "existing"]);
});

test("adding a board makes a switched-off source with your template's filters; a dismissed board stays dismissed", async (t) => {
  const http = fakeHttp({
    [`${HN_SEARCH}/search_by_date`]: hnSearch, [`${HN_SEARCH}/items/990`]: hnItem,
    "https://boards-api.greenhouse.io/v1/boards/globex/jobs": greenhouseBoard,
    "https://api.ashbyhq.com/posting-api/job-board/acme-ai": { jobs: [] },
  });
  const { finder, sources } = fixture(t, http);
  const filters = { titleKeywords: ["engineer"], countries: ["US" as const] };
  sources.upsert({ id: "template", adapterId: "greenhouse", sourceKey: "template", enabled: true,
    config: { companyName: "Template", boardId: "template", filters, schedule: { intervalMinutes: 720 }, requests: { maxPostingsPerRun: 50 } } });
  await finder.harvest("hn");
  await finder.check();
  const [globex, acme] = ["globex", "acme-ai"].map(id => finder.list().find(c => c.boardId === id)!);

  const { added, skipped } = finder.add([globex!.id, "missing"]);
  assert.equal(added.length, 1);
  assert.deepEqual(skipped, [{ id: "missing", reason: "not found" }]);
  const source = added[0]!;
  assert.equal(source.id, "globex-greenhouse");
  assert.equal(source.enabled, false, "never switched on by the finder");
  assert.deepEqual(source.config.filters, filters);
  assert.deepEqual(source.config.schedule, { intervalMinutes: 720 });
  assert.equal(source.config.boardId, "globex");
  assert.equal(source.config.companyName, "Globex");
  assert.equal(finder.get(globex!.id)!.state, "added");
  assert.deepEqual(finder.add([globex!.id]).skipped[0]!.reason, "already added");

  assert.deepEqual(finder.dismiss([acme!.id]), { dismissed: 1 });
  await finder.harvest("hn");
  assert.equal(finder.get(acme!.id)!.state, "dismissed", "seeing it again does not bring it back");
  assert.deepEqual(finder.counts(), { found: 0, checked: 0, invalid: 1, added: 1, dismissed: 1 });

  // Asking for it switched on is the operator's choice.
  const enabled = finder.add([], { enabled: true });
  assert.equal(enabled.added.length, 0);
});

test("an unknown harvester is refused and a failed harvest is recorded", async (t) => {
  const http = fakeHttp({ [`${HN_SEARCH}/search_by_date`]: (url: string) => respond(url, "nope", 400) });
  const { finder } = fixture(t, http);
  await assert.rejects(finder.harvest("linkedin"), /No board finder source/);
  await assert.rejects(finder.harvest("hn"), /HTTP 400/);
  assert.equal(finder.runs()[0]!["state"], "failed");
});

test("the board finder's routes harvest, list, add and refuse what they should", async (t) => {
  const { buildServer } = await import("../src/server.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-board-finder-api-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  let closed = false;
  const close = store.close.bind(store);
  store.close = () => { if (!closed) { closed = true; close(); } };
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const http = fakeHttp({ [`${HN_SEARCH}/search_by_date`]: hnSearch, [`${HN_SEARCH}/items/990`]: hnItem,
    "https://boards-api.greenhouse.io/v1/boards/globex/jobs": greenhouseBoard });
  const token = "board-finder-token", headers = { authorization: `Bearer ${token}` };
  const app = buildServer({ port: 7780, token, allowedOrigins: [] }, store, dir, { deps: { http } });
  t.after(() => app.close());

  assert.equal((await app.inject({ url: "/api/board-finder/harvest", method: "POST", headers, payload: { via: "hn", extra: 1 } })).statusCode, 400);
  const harvested = await app.inject({ url: "/api/board-finder/harvest", method: "POST", headers, payload: { via: "hn" } });
  assert.equal(harvested.statusCode, 202, harvested.body);
  assert.deepEqual(harvested.json(), { started: "hn" }, "the search runs in the background; the request returns at once");
  const until = Date.now() + 5000;
  let runs: { state: string; counts: { created: number } | null }[] = [];
  while (Date.now() < until) {
    const state = (await app.inject({ url: "/api/board-finder", headers })).json() as { running: string[]; runs: typeof runs };
    runs = state.runs;
    if (!state.running.length) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(runs[0]!.state, "completed");
  assert.equal(runs[0]!.counts!.created, 3);
  const checked = await app.inject({ url: "/api/board-finder/check", method: "POST", headers, payload: { limit: 5 } });
  assert.equal(checked.json().checked, 1);
  const listed = (await app.inject({ url: "/api/board-finder?state=checked", headers })).json();
  assert.deepEqual(listed.harvesters, ["commoncrawl", "hn"]);
  assert.equal(listed.candidates.length, 1);
  const added = (await app.inject({ url: "/api/board-finder/add", method: "POST", headers, payload: { ids: [listed.candidates[0].id] } })).json();
  assert.equal(added.added[0].enabled, false);
  const sources = (await app.inject({ url: "/api/sources", headers })).json();
  assert.ok(sources.sources.some((s: { id: string }) => s.id === "globex-greenhouse"));
  assert.equal((await app.inject({ url: "/api/board-finder/harvest", method: "POST", headers, payload: { via: "indeed" } })).statusCode, 400);
});

test("a version 20 database gains the board finder's tables on open", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-board-finder-upgrade-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "jobs.sqlite");
  const old = new SettingsStore(file);
  old.db.exec("DROP TABLE board_candidates; DROP TABLE board_finder_runs; PRAGMA user_version=20");
  old.close();
  const upgraded = new SettingsStore(file);
  t.after(() => upgraded.close());
  assert.equal(upgraded.db.prepare("PRAGMA user_version").get()!["user_version"], SCHEMA_VERSION_NOW);
  for (const table of ["board_candidates", "board_finder_runs"]) assert.ok(upgraded.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table), table);
});

test("a Common Crawl run stores each page as it goes, so a failure later keeps what it read", async (t) => {
  const crawl = "CC-MAIN-2026-49";
  const api = `${COMMON_CRAWL_INDEX}/${crawl}-index`;
  let pageOneAnswers = false;
  const http = fakeHttp({
    [`${COMMON_CRAWL_INDEX}/collinfo.json`]: [{ id: crawl, "cdx-api": api }],
    [api]: (url: string) => {
      const query = new URL(url).searchParams;
      if (query.get("showNumPages")) return respond(url, { pages: 2 });
      if (query.get("page") === "0") return respond(url, ["https://jobs.lever.co/alpha/1", "https://jobs.lever.co/alpha/2", "https://jobs.lever.co/beta"].map(u => JSON.stringify({ url: u })).join("\n"));
      return pageOneAnswers ? respond(url, JSON.stringify({ url: "https://jobs.lever.co/gamma" })) : respond(url, "busy", 503);
    },
  });
  const { finder } = fixture(t, http);
  await assert.rejects(finder.harvest("commoncrawl", { hosts: ["lever"], pagesPerHost: 2 }));
  assert.deepEqual(finder.list().map(c => c.boardId).sort(), ["alpha", "beta"], "the first page's boards are stored although the run failed");
  const failed = finder.runs()[0]!;
  assert.equal(failed["state"], "failed");

  pageOneAnswers = true;
  http.calls.length = 0;
  const next = await finder.harvest("commoncrawl", { hosts: ["lever"], pagesPerHost: 2 });
  assert.equal(next.complete, true);
  assert.deepEqual(http.calls.filter(url => url.includes("&page=")).map(url => new URL(url).searchParams.get("page")), ["1"], "the next run carries on after the stored page");
  assert.deepEqual(finder.list().map(c => c.boardId).sort(), ["alpha", "beta", "gamma"]);
  assert.equal(next.boards, 1);
  assert.equal(next.urls, 1);
});

test("a re-check that fails for a while keeps the board's earlier counts", async (t) => {
  const routes: Record<string, unknown> = {
    [`${HN_SEARCH}/search_by_date`]: hnSearch, [`${HN_SEARCH}/items/990`]: hnItem,
    "https://boards-api.greenhouse.io/v1/boards/globex/jobs": greenhouseBoard,
  };
  const { finder } = fixture(t, fakeHttp(routes));
  await finder.harvest("hn");
  await finder.check();
  const globex = finder.list({ state: "checked" })[0]!;
  assert.equal(globex.check!.postings, 3);
  routes["https://boards-api.greenhouse.io/v1/boards/globex/jobs"] = (url: string) => respond(url, "slow down", 429);
  const again = await finder.check({ ids: [globex.id] });
  assert.equal(again.failed, 1);
  const after = finder.get(globex.id)!;
  assert.equal(after.state, "checked");
  assert.equal(after.check!.postings, 3, "the earlier counts stay");
  assert.ok(after.check!.error, "the failure is noted beside them");
});

test("checking candidates you named checks every one of them, not only the first batch of 20", async (t) => {
  const http = fakeHttp({});
  const { store, finder } = fixture(t, http);
  const ids: string[] = [];
  for (let i = 0; i < 25; i++) {
    const id = `cand-${i}`;
    store.db.prepare(`INSERT INTO board_candidates(id,board_key,adapter_id,board_id,region,company_name,example_url,found_via_json,state,created_at,updated_at)
      VALUES(?,?,'greenhouse',?,NULL,NULL,?,'[]','found','2027-01-01T00:00:00Z','2027-01-01T00:00:00Z')`).run(id, `greenhouse:board${i}`, `board${i}`, `https://example.test/${i}`);
    ids.push(id);
  }
  const result = await finder.check({ ids });
  assert.equal(result.checked + result.invalid + result.failed, 25);
  assert.equal(new Set(http.calls.map(url => url.match(/board\d+/)?.[0])).size, 25, "each named board was read");
});
