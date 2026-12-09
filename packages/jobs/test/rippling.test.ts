import assert from "node:assert/strict";
import test from "node:test";
import { SourceError } from "../src/errors.js";
import { createSourceAdapter, type SourceConfig } from "../src/adapters/source.js";
import { applicationAdapterForUrl } from "../src/adapters/application.js";
import { groupRipplingBoard, ripplingFormUrl } from "../src/adapters/rippling.js";
import type { HttpResponse } from "../src/net.js";

const config: SourceConfig = { sourceKey: "acme", companyName: "Acme", boardId: "acme" };
const A = "96601a74-e7b6-469d-8c69-6fdfd1c83bc0", B = "0129a62d-0000-4000-8000-000000000000";
// The board lists each job once per location; each job's own endpoint has its description.
const board = [
  { uuid: A, name: "Engineer", url: `https://ats.rippling.com/acme/jobs/${A}`, department: { label: "Eng" }, workLocation: { label: "New York, NY" } },
  { uuid: A, name: "Engineer", url: `https://ats.rippling.com/acme/jobs/${A}`, department: { label: "Eng" }, workLocation: { label: "Remote (US)" } },
  { uuid: B, name: "Designer", url: `https://ats.rippling.com/acme/jobs/${B}`, department: { label: "Design" }, workLocation: { label: "Berlin" } },
];
const detail = (uuid: string) => ({ uuid, name: uuid === A ? "Engineer" : "Designer", url: `https://ats.rippling.com/acme/jobs/${uuid}`,
  description: { company: "<p>About Acme.</p>", role: "<h2>The role</h2><p>Build things.</p>" }, workLocations: uuid === A ? ["New York, NY", "Remote (US)"] : ["Berlin"],
  department: { name: "Platform" }, employmentType: { label: "SALARIED_FT", id: "Salaried, full-time" }, createdOn: "2026-08-12T12:08:39-07:00" });
const json = (body: unknown, status = 200): HttpResponse => ({ url: "https://api.rippling.com/x", status, contentType: "application/json", body: JSON.stringify(body), fetchedAt: new Date(0).toISOString(), headers: {} });

test("the Rippling board's per-location entries become one job each", () => {
  const jobs = groupRipplingBoard(board);
  assert.deepEqual(jobs.map(job => [job.uuid, job.locations]), [[A, ["New York, NY", "Remote (US)"]], [B, ["Berlin"]]]);
});

test("Rippling discovery fetches each job's description, a page at a time", async () => {
  const calls: string[] = [];
  const http = { async get(url: string) { calls.push(url); return url.endsWith("/jobs") ? json(board) : json(detail(url.split("/").pop()!)); } };
  const first = await createSourceAdapter("rippling").discover(config, { http, cap: 1 });
  assert.deepEqual(calls, ["https://api.rippling.com/platform/api/ats/v1/board/acme/jobs", `https://api.rippling.com/platform/api/ats/v1/board/acme/jobs/${A}`]);
  assert.deepEqual([first.complete, first.checkpoint], [false, { offset: 1 }]);
  const posting = first.postings[0]!;
  assert.equal(posting.location, "New York, NY / Remote (US)");
  assert.equal(posting.employmentType, "Salaried, full-time");
  assert.equal(posting.department, "Platform");
  assert.match(posting.descriptionText, /About Acme\.[\s\S]*The role[\s\S]*Build things\./);
  const rest = await createSourceAdapter("rippling").discover(config, { http, checkpoint: first.checkpoint });
  assert.deepEqual([rest.postings.map(p => p.externalId), rest.complete], [[B], true]);
});

test("a Rippling job closed since the board was read is skipped; a wrong board says so", async () => {
  const http = { async get(url: string) { return url.endsWith("/jobs") ? json(board) : json({ detail: "Not found" }, 404); } };
  const result = await createSourceAdapter("rippling").discover(config, { http });
  assert.deepEqual([result.postings.length, result.complete], [0, true]);
  await assert.rejects(createSourceAdapter("rippling").discover(config, { http: { async get() { return json({}, 404); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
});

test("a Rippling job URL picks the Rippling form adapter and applies at /apply", () => {
  assert.equal(applicationAdapterForUrl(`https://ats.rippling.com/acme/jobs/${A}`), "rippling");
  assert.equal(ripplingFormUrl(`https://ats.rippling.com/acme/jobs/${A}`), `https://ats.rippling.com/acme/jobs/${A}/apply?step=application`);
  assert.equal(ripplingFormUrl(`https://ats.rippling.com/acme/jobs/${A}/apply?step=application`), `https://ats.rippling.com/acme/jobs/${A}/apply?step=application`);
  assert.equal(applicationAdapterForUrl("https://ats.rippling.com.evil.example/acme/jobs/x"), null);
});
