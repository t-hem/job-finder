import assert from "node:assert/strict";
import test from "node:test";
import { SourceError } from "../src/errors.js";
import { createSourceAdapter, type SourceConfig } from "../src/adapters/source.js";
import { applicationAdapterForUrl } from "../src/adapters/application.js";
import "../src/adapters/smartrecruiters.js";
import type { HttpResponse } from "../src/net.js";

const config: SourceConfig = { sourceKey: "acme", companyName: "Acme", boardId: "Acme1" };
const API = "https://api.smartrecruiters.com/v1/companies/Acme1/postings";
// Shapes as the public Posting API returns them: the list has no text, each posting's endpoint does.
const listed = (ids: string[], total: number) => ({ offset: 0, limit: ids.length, totalFound: total, content: ids.map(id => ({ id, name: `Role ${id}` })) });
const detail = (id: string, extra: Record<string, unknown> = {}) => ({
  id, name: `Role ${id}`, active: true, releasedDate: "2026-12-09T16:03:04.449Z",
  postingUrl: `https://jobs.smartrecruiters.com/Acme1/${id}-role`,
  location: { city: "Montreal", region: "QC", country: "ca", remote: false, hybrid: true, fullLocation: "Montreal, QC, Canada" },
  department: { id: "1", label: "Platform" }, typeOfEmployment: { id: "permanent", label: "Full-time" },
  jobAd: { sections: { companyDescription: { title: "Company Description", text: "<p>About Acme.</p>" }, jobDescription: { title: "Job Description", text: "<p>Run the platform.</p>" },
    qualifications: { title: "Qualifications", text: "<ul><li>Go</li></ul>" }, additionalInformation: { title: "Additional Information", text: "" } } },
  ...extra,
});
const json = (body: unknown, status = 200, url = API): HttpResponse => ({ url, status, contentType: "application/json", body: JSON.stringify(body), fetchedAt: new Date(0).toISOString(), headers: {} });

test("SmartRecruiters discovery pages through the list and reads each posting's job ad", async () => {
  const calls: string[] = [];
  const http = { async get(url: string) {
    calls.push(url);
    if (url.startsWith(`${API}?`)) return new URL(url).searchParams.get("offset") === "0" ? json(listed(["1", "2"], 3)) : json(listed(["3"], 3));
    return json(detail(url.split("/").pop()!));
  } };
  const first = await createSourceAdapter("smartrecruiters").discover(config, { http, cap: 2 });
  assert.equal(calls[0], `${API}?limit=2&offset=0`);
  assert.deepEqual([first.postings.length, first.complete, first.checkpoint], [2, false, { offset: 2 }]);
  const posting = first.postings[0]!;
  assert.equal(posting.originalUrl, "https://jobs.smartrecruiters.com/Acme1/1-role");
  assert.equal(posting.location, "Montreal, QC, Canada / Hybrid");
  assert.equal(posting.department, "Platform");
  assert.equal(posting.employmentType, "Full-time");
  assert.match(posting.descriptionText, /About Acme\.[\s\S]*Job Description[\s\S]*Run the platform\.[\s\S]*Go/);
  const rest = await createSourceAdapter("smartrecruiters").discover(config, { http, checkpoint: first.checkpoint });
  assert.deepEqual([rest.postings.map(p => p.externalId), rest.complete, rest.checkpoint], [["3"], true, null]);
});

test("a closed or inactive SmartRecruiters posting is skipped", async () => {
  const http = { async get(url: string) {
    if (url.startsWith(`${API}?`)) return json(listed(["1", "2"], 2));
    return url.endsWith("/1") ? json({ message: "not found" }, 404) : json(detail("2", { active: false }));
  } };
  const result = await createSourceAdapter("smartrecruiters").discover(config, { http });
  assert.deepEqual([result.postings.length, result.complete], [0, true]);
});

test("an unknown SmartRecruiters company says so; one with no openings is just empty", async () => {
  const empty = (careersUrl: string) => ({ async get(url: string) {
    return url.startsWith(API) ? json(listed([], 0)) : json("<html>", 200, careersUrl);
  } });
  await assert.rejects(createSourceAdapter("smartrecruiters").discover(config, { http: empty("https://jobs.smartrecruiters.com/") }),
    (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
  const quiet = await createSourceAdapter("smartrecruiters").discover(config, { http: empty("https://careers.smartrecruiters.com/Acme1") });
  assert.deepEqual([quiet.postings.length, quiet.complete], [0, true]);
});

test("SmartRecruiters postings have no form adapter yet: they go to the manual handoff", () => {
  assert.equal(applicationAdapterForUrl("https://jobs.smartrecruiters.com/Acme1/1-role"), null);
  assert.equal(createSourceAdapter("smartrecruiters").capabilities.submit, false);
});
