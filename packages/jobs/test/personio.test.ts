import assert from "node:assert/strict";
import test from "node:test";
import { SourceError } from "../src/errors.js";
import { createSourceAdapter, type SourceConfig } from "../src/adapters/source.js";
import { applicationAdapterForUrl } from "../src/adapters/application.js";
import { parsePersonioFeed, personioFormUrl, personioSite } from "../src/adapters/personio.js";
import type { HttpResponse } from "../src/net.js";

const config: SourceConfig = { sourceKey: "acme", companyName: "Acme", boardId: "acme" };
// Shaped like <company>.jobs.personio.de/xml.
const feed = `<?xml version="1.0" encoding="UTF-8"?>
<workzag-jobs>
<position>
  <id>2919711</id>
  <subcompany>Acme SE &amp; Co. KG</subcompany>
  <office>Berlin</office>
  <additionalOffices><office>Munich</office><office>Berlin</office></additionalOffices>
  <department>Engineering</department>
  <name>Engineer (d/f/m) &amp; more</name>
  <jobDescriptions>
    <jobDescription><name>The role</name><value><![CDATA[<p>Build &amp; ship.</p>]]></value></jobDescription>
    <jobDescription><name>You</name><value><![CDATA[<ul><li>Curious</li></ul>]]></value></jobDescription>
  </jobDescriptions>
  <employmentType>permanent</employmentType>
  <schedule>full-time</schedule>
  <createdAt>2026-12-03T10:48:56+00:00</createdAt>
</position>
<position>
  <id>2919712</id>
  <name>Designer</name>
  <jobDescriptionCombined>&lt;p&gt;Draw things.&lt;/p&gt;</jobDescriptionCombined>
</position>
</workzag-jobs>`;
const reply = (body: string, status = 200): HttpResponse => ({ url: "https://acme.jobs.personio.de/xml", status, contentType: "text/xml", body, fetchedAt: new Date(0).toISOString(), headers: {} });

test("the Personio feed is read position by position, nested offices and descriptions included", () => {
  const [first, second] = parsePersonioFeed(feed);
  assert.equal(first!.name, "Engineer (d/f/m) & more");
  assert.deepEqual([first!.office, first!.offices], ["Berlin", ["Munich", "Berlin"]]);
  assert.equal(first!.description, "<h2>The role</h2><p>Build &amp; ship.</p><h2>You</h2><ul><li>Curious</li></ul>");
  assert.equal(second!.description, "<p>Draw things.</p>", "the combined description is used when present");
  assert.equal(second!.office, null);
  assert.throws(() => parsePersonioFeed("<html>Not found</html>"), (error: unknown) => error instanceof SourceError && /company name/.test(error.message));
});

test("Personio discovery normalizes the feed, in English", async () => {
  const calls: string[] = [];
  const result = await createSourceAdapter("personio").discover(config, { http: { async get(url) { calls.push(url); return reply(feed); } } });
  assert.equal(calls[0], "https://acme.jobs.personio.de/xml?language=en");
  const [engineer, designer] = result.postings;
  assert.equal(engineer!.canonicalUrl, "https://acme.jobs.personio.de/job/2919711");
  assert.equal(engineer!.location, "Berlin / Munich");
  assert.equal(engineer!.employmentType, "Permanent, Full-time");
  assert.match(engineer!.descriptionText, /The role[\s\S]*Build & ship\.[\s\S]*- Curious/);
  assert.equal(designer!.location, null);
  assert.equal(result.complete, true);
});

test("a Personio site is its company name or its full host", () => {
  assert.equal(personioSite("acme"), "https://acme.jobs.personio.de");
  assert.equal(personioSite("https://acme.jobs.personio.com/"), "https://acme.jobs.personio.com");
  assert.throws(() => personioSite("evil.example"), (error: unknown) => error instanceof SourceError && error.code === "invalid_source");
});

test("a Personio job URL picks the Personio form adapter and applies at /apply, in English", () => {
  assert.equal(applicationAdapterForUrl("https://acme.jobs.personio.de/job/2919711"), "personio");
  assert.equal(applicationAdapterForUrl("https://acme.jobs.personio.com/job/2919711"), "personio");
  assert.equal(personioFormUrl("https://acme.jobs.personio.de/job/2919711"), "https://acme.jobs.personio.de/job/2919711/apply?language=en");
  assert.equal(personioFormUrl("https://acme.jobs.personio.de/job/2919711/apply?language=de"), "https://acme.jobs.personio.de/job/2919711/apply?language=de");
  assert.equal(applicationAdapterForUrl("https://jobs.personio.de.evil.example/job/1"), null);
});
