import assert from "node:assert/strict";
import test from "node:test";
import { SourceError } from "../src/errors.js";
import { createSourceAdapter, type SourceConfig } from "../src/adapters/source.js";
import { applicationAdapterForUrl, createApplicationAdapter } from "../src/adapters/application.js";
import { leverFormUrl } from "../src/adapters/lever.js";
import type { HttpResponse } from "../src/net.js";

const config: SourceConfig = { sourceKey: "acme", companyName: "Acme", boardId: "acme" };
// Shaped like the public postings API's response (mode=json).
const posting = (n: number) => ({
  id: `0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`, text: `Engineer ${n}`, hostedUrl: `https://jobs.lever.co/acme/0000000${n}-aaaa-4bbb-8ccc-dddddddddddd`,
  applyUrl: `https://jobs.lever.co/acme/0000000${n}-aaaa-4bbb-8ccc-dddddddddddd/apply`, createdAt: 1_765_000_000_000,
  categories: { commitment: "Full-time", team: "Platform", location: "Toronto", allLocations: n === 1 ? ["Toronto", "Remote — Canada"] : ["Toronto"] },
  description: "<div>Build <b>things</b>.</div>", descriptionPlain: "Build things.",
  lists: [{ text: "What you'll do", content: "<li>Ship</li><li>Review</li>" }], additional: "<div>Benefits &amp; more</div>",
});
const reply = (body: unknown, status = 200): HttpResponse => ({ url: "https://api.lever.co", status, contentType: "application/json", body: JSON.stringify(body), fetchedAt: new Date(0).toISOString(), headers: {} });

test("Lever discovery reads the public postings API, pages through it and keeps every description part", async () => {
  const calls: string[] = [];
  const all = Array.from({ length: 150 }, (_, i) => posting(i % 9 + 1)).map((p, i) => ({ ...p, id: `${p.id}-${i}` }));
  const http = { async get(url: string) {
    calls.push(url);
    const { searchParams } = new URL(url);
    const skip = Number(searchParams.get("skip")), limit = Number(searchParams.get("limit"));
    return reply(all.slice(skip, skip + limit));
  } };
  const adapter = createSourceAdapter("lever");
  const result = await adapter.discover(config, { http });
  assert.equal(result.postings.length, 150);
  assert.equal(result.complete, true);
  assert.deepEqual(calls.map(url => new URL(url).search), ["?mode=json&skip=0&limit=100", "?mode=json&skip=100&limit=100"]);
  assert.match(calls[0]!, /^https:\/\/api\.lever\.co\/v0\/postings\/acme\?/);
  const first = result.postings[0]!;
  assert.equal(first.title, "Engineer 1");
  assert.equal(first.location, "Toronto / Remote — Canada", "every location a posting lists");
  assert.equal(first.department, "Platform");
  assert.equal(first.employmentType, "Full-time");
  assert.equal(first.postedAt, new Date(1_765_000_000_000).toISOString());
  assert.match(first.descriptionText, /Build things[\s\S]*What you'll do[\s\S]*- Ship[\s\S]*Benefits & more/);

  // A cap stops early and says where to resume, and the resumed scan finishes the board.
  const capped = await adapter.discover(config, { http, cap: 120 });
  assert.deepEqual([capped.postings.length, capped.complete, capped.checkpoint], [120, false, { skip: 120 }]);
  const rest = await adapter.discover(config, { http, checkpoint: capped.checkpoint });
  assert.deepEqual([rest.postings.length, rest.complete, rest.checkpoint], [30, true, null]);
});

test("Lever discovery says plainly when a site name is wrong, rate limited or in the EU", async () => {
  const adapter = createSourceAdapter("lever");
  const calls: string[] = [];
  await assert.rejects(adapter.discover(config, { http: { async get(url) { calls.push(url); return reply({ ok: false, error: "Document not found" }, 404); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source" && /region: eu/.test(error.message));
  await adapter.discover({ ...config, region: "eu" }, { http: { async get(url) { calls.push(url); return reply([]); } } });
  assert.match(calls[1]!, /^https:\/\/api\.eu\.lever\.co\//);
  await assert.rejects(adapter.discover(config, { http: { async get() { return reply({}, 429); } } }),
    (error: unknown) => error instanceof SourceError && error.retryable === true);
  await assert.rejects(adapter.discover({ ...config, boardId: "../x" }, { http: { async get() { throw new Error("unused"); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
});

test("a Lever posting URL picks the Lever form adapter and applies at /apply", () => {
  const id = "6ed76ce8-4156-4b60-b120-403538bd66cd";
  assert.equal(applicationAdapterForUrl(`https://jobs.lever.co/acme/${id}`), "lever");
  assert.equal(applicationAdapterForUrl(`https://jobs.eu.lever.co/acme/${id}/apply`), "lever");
  assert.equal(applicationAdapterForUrl("https://lever.co.evil.example/acme"), null);
  assert.equal(applicationAdapterForUrl("not a url"), null);
  assert.equal(leverFormUrl(`https://jobs.lever.co/acme/${id}`), `https://jobs.lever.co/acme/${id}/apply`);
  assert.equal(leverFormUrl(`https://jobs.lever.co/acme/${id}/apply`), `https://jobs.lever.co/acme/${id}/apply`);
  assert.equal(leverFormUrl("https://example.com/acme/x"), "https://example.com/acme/x", "other sites are left alone");
  assert.equal(createApplicationAdapter("lever").capabilities.submit, true);
});
