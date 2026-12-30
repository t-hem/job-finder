import assert from "node:assert/strict";
import test from "node:test";
import { createSourceAdapter, type PostingInput, type SourceConfig } from "../src/adapters/source.js";
import { parseApex, parseTeksystems } from "../src/adapters/staffing.js";
import { postingKeys } from "../src/matching.js";
import { ADAPTER_TODO } from "../src/adapter-todo.js";
import { employmentOf } from "../src/employment.js";
import type { HttpClient, HttpResponse } from "../src/net.js";

const filters = { titleKeywords: ["developer", "engineer"], excludeTitleKeywords: ["manager"] };
const reply = (url: string, body: string, status = 200): HttpResponse => ({ url, status, contentType: "text/html", body, fetchedAt: new Date(0).toISOString(), headers: {} });
// Shaped like a Phenom posting page: the job in phApp.ddo, braces and quotes inside strings included.
const phenom = (title: string, extra: Record<string, unknown> = {}) => `<html><script>window.x=1; phApp.ddo = ${JSON.stringify({ siteConfig: { a: "}{" },
  jobDetail: { data: { job: { title, type: "Contractor", cityStateCountry: "Charlotte, North Carolina, USA", remoteOnsite: "Hybrid", postedDate: "2026-12-14T20:44:32.137+0000",
    description: '<p>Pega developer, "12 month" contract {W2}.</p>', ...extra } } } })}; phApp.sessionParams = {};</script></html>`;
// Shaped like an Apex posting page.
const apexPage = `<div class="job-details"><div class="job-details__header"><h1 class="job-details__header-title">Senior Java Developer</h1></div>
<div class="job-details__layout"><div class="job-details__description"><p><strong>Job#: 3062714</strong></p><p>Build Java services.</p></div>
<div class="job-details__sidebar job-details__sidebar"><div class="job-details__meta">
<div class="job-details__meta-item"><div class="job-details__meta-text"><span class="job-details__meta-label">Employee Type:</span><span class="job-details__meta-value">Contract</span></div></div>
<div class="job-details__meta-item"><div class="job-details__meta-text"><span class="job-details__meta-label">Location:</span><span class="job-details__meta-value">Austin, TX, US</span></div></div>
<div class="job-details__meta-item"><div class="job-details__meta-text"><span class="job-details__meta-label">Date Posted:</span><span class="job-details__meta-value">December 16, 2026</span></div></div>
<div class="job-details__meta-item"><div class="job-details__meta-text"><span class="job-details__meta-label">Pay Range:</span><span class="job-details__meta-value">$65 - $74 per hour</span></div></div>
</div></div></div></div>`;

test("a TEKsystems posting is read from its page script, else its schema.org data", () => {
  const config: SourceConfig = { sourceKey: "teksystems", companyName: "TEKsystems", boardId: "teksystems" };
  const url = "https://careers.teksystems.com/us/en/job/JP-006467216/Pega-Developer";
  const posting = parseTeksystems(phenom("Pega Developer"), url, "JP-006467216", config)!;
  assert.equal(posting.title, "Pega Developer");
  assert.equal(posting.location, "Charlotte, North Carolina, USA / Hybrid");
  assert.equal(posting.employmentType, "Contractor");
  assert.match(posting.descriptionText, /"12 month" contract \{W2\}/);
  assert.equal(employmentOf(posting)?.kind, "contract");
  const ld = `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@type": "JobPosting", title: "Java Engineer", employmentType: ["FULL_TIME"],
    datePosted: "2026-12-13", description: "<p>Java.</p>", jobLocation: { address: { addressLocality: "Madison", addressRegion: "Wisconsin", addressCountry: "USA" } } })}</script>`;
  const fallback = parseTeksystems(ld, url, "JP-1", config)!;
  assert.deepEqual([fallback.title, fallback.location, fallback.employmentType], ["Java Engineer", "Madison, Wisconsin, USA", "Full-time"]);
  assert.equal(parseTeksystems("<html>Job not found</html>", url, "JP-1", config), null);
});

test("an Apex posting is read from its details panel", () => {
  const posting = parseApex(apexPage, "https://www.apexsystems.com/job/3062714_usa/senior-java-developer", "3062714", { sourceKey: "apex", companyName: "Apex Systems", boardId: "apex" })!;
  assert.equal(posting.title, "Senior Java Developer");
  assert.equal(posting.location, "Austin, TX, US");
  assert.equal(posting.employmentType, "Contract");
  assert.equal(posting.postedAt, "2026-12-16T12:00:00.000Z");
  assert.match(posting.descriptionText, /Build Java services\.[\s\S]*Pay range: \$65 - \$74 per hour/);
  assert.doesNotMatch(posting.descriptionText, /Employee Type/, "the panel is not part of the description");
});

test("discovery follows the sitemap, skips titles the filters refuse, and reuses stored postings", async () => {
  const base = "https://careers.teksystems.com/us/en";
  const pages: Record<string, string> = {
    [`${base}/sitemap_index.xml`]: `<sitemapindex><sitemap><loc>${base}/sitemap1.xml</loc></sitemap></sitemapindex>`,
    [`${base}/sitemap1.xml`]: `<urlset><url><loc>${base}/c/developer-jobs</loc></url><url><loc>${base}/job/JP-1/Pega-Developer</loc></url>
      <url><loc>${base}/job/JP-2/Engagement-Manager</loc></url><url><loc>${base}/job/JP-3/Java-Engineer</loc></url><url><loc>${base}/job/JP-4/Closed-Developer</loc></url></urlset>`,
    [`${base}/job/JP-1/Pega-Developer`]: phenom("Pega Developer"),
  };
  const calls: string[] = [];
  const http: HttpClient = { async get(url) { calls.push(url); return pages[url] ? reply(url, pages[url]!) : reply(url, "gone", 410); } };
  const stored: PostingInput = { externalId: "JP-3", originalUrl: `${base}/job/JP-3/Java-Engineer`, company: "TEKsystems", title: "Java Engineer", descriptionText: "Stored." };
  const result = await createSourceAdapter("staffing").discover({ sourceKey: "teksystems", companyName: "TEKsystems", boardId: "teksystems", filters },
    { http, known: id => id === "JP-3" ? stored : null });
  assert.deepEqual(result.postings.map(posting => posting.externalId), ["JP-1", "JP-3"], "the manager title is skipped; the closed posting is dropped");
  assert.equal(result.complete, true);
  assert.deepEqual(result.listed, ["JP-1", "JP-2", "JP-3", "JP-4"], "a title the filter refuses is still listed, so narrowing the filter never reads as a closed posting");
  assert.ok(!calls.includes(`${base}/job/JP-2/Engagement-Manager`), "a refused title is never fetched");
  assert.ok(!calls.includes(`${base}/job/JP-3/Java-Engineer`), "a stored posting is not fetched again");
  await assert.rejects(createSourceAdapter("staffing").discover({ sourceKey: "x", companyName: "X", boardId: "nowhere" }, { http }), /No staffing site named nowhere/);
});

test("staffing postings have posting keys and go through the manual handoff", () => {
  assert.deepEqual(postingKeys("https://careers.teksystems.com/us/en/job/JP-006467216/Pega-Developer"), ["teksystems:JP-006467216"]);
  assert.deepEqual(postingKeys("https://www.apexsystems.com/job/3062714_usa/senior-java-developer"), ["apex:3062714"]);
  assert.equal(ADAPTER_TODO["teksystems"], "TEKsystems");
  assert.equal(ADAPTER_TODO["apex"], "Apex Systems");
});
