import assert from "node:assert/strict";
import test from "node:test";
import { SourceError } from "../src/errors.js";
import { createSourceAdapter, type SourceConfig } from "../src/adapters/source.js";
import { applicationAdapterForUrl } from "../src/adapters/application.js";
import { teamtailorFormUrl, teamtailorSite } from "../src/adapters/teamtailor.js";
import type { HttpResponse } from "../src/net.js";

const config: SourceConfig = { sourceKey: "acme", companyName: "Acme", boardId: "acme" };
// Shaped like <site>/jobs.json: a JSON Feed whose items carry schema.org JobPosting data.
const item = (n: number, posting: Record<string, unknown> = {}) => ({
  id: `e72e8d71-0cba-46ac-867d-c0d674bcb3${n}`, title: `Engineer ${n}`, url: `https://acme.teamtailor.com/jobs/88480${n}-engineer`,
  date_published: "2026-12-07T11:31:06+01:00", content_html: "<p>Build things.</p>",
  _jobposting: { identifier: { value: `88480${n}` }, employmentType: "FULL_TIME",
    jobLocation: [{ address: { addressLocality: "Stockholm", addressCountry: "SE" } }, { address: { addressLocality: "København", addressCountry: "DK" } }], ...posting },
});
const reply = (body: unknown, status = 200): HttpResponse => ({ url: "https://acme.teamtailor.com/jobs.json", status, contentType: "application/feed+json", body: JSON.stringify(body), fetchedAt: new Date(0).toISOString(), headers: {} });

test("Teamtailor discovery reads the job feed page by page until a page is empty", async () => {
  const calls: string[] = [];
  const pages = [[item(1), item(2, { jobLocationType: "TELECOMMUTE", employmentType: "PART_TIME", baseSalary: { currency: "USD", value: { minValue: 40, maxValue: 55, unitText: "HOUR" } } })], [item(3)], []];
  const result = await createSourceAdapter("teamtailor").discover(config, { http: { async get(url) { calls.push(url); return reply({ items: pages[calls.length - 1] }); } } });
  assert.deepEqual(calls, [1, 2, 3].map(page => `https://acme.teamtailor.com/jobs.json?page=${page}`));
  assert.equal(result.complete, true);
  assert.deepEqual(result.postings.map(posting => posting.externalId), ["884801", "884802", "884803"]);
  const [first, second] = result.postings;
  assert.equal(first!.location, "Stockholm, SE / København, DK");
  assert.equal(first!.employmentType, "Full-time");
  assert.equal(second!.location, "Stockholm, SE / København, DK / Remote");
  assert.equal(second!.employmentType, "Part-time");
  assert.match(second!.descriptionText, /Build things\.\s+Compensation: USD 40–55 \/ hour$/);
});

test("Teamtailor discovery stops at the cap and resumes from the next page", async () => {
  const adapter = createSourceAdapter("teamtailor");
  const first = await adapter.discover(config, { cap: 1, http: { async get() { return reply({ items: [item(1)] }); } } });
  assert.deepEqual([first.complete, first.checkpoint], [false, { page: 2 }]);
  const seen: string[] = [];
  await adapter.discover(config, { checkpoint: first.checkpoint, http: { async get(url) { seen.push(url); return reply({ items: [] }); } } });
  assert.equal(seen[0], "https://acme.teamtailor.com/jobs.json?page=2");
});

test("Teamtailor discovery never returns more than the cap and resumes inside a page it stopped in", async () => {
  const adapter = createSourceAdapter("teamtailor");
  // Three items a page, a cap of 5: page 1 whole, two of page 2, and the third of page 2 next time.
  const pages: Record<string, number[]> = { "1": [1, 2, 3], "2": [4, 5, 6], "3": [] };
  const http = { async get(url: string) { return reply({ items: pages[new URL(url).searchParams.get("page")!]!.map(item) }); } };
  const first = await adapter.discover(config, { cap: 5, http });
  assert.equal(first.postings.length, 5, "never more than the cap");
  assert.deepEqual(first.checkpoint, { page: 2, skip: 2 });
  const second = await adapter.discover(config, { cap: 5, checkpoint: first.checkpoint, http });
  assert.deepEqual(second.postings.map(posting => posting.externalId), ["884806"], "the rest of page 2, nothing skipped or taken twice");
  assert.equal(second.complete, true);
});

test("a Teamtailor career site is its name or its own domain", async () => {
  assert.equal(teamtailorSite("acme"), "https://acme.teamtailor.com");
  assert.equal(teamtailorSite("https://careers.acme.example/jobs"), "https://careers.acme.example");
  assert.throws(() => teamtailorSite("not a site"), (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
  await assert.rejects(createSourceAdapter("teamtailor").discover(config, { http: { async get() { return { ...reply({}), body: "<html></html>" }; } } }),
    (error: unknown) => error instanceof SourceError && /job feed/.test(error.message));
});

test("a Teamtailor job URL picks the Teamtailor form adapter and applies at /applications/new", () => {
  assert.equal(applicationAdapterForUrl("https://acme.teamtailor.com/jobs/8848061-engineer"), "teamtailor");
  assert.equal(applicationAdapterForUrl("https://acme.na.teamtailor.com/jobs/8848061-engineer"), "teamtailor");
  assert.equal(teamtailorFormUrl("https://acme.teamtailor.com/jobs/8848061-engineer"), "https://acme.teamtailor.com/jobs/8848061-engineer/applications/new");
  assert.equal(teamtailorFormUrl("https://acme.teamtailor.com/sv/jobs/8848061-engineer"), "https://acme.teamtailor.com/sv/jobs/8848061-engineer/applications/new");
  assert.equal(teamtailorFormUrl("https://acme.teamtailor.com/jobs/8848061-engineer/applications/new"), "https://acme.teamtailor.com/jobs/8848061-engineer/applications/new");
  assert.equal(applicationAdapterForUrl("https://teamtailor.com.evil.example/jobs/1"), null);
});
