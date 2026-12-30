import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Postings } from "../src/postings.js";
import { createServices } from "../src/services.js";
import { buildServer } from "../src/server.js";
import { locationsCompatible, matchKey, postingKeys, textSimilarity } from "../src/matching.js";
import type { HttpClient } from "../src/net.js";

const offline: HttpClient = { async get() { throw new Error("no network in this test"); } };
const LEVER = "5f2c1e7a-1b2c-4d3e-8f90-123456789abc";
const ASHBY = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const BODY = "We run the platform that powers every game we ship. You will own reliability for our build farm, "
  + "on-call rotations, incident reviews, Kubernetes clusters across three regions, and the Terraform that describes them. "
  + "You have five years of experience operating Linux services at scale and you write Go or Python every day.";

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-matching-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  // The server closes the store when it closes; closing it again is a no-op.
  let closed = false;
  const close = store.close.bind(store);
  store.close = () => { if (!closed) { closed = true; close(); } };
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, postings: new Postings(store.db, () => 1_800_000_000_000) };
}
const listing = (originalUrl: string, extra: Record<string, unknown> = {}) => ({
  adapterId: "fixture", company: "Acme", title: "Site Reliability Engineer", descriptionText: BODY, provenance: "source" as const, originalUrl, ...extra,
});

test("posting keys: every address of one ATS posting names the same key", () => {
  const same = (urls: string[], key: string) => { for (const url of urls) assert.deepEqual(postingKeys(url), [key], url); };
  same(["https://boards.greenhouse.io/acme/jobs/4012345", "https://job-boards.greenhouse.io/acme/jobs/4012345?gh_src=x",
    "https://job-boards.eu.greenhouse.io/acme/jobs/4012345", "https://acme.example/careers/open-roles?gh_jid=4012345",
    "https://boards.greenhouse.io/embed/job_app?for=acme&token=4012345"], "greenhouse:4012345");
  same([`https://jobs.lever.co/acme/${LEVER}`, `https://jobs.eu.lever.co/acme/${LEVER.toUpperCase()}/apply`], `lever:${LEVER}`);
  same([`https://jobs.ashbyhq.com/acme/${ASHBY}`, `https://jobs.ashbyhq.com/acme/${ASHBY}/application`, `https://acme.example/jobs?ashby_jid=${ASHBY}`], `ashby:${ASHBY}`);
  same(["https://apply.workable.com/acme/j/1A2B3C4D5E/", "https://apply.workable.com/acme/j/1a2b3c4d5e/apply/"], "workable:1A2B3C4D5E");
  same(["https://jobs.smartrecruiters.com/Acme1/744000166266279-site-reliability-engineer"], "smartrecruiters:744000166266279");
  same(["https://acme.breezy.hr/p/a1b2c3d4e5f6-site-reliability-engineer/apply"], "breezy:acme:a1b2c3d4e5f6");
  same(["https://acme.teamtailor.com/jobs/123456-site-reliability-engineer/applications/new"], "teamtailor:acme:123456");
  same(["https://acme.jobs.personio.de/job/987654?language=en", "https://acme.jobs.personio.com/job/987654/apply"], "personio:acme:987654");
  same(["https://acme.recruitee.com/o/site-reliability-engineer/c/new"], "recruitee:acme:site-reliability-engineer");
  // A per-company id is not a key on another company's site, and other sites have none.
  assert.notDeepEqual(postingKeys("https://other.breezy.hr/p/a1b2c3d4e5f6-x"), postingKeys("https://acme.breezy.hr/p/a1b2c3d4e5f6-x"));
  for (const url of ["https://acme.example/careers/sre", "https://boards.greenhouse.io.evil.example/acme/jobs/1", "https://www.linkedin.com/jobs/view/123", "not a url"])
    assert.deepEqual(postingKeys(url), [], url);
});

test("match keys, text similarity and locations", () => {
  assert.equal(matchKey("Acme, Inc.", "Site Reliability Engineer (Remote)"), matchKey("ACME", "Site Reliability Engineer"));
  assert.notEqual(matchKey("Acme", "Site Reliability Engineer"), matchKey("Acme", "Senior Site Reliability Engineer"));
  assert.ok(textSimilarity(BODY, `${BODY}\n\nAcme is an equal opportunity employer.`) > 0.8);
  assert.ok(textSimilarity(BODY, "We are hiring an accountant to close the books each month and work with auditors on the annual report.") < 0.1);
  assert.equal(textSimilarity("", BODY), 0);
  assert.equal(locationsCompatible("Berlin, Germany", "Toronto, ON, Canada"), false);
  assert.equal(locationsCompatible("Berlin, Germany", "Berlin / Remote"), true);
  assert.equal(locationsCompatible("Remote", "Toronto, ON, Canada"), true, "remote-only rules nothing out");
  assert.equal(locationsCompatible(null, "Toronto"), true);
});

test("the same ATS posting under another address is one job and one application", (t) => {
  const { postings } = fixture(t);
  const board = postings.ingest(listing("https://job-boards.greenhouse.io/acme/jobs/4012345"));
  const embed = postings.ingest(listing("https://acme.example/careers?gh_jid=4012345", { title: "SRE", provenance: "manual" }));
  assert.equal(board.created, true);
  assert.equal(embed.created, false, "merged by its posting key, though the URL and title differ");
  assert.equal(embed.jobId, board.jobId);
  assert.equal(embed.applicationId, board.applicationId);
  assert.equal(postings.db.prepare("SELECT count(*) AS n FROM applications").get()!.n, 1);
  assert.equal(postings.db.prepare("SELECT count(*) AS n FROM events WHERE kind='posting.matched'").get()!.n, 1);
});

test("the same company and title with near-identical text is flagged, never merged", (t) => {
  const { postings } = fixture(t);
  const lever = postings.ingest(listing(`https://jobs.lever.co/acme/${LEVER}`, { location: "Berlin" }));
  // The company moved to Ashby: a new address, the same ad with a new footer.
  const ashby = postings.ingest(listing(`https://jobs.ashbyhq.com/acme/${ASHBY}`, { company: "Acme GmbH", location: "Berlin, Germany", descriptionText: `${BODY}\nApply by Friday.` }));
  assert.notEqual(ashby.jobId, lever.jobId, "two jobs: a guess never merges");
  const match = postings.db.prepare("SELECT job_id,other_job_id,state,similarity FROM job_matches").get()!;
  assert.deepEqual([match.job_id, match.other_job_id, match.state], [ashby.jobId, lever.jobId, "open"]);
  assert.ok(Number(match.similarity) > 0.6);
  // The same title in another city, or with a different ad, is a different opening.
  postings.ingest(listing("https://acme.example/jobs/toronto", { location: "Toronto, Canada" }));
  postings.ingest(listing("https://acme.example/jobs/other", { descriptionText: "An entirely different role in finance that closes the books and works with the auditors every quarter." }));
  assert.equal(postings.db.prepare("SELECT count(*) AS n FROM job_matches").get()!.n, 1);
});

test("a partial capture's cut-off text never hides a duplicate", (t) => {
  const { postings } = fixture(t);
  const lever = postings.ingest(listing(`https://jobs.lever.co/acme/${LEVER}`, { location: "Berlin" }));
  // Its page was captured before the description loaded.
  postings.recordSnapshot({ jobId: lever.jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Site Reliability Engineer\nAcme\nLoading…",
    captureVersion: "1", capture: {}, completeness: "partial" });
  const ashby = postings.ingest(listing(`https://jobs.ashbyhq.com/acme/${ASHBY}`, { location: "Berlin, Germany" }));
  const match = postings.db.prepare("SELECT job_id,other_job_id FROM job_matches").get();
  assert.deepEqual([match?.job_id, match?.other_job_id], [ashby.jobId, lever.jobId], "compared with the listed text, the pair is asked about");
});

test("a possible duplicate waits on you, holds the send, and your decision skips one or keeps both", async (t) => {
  const { dir, store, postings } = fixture(t);
  const first = postings.ingest(listing(`https://jobs.lever.co/acme/${LEVER}`));
  const second = postings.ingest(listing("https://acme.example/careers/sre"));
  const third = postings.ingest(listing("https://acme.example/careers/sre-2"));
  const services = createServices({ port: 7780, token: "test", allowedOrigins: [] }, store, dir, { http: offline });
  const app = buildServer({ port: 7780, token: "test", allowedOrigins: [] }, store, dir, { services });
  const work = async (id: string) => (await app.inject({ url: `/api/work/${id}` })).json();

  // The second listing is asked about the first, and (as the older of that pair) about the third.
  const all = (await work(second.applicationId)).waiting as { kind: string; otherApplicationId: string; matchId: string; detail: string }[];
  assert.deepEqual(all.map(entry => entry.otherApplicationId).sort(), [first.applicationId, third.applicationId].sort());
  const waiting = all.filter(entry => entry.otherApplicationId === first.applicationId);
  assert.equal(waiting[0]!.kind, "possible-duplicate");
  assert.match(waiting[0].detail, /Possibly the same job as Acme: Site Reliability Engineer/);
  // Asked on the older listing too, which could otherwise be sent without anyone being asked.
  const older = (await work(first.applicationId)).waiting.find((entry: { matchId?: string }) => entry.matchId === waiting[0].matchId);
  assert.deepEqual([older?.kind, older?.otherApplicationId], ["possible-duplicate", second.applicationId]);
  assert.match(older.detail, /Possibly the same job as Acme/);

  const decide = (id: string, matchId: string, same: boolean) => app.inject({ method: "POST", url: `/api/work/${id}/duplicates/${matchId}`, payload: { same } });
  assert.equal((await decide(second.applicationId, waiting[0].matchId, true)).statusCode, 200);
  assert.equal((await work(second.applicationId)).state, "cancelled");
  assert.equal((await decide(second.applicationId, waiting[0].matchId, false)).statusCode, 409, "decided once");
  assert.equal((await decide(first.applicationId, waiting[0].matchId, false)).statusCode, 409, "from either page");
  assert.ok(!(await work(first.applicationId)).waiting.some((entry: { matchId?: string }) => entry.matchId === waiting[0].matchId), "the decided question leaves the older listing's page too");

  // The third listing matches both earlier ones; "different" closes each question and skips nothing.
  for (const entry of (await work(third.applicationId)).waiting) assert.equal((await decide(third.applicationId, entry.matchId, false)).statusCode, 200);
  const after = await work(third.applicationId);
  assert.deepEqual([after.waiting.length, after.state], [0, "discovered"]);
  await app.close();
});

test("a listing with a send cannot be the one skipped, and taking a skipped one back asks again", async (t) => {
  const { store, dir, postings } = fixture(t);
  const first = postings.ingest(listing("https://acme.example/careers/sre"));
  const second = postings.ingest(listing("https://acme.example/careers/sre-2"));
  const services = createServices({ port: 7780, token: "test", allowedOrigins: [] }, store, dir, { http: offline });
  const app = buildServer({ port: 7780, token: "test", allowedOrigins: [] }, store, dir, { services });
  const work = async (id: string) => (await app.inject({ url: `/api/work/${id}` })).json();
  const matchId = (await work(second.applicationId)).waiting[0].matchId as string;
  const state = () => String(store.db.prepare("SELECT state FROM job_matches WHERE id=?").get(matchId)!.state);

  // The first listing's send is unconfirmed: it cannot be the one skipped, and nothing is recorded.
  // Only the attempt's state matters here, so its other references are left dangling for the test.
  store.db.exec("PRAGMA foreign_keys=OFF");
  store.db.prepare(`INSERT INTO application_attempts(id,application_id,idempotency_key,adapter_id,state,snapshot_id,resume_id,settings_revision,policy_id,manifest_json,preflight_at,created_at)
    VALUES('att-u',?,'k-u','fixture','unknown','s','r',1,'p','{}',?,?)`).run(first.applicationId, new Date().toISOString(), new Date().toISOString());
  store.db.exec("PRAGMA foreign_keys=ON");
  const refused = await app.inject({ method: "POST", url: `/api/work/${first.applicationId}/duplicates/${matchId}`, payload: { same: true } });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.json().error.code, "application_sent");
  assert.equal(state(), "open", "the question stays open");
  store.db.prepare("UPDATE application_attempts SET state='rejected' WHERE id='att-u'").run(); // settled: not a send

  // Skipped from the second listing's page, then taken back: the question is asked again.
  assert.equal((await app.inject({ method: "POST", url: `/api/work/${second.applicationId}/duplicates/${matchId}`, payload: { same: true } })).statusCode, 200);
  assert.equal(state(), "same");
  services.screening.requeue(second.jobId, store.current().revision);
  assert.equal(state(), "open");
  assert.ok((await work(first.applicationId)).waiting.some((entry: { matchId?: string }) => entry.matchId === matchId), "asked again on the other listing too");

  // Skipped again, then screened again by you through the API: the same reset applies.
  assert.equal((await app.inject({ method: "POST", url: `/api/work/${second.applicationId}/duplicates/${matchId}`, payload: { same: true } })).statusCode, 200);
  assert.equal(state(), "same");
  const screened = await app.inject({ method: "POST", url: `/api/jobs/${second.jobId}/screen` });
  assert.equal(screened.statusCode, 200, screened.body);
  assert.equal(JSON.parse(screened.body).decision, "eligible", "screened again by you: back in the queue");
  assert.equal(state(), "open", "a revived skipped listing re-opens the question");
  await app.close();
});

test("an application on a site without a form adapter is noted, and marked unique when listed nowhere else", async (t) => {
  const { adapterTodo, adapterTodoSummary } = await import("../src/adapter-todo.js");
  const { postings } = fixture(t);
  const only = postings.ingest(listing("https://jobs.smartrecruiters.com/Acme/744000166266279-site-reliability-engineer"));
  assert.deepEqual([adapterTodo(postings.db, only.jobId)?.site, adapterTodo(postings.db, only.jobId)?.unique], ["SmartRecruiters", true]);
  assert.deepEqual(adapterTodoSummary(postings.db), [{ site: "SmartRecruiters", applications: 1, unique: 1 }]);
  // The same posting embedded under a Greenhouse id too, or a possible duplicate elsewhere: not unique.
  const both = postings.ingest(listing("https://jobs.smartrecruiters.com/Beta/744000166266280-x", { company: "Beta", descriptionText: "Short." }));
  postings.db.prepare("INSERT INTO job_keys(key,job_id,created_at) VALUES('greenhouse:1',?,'now')").run(both.jobId);
  assert.equal(adapterTodo(postings.db, both.jobId)?.unique, false);
  const elsewhere = postings.ingest(listing("https://acme.example/careers/sre"));
  assert.equal(adapterTodo(postings.db, elsewhere.jobId), null, "no SmartRecruiters key: nothing to note");
  assert.equal(adapterTodo(postings.db, only.jobId)?.unique, false, "flagged as a possible duplicate of the other listing");
  assert.deepEqual(adapterTodoSummary(postings.db), [{ site: "SmartRecruiters", applications: 2, unique: 0 }]);
});
