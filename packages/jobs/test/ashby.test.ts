import assert from "node:assert/strict";
import test from "node:test";
import { SourceError } from "../src/errors.js";
import { createSourceAdapter, type SourceConfig } from "../src/adapters/source.js";
import { applicationAdapterForUrl, createApplicationAdapter } from "../src/adapters/application.js";
import { ashbyFormUrl } from "../src/adapters/ashby.js";
import { placeWithArrangement } from "../src/adapters/ashby.js";
import type { HttpResponse } from "../src/net.js";

const config: SourceConfig = { sourceKey: "ramp", companyName: "Ramp", boardId: "ramp" };
// Shaped like the public job board API's response.
const job = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `0000000${n}-26bf-4bbc-8ade-eb309a0e2245`, title: ` Engineer ${n}`, department: "Engineering", team: "Backend", employmentType: "FullTime",
  location: "New York, NY (HQ)", secondaryLocations: [{ location: "Remote (Canada)" }], publishedAt: "2026-04-07T17:12:35.753+00:00", isListed: true,
  jobUrl: `https://jobs.ashbyhq.com/ramp/0000000${n}-26bf-4bbc-8ade-eb309a0e2245`, applyUrl: `https://jobs.ashbyhq.com/ramp/0000000${n}-26bf-4bbc-8ade-eb309a0e2245/application`,
  descriptionHtml: "<h1>About</h1><p>Build &amp; ship.</p>", descriptionPlain: "About\nBuild & ship.",
  compensation: { compensationTierSummary: "$211.4K – $290.6K • Offers Equity" }, ...extra,
});
const reply = (body: unknown, status = 200): HttpResponse => ({ url: "https://api.ashbyhq.com", status, contentType: "application/json", body: JSON.stringify(body), fetchedAt: new Date(0).toISOString(), headers: {} });

test("Ashby discovery reads the public job board, skips unlisted postings and keeps the pay range", async () => {
  const calls: string[] = [];
  const board = { apiVersion: "1", jobs: [job(1), job(2, { isListed: false }), job(3, { compensation: null, employmentType: "Intern", secondaryLocations: [] })] };
  const http = { async get(url: string) { calls.push(url); return reply(board); } };
  const adapter = createSourceAdapter("ashby");
  const result = await adapter.discover(config, { http });
  assert.equal(calls[0], "https://api.ashbyhq.com/posting-api/job-board/ramp?includeCompensation=true");
  assert.deepEqual(result.postings.map(p => p.title), ["Engineer 1", "Engineer 3"], "unlisted postings are not advertised by the board");
  const first = result.postings[0]!;
  assert.equal(first.location, "New York, NY (HQ) / Remote (Canada)");
  assert.equal(first.department, "Backend");
  assert.equal(first.employmentType, "Full-time");
  assert.equal(first.postedAt, "2026-04-07T17:12:35.753+00:00");
  assert.match(first.descriptionText, /Build & ship\.[\s\S]*Compensation: \$211\.4K – \$290\.6K/);
  assert.equal(result.postings[1]!.employmentType, "Internship");
  assert.doesNotMatch(result.postings[1]!.descriptionText, /Compensation/);

  const capped = await adapter.discover(config, { http, cap: 1 });
  assert.deepEqual([capped.postings.length, capped.complete, capped.checkpoint], [1, false, { offset: 1 }]);
  const rest = await adapter.discover(config, { http, cap: 1, checkpoint: capped.checkpoint });
  assert.deepEqual([rest.postings[0]!.title, rest.complete], ["Engineer 3", true]);
});

test("Ashby discovery says plainly when a board name is wrong or rate limited", async () => {
  const adapter = createSourceAdapter("ashby");
  await assert.rejects(adapter.discover(config, { http: { async get() { return reply({}, 404); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
  await assert.rejects(adapter.discover(config, { http: { async get() { return reply({}, 429); } } }),
    (error: unknown) => error instanceof SourceError && error.retryable === true);
  await assert.rejects(adapter.discover(config, { http: { async get() { return reply({ jobs: "no" }); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "malformed_response");
});

test("an Ashby posting URL picks the Ashby form adapter and applies at /application", () => {
  const url = "https://jobs.ashbyhq.com/ramp/34413f8d-26bf-4bbc-8ade-eb309a0e2245";
  assert.equal(applicationAdapterForUrl(url), "ashby");
  assert.equal(ashbyFormUrl(url), `${url}/application`);
  assert.equal(ashbyFormUrl(`${url}/application`), `${url}/application`);
  assert.equal(applicationAdapterForUrl("https://ashbyhq.com.example/ramp"), null);
  assert.equal(createApplicationAdapter("ashby").capabilities.submit, true);
});

test("a board's remote flag and country are added to the place when its text leaves them out", () => {
  assert.equal(placeWithArrangement("San Francisco", true, "United States"), "San Francisco, Remote, United States");
  assert.equal(placeWithArrangement("Remote - US", true, "US"), "Remote - US");
  assert.equal(placeWithArrangement(null, true, null), "Remote");
  assert.equal(placeWithArrangement("London", false, null), "London");
  assert.equal(placeWithArrangement(null, false, null), null);
});
