import assert from "node:assert/strict";
import test from "node:test";
import { SourceError } from "../src/errors.js";
import { createSourceAdapter, type SourceConfig } from "../src/adapters/source.js";
import { applicationAdapterForUrl } from "../src/adapters/application.js";
import { workableFormUrl } from "../src/adapters/workable.js";
import type { HttpResponse } from "../src/net.js";

const config: SourceConfig = { sourceKey: "acme", companyName: "Acme", boardId: "Acme" };
// Shaped like apply.workable.com/api/v1/widget/accounts/<account>?details=true.
const job = (code: string, extra: Record<string, unknown> = {}) => ({
  title: `Engineer ${code}`, shortcode: code, employment_type: "Full-time", telecommuting: false, department: "Platform",
  url: `https://apply.workable.com/j/${code}`, published_on: "2026-05-29", city: "Paris", country: "France",
  locations: [{ city: "Paris", country: "France", hidden: false }, { city: "Lyon", country: "France", hidden: true }],
  description: "<p>Build things.</p>", ...extra,
});
const reply = (body: unknown, status = 200): HttpResponse => ({ url: "https://apply.workable.com/api/v1/widget/accounts/acme", status, contentType: "application/json", body: JSON.stringify(body), fetchedAt: new Date(0).toISOString(), headers: {} });

test("Workable discovery reads an account's jobs with their descriptions", async () => {
  const calls: string[] = [];
  const result = await createSourceAdapter("workable").discover(config, { http: { async get(url) { calls.push(url); return reply({ name: "Acme", jobs: [job("AAA111"), job("BBB222", { telecommuting: true, locations: [] })] }); } } });
  assert.equal(calls[0], "https://apply.workable.com/api/v1/widget/accounts/acme?details=true");
  assert.deepEqual(result.postings.map(posting => posting.externalId), ["AAA111", "BBB222"]);
  assert.equal(result.postings[0]!.location, "Paris, France", "a hidden location is not listed");
  assert.equal(result.postings[1]!.location, "Paris, France / Remote");
  assert.equal(result.postings[0]!.descriptionText, "Build things.");
  assert.equal(result.postings[0]!.department, "Platform");
});

test("Workable discovery says plainly when the account is wrong", async () => {
  const adapter = createSourceAdapter("workable");
  await assert.rejects(adapter.discover(config, { http: { async get() { return reply({}, 404); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
  await assert.rejects(adapter.discover({ ...config, boardId: "a/b" }, { http: { async get() { throw new Error("unused"); } } }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
});

test("a Workable job URL picks the Workable form adapter and applies at /apply/", () => {
  assert.equal(applicationAdapterForUrl("https://apply.workable.com/j/81B46579FE"), "workable");
  assert.equal(applicationAdapterForUrl("https://apply.workable.com/huggingface/j/81B46579FE/"), "workable");
  assert.equal(workableFormUrl("https://apply.workable.com/j/81B46579FE"), "https://apply.workable.com/j/81B46579FE/apply/");
  assert.equal(workableFormUrl("https://apply.workable.com/huggingface/j/81B46579FE/"), "https://apply.workable.com/huggingface/j/81B46579FE/apply/");
  assert.equal(workableFormUrl("https://apply.workable.com/huggingface/j/81B46579FE/apply/"), "https://apply.workable.com/huggingface/j/81B46579FE/apply/");
  assert.equal(applicationAdapterForUrl("https://www.workable.com/careers"), null);
  assert.equal(applicationAdapterForUrl("https://workable.com.evil.example/j/1"), null);
});
