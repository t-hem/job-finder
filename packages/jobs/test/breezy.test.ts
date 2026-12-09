import assert from "node:assert/strict";
import test from "node:test";
import { SourceError } from "../src/errors.js";
import { createSourceAdapter, type SourceConfig } from "../src/adapters/source.js";
import { applicationAdapterForUrl } from "../src/adapters/application.js";
import { breezyFormUrl } from "../src/adapters/breezy.js";
import type { HttpResponse } from "../src/net.js";

const config: SourceConfig = { sourceKey: "acme", companyName: "Acme", boardId: "acme" };
// Shaped like <company>.breezy.hr/json?verbose=true.
const position = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `bdd8a94f407${n}`, friendly_id: `bdd8a94f407${n}-engineer`, name: `Engineer ${n}`, url: `https://acme.breezy.hr/p/bdd8a94f407${n}-engineer`,
  published_date: "2026-12-02T23:54:11.102Z", type: { id: "fullTime", name: "Full-Time" }, department: "Platform", salary: "$90,000 – $120,000 / year",
  location: { name: "Toronto, ON", is_remote: false }, locations: [{ name: "Toronto, ON" }, { name: "Toronto, ON" }, { is_remote: true }],
  description: "<p>Build things.</p><ul><li>Ship</li></ul>", ...extra,
});
const reply = (body: unknown, status = 200): HttpResponse => ({ url: "https://acme.breezy.hr/json", status, contentType: "application/json", body: JSON.stringify(body), fetchedAt: new Date(0).toISOString(), headers: {} });

test("Breezy discovery reads a company's positions with their descriptions", async () => {
  const calls: string[] = [];
  const result = await createSourceAdapter("breezy").discover(config, { http: { async get(url) { calls.push(url); return reply([position(1), position(2, { salary: "" })]); } } });
  assert.equal(calls[0], "https://acme.breezy.hr/json?verbose=true");
  assert.equal(result.postings.length, 2);
  const first = result.postings[0]!;
  assert.equal(first.location, "Toronto, ON / Remote", "each place once");
  assert.equal(first.employmentType, "Full-Time");
  assert.match(first.descriptionText, /Build things\.[\s\S]*- Ship[\s\S]*Compensation: \$90,000/);
  assert.doesNotMatch(result.postings[1]!.descriptionText, /Compensation/);
});

test("Breezy discovery says plainly when the company name is wrong", async () => {
  const adapter = createSourceAdapter("breezy");
  await assert.rejects(adapter.discover(config, { http: { async get() { return { ...reply([]), body: "<html>Not found</html>" }; } } }),
    (error: unknown) => error instanceof SourceError && /company name/.test(error.message));
  await assert.rejects(adapter.discover({ ...config, boardId: "a.b/c" }, { http: { async get() { throw new Error("unused"); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
});

test("a Breezy position URL picks the Breezy form adapter and applies at /apply", () => {
  assert.equal(applicationAdapterForUrl("https://acme.breezy.hr/p/bdd8a94f4071-engineer"), "breezy");
  assert.equal(breezyFormUrl("https://acme.breezy.hr/p/bdd8a94f4071-engineer"), "https://acme.breezy.hr/p/bdd8a94f4071-engineer/apply");
  assert.equal(breezyFormUrl("https://acme.breezy.hr/p/bdd8a94f4071-engineer/apply"), "https://acme.breezy.hr/p/bdd8a94f4071-engineer/apply");
  assert.equal(applicationAdapterForUrl("https://breezy.hr.evil.example/p/x"), null);
});
