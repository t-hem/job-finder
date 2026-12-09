import assert from "node:assert/strict";
import test from "node:test";
import { SourceError } from "../src/errors.js";
import { createSourceAdapter, type SourceConfig } from "../src/adapters/source.js";
import { applicationAdapterForUrl } from "../src/adapters/application.js";
import { recruiteeFormUrl } from "../src/adapters/recruitee.js";
import type { HttpResponse } from "../src/net.js";

const config: SourceConfig = { sourceKey: "acme", companyName: "Acme", boardId: "acme" };
// Shaped like <company>.recruitee.com/api/offers/.
const offer = (id: number, extra: Record<string, unknown> = {}) => ({
  id, slug: `engineer-${id}`, title: `Engineer ${id}`, status: "published", careers_url: `https://jobs.acme.example/o/engineer-${id}`,
  careers_apply_url: `https://jobs.acme.example/o/engineer-${id}/c/new`, location: "Utrecht, Netherlands", city: "Utrecht", country: "Netherlands",
  locations: [{ name: "Utrecht" }, { name: "Amsterdam" }], remote: false, employment_type_code: "fulltime_permanent", department: "Engineering",
  published_at: "2026-12-08 16:30:20 UTC", description: "<p>Build things.</p>", requirements: "<ul><li>Curious</li></ul>",
  salary: { min: null, max: null, period: null, currency: null }, ...extra,
});
const reply = (body: unknown, status = 200): HttpResponse => ({ url: "https://acme.recruitee.com/api/offers/", status, contentType: "application/json", body: JSON.stringify(body), fetchedAt: new Date(0).toISOString(), headers: {} });

test("Recruitee discovery reads a company's published offers", async () => {
  const calls: string[] = [];
  const offers = [offer(1), offer(2, { remote: true, locations: [], salary: { min: "50000", max: "60000", period: "year", currency: "EUR" }, employment_type_code: "parttime" }), offer(3, { status: "closed" })];
  const result = await createSourceAdapter("recruitee").discover(config, { http: { async get(url) { calls.push(url); return reply({ offers }); } } });
  assert.equal(calls[0], "https://acme.recruitee.com/api/offers/");
  assert.deepEqual(result.postings.map(posting => posting.externalId), ["1", "2"], "only published offers");
  const [first, second] = result.postings;
  assert.equal(first!.canonicalUrl, "https://jobs.acme.example/o/engineer-1", "the company's own careers address");
  assert.equal(first!.location, "Utrecht / Amsterdam");
  assert.equal(first!.employmentType, "Full-time, permanent");
  assert.match(first!.descriptionText, /Build things\.[\s\S]*- Curious/, "description and requirements");
  assert.equal(second!.location, "Utrecht, Netherlands / Remote");
  assert.match(second!.descriptionText, /Compensation: EUR 50000–60000 \/ year$/);
});

test("Recruitee discovery says plainly when the company is wrong", async () => {
  const adapter = createSourceAdapter("recruitee");
  await assert.rejects(adapter.discover(config, { http: { async get() { return reply({ error: "Not found" }, 404); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
  await assert.rejects(adapter.discover({ ...config, boardId: "a.b" }, { http: { async get() { throw new Error("unused"); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
});

test("a Recruitee offer URL applies at /c/new; recruitee.com hosts pick the adapter", () => {
  assert.equal(applicationAdapterForUrl("https://acme.recruitee.com/o/engineer-1"), "recruitee");
  assert.equal(applicationAdapterForUrl("https://jobs.acme.example/o/engineer-1"), null, "a company domain is known from the job's source instead");
  assert.equal(recruiteeFormUrl("https://jobs.acme.example/o/engineer-1"), "https://jobs.acme.example/o/engineer-1/c/new");
  assert.equal(recruiteeFormUrl("https://acme.recruitee.com/o/engineer-1/c/new"), "https://acme.recruitee.com/o/engineer-1/c/new");
  assert.equal(applicationAdapterForUrl("https://recruitee.com.evil.example/o/x"), null);
});
