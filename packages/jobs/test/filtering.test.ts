import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Postings } from "../src/postings.js";
import { Sources } from "../src/sources.js";
import { Screening } from "../src/screening.js";
import { classifyFamily, extractSalaryText, hasFilters, normalizeLocation, normalizeSalary, screenJob, type Filters } from "../src/filtering.js";
import "../src/adapters/fixture.js";

test("location and salary normalize without inventing values or converting currency", () => {
  assert.deepEqual(normalizeLocation(""), { known: false, value: null });
  assert.deepEqual(normalizeLocation("N/A"), { known: false, value: null });
  assert.deepEqual(normalizeLocation("Austin, TX"), { known: true, value: "Austin, TX" });

  const annual = normalizeSalary("$120,000 - $150,000 a year");
  assert.deepEqual([annual.known, annual.currency, annual.period, annual.min, annual.max], [true, "USD", "year", 120000, 150000]);
  const hourly = normalizeSalary("£50k per annum");
  assert.deepEqual([hourly.currency, hourly.min, hourly.period], ["GBP", 50000, "year"]);
  const noCurrency = normalizeSalary("120,000 - 150,000");
  assert.equal(noCurrency.known, false, "an amount without a currency is not claimed as normalized");
  const mixed = normalizeSalary("$100,000 or €90,000");
  assert.equal(mixed.known, false, "two currencies are ambiguous, never converted");
  const bare = normalizeSalary("$70,000");
  assert.deepEqual([bare.known, bare.currency, bare.period], [true, "USD", null]);
  assert.equal(normalizeSalary("").known, false);

  assert.equal(extractSalaryText("We offer $95,000 - $130,000 per year plus equity."), "$95,000 - $130,000 per year");
  assert.equal(extractSalaryText("No compensation details here."), null);
});

test("keywords and locations match whole terms, not fragments of longer words", () => {
  const screen = (descriptionText: string, filters: { keywords?: string[]; locations?: string[] }, location = "Remote") =>
    screenJob({ title: "Software Engineer", descriptionText, location, filters });
  assert.equal(screen("We build in JavaScript.", { keywords: ["java"] }).decision, "excluded");
  assert.equal(screen("An international team.", { keywords: ["intern"] }).decision, "excluded");
  assert.equal(screen("Java and Spring services.", { keywords: ["java"] }).decision, "eligible");
  assert.equal(screen("Modern C++ and .NET.", { keywords: ["c++", ".net"] }).reasons.find(reason => reason.code === "keywords_matched")!.detail, "Matched: c++, .net");
  assert.equal(screen("Body", { locations: ["NY"] }, "Sunnyvale, CA").decision, "excluded");
  assert.equal(screen("Body", { locations: ["NY"] }, "New York, NY").decision, "eligible");
});

test("role families classify technical roles and leave ambiguous ones unset", () => {
  assert.equal(classifyFamily("Help Desk Technician", ""), "support");
  assert.equal(classifyFamily("Site Reliability Engineer", ""), "cloud");
  assert.equal(classifyFamily("Salesforce Administrator", ""), "enterprise-apps");
  assert.equal(classifyFamily("Sales Representative", "quota carrying"), null);
  assert.equal(classifyFamily("Happiness Officer", "make people smile"), null);
});

test("screening distinguishes a mismatch from an unstated field and explains itself", () => {
  const eligible = screenJob({ title: "Cloud Engineer", descriptionText: "Kubernetes and AWS", location: "Remote", filters: { keywords: ["kubernetes"], remote: true } });
  assert.equal(eligible.decision, "eligible");
  assert.ok(eligible.reasons.some(reason => reason.code === "keywords_matched"));

  const mismatch = screenJob({ title: "Cloud Engineer", descriptionText: "Kubernetes and AWS", location: "Remote", filters: { keywords: ["salesforce"] } });
  assert.equal(mismatch.decision, "excluded");
  assert.ok(mismatch.reasons.some(reason => reason.code === "keywords_mismatch"));

  const unknown = screenJob({ title: "Cloud Engineer", descriptionText: "", location: null, filters: { keywords: ["kubernetes"] } });
  assert.equal(unknown.decision, "needs_review", "an empty posting is not a keyword mismatch");
  assert.ok(unknown.reasons.some(reason => reason.code === "keywords_unknown"));

  const unknownLocation = screenJob({ title: "Cloud Engineer", descriptionText: "Kubernetes", location: null, filters: { locations: ["Austin"] } });
  assert.equal(unknownLocation.decision, "needs_review");
  const knownLocation = screenJob({ title: "Cloud Engineer", descriptionText: "Kubernetes", location: "Denver", filters: { locations: ["Austin"] } });
  assert.equal(knownLocation.decision, "excluded");

  const ambiguousRole = screenJob({ title: "Happiness Officer", descriptionText: "Smile", location: "Remote", filters: {} });
  assert.equal(ambiguousRole.decision, "needs_review");
});

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-filtering-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const postings = new Postings(store.db, () => 1_800_000_000_000);
  const sources = new Sources(store.db, () => 1_800_000_000_000);
  sources.upsert({ id: "acme", adapterId: "fixture", sourceKey: "acme", enabled: true,
    config: { companyName: "Acme", boardId: "acme", filters: { keywords: ["kubernetes"], locations: ["Remote"] } } });
  const { jobId } = postings.ingest({ sourceId: "acme", adapterId: "fixture", externalId: "1", company: "Acme", title: "Sales Representative",
    originalUrl: "https://acme.example/1", descriptionText: "Quota carrying role", provenance: "source" });
  const screening = new Screening(store.db, () => 1_800_000_000_000);
  return { store, screening, jobId };
}

test("screening decisions persist, drive application state, and are immutable", (t) => {
  const { store, screening, jobId } = fixture(t);
  // As discovery does it: evaluate the posting text it just captured.
  const result = screening.evaluate({ title: "Sales Representative", descriptionText: "Quota carrying role", location: null,
    filters: { keywords: ["kubernetes"], locations: ["Remote"] } });
  assert.equal(result.decision, "excluded");
  screening.record({ jobId, sourceId: "acme", settingsRevision: 1, actor: "filter", ...result });
  const row = screening.latest(jobId)!;
  assert.equal(row.actor, "filter");
  assert.ok(row.reasons.some(reason => reason.code === "keywords_mismatch"));
  assert.equal(store.db.prepare("SELECT state FROM applications WHERE job_id=?").get(jobId)!.state, "excluded");
  assert.throws(() => store.db.prepare("UPDATE screening_decisions SET decision='eligible'").run(), /immutable/);
  assert.throws(() => store.db.prepare("DELETE FROM screening_decisions").run(), /immutable/);
  // Re-screening without a capture uses the text the source listed, as discovery did.
  assert.equal(screening.screenStored(jobId, { settingsRevision: 1 }).decision, "excluded");
});

test("operator skip and requeue are audited and reversible", (t) => {
  const { store, screening, jobId } = fixture(t);
  assert.throws(() => screening.skip(jobId, "   ", 1), /reason is required/);
  screening.skip(jobId, "wrong seniority", 1);
  assert.equal(screening.latest(jobId)!.decision, "skipped");
  assert.equal(screening.latest(jobId)!.actor, "operator");
  assert.equal(store.db.prepare("SELECT state FROM applications WHERE job_id=?").get(jobId)!.state, "cancelled");
  screening.requeue(jobId, 1);
  assert.equal(screening.latest(jobId)!.decision, "eligible");
  assert.equal(store.db.prepare("SELECT state FROM applications WHERE job_id=?").get(jobId)!.state, "screened");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='screening.decided'").get()!.n, 2, "every decision is an audit event");
  assert.equal(screening.list().length, 2);
});

test("title filters keep boilerplate out: a title must name the role, and excluded words exclude", () => {
  const filters = { keywords: ["ai"], titleKeywords: ["engineer", "developer"], excludeTitleKeywords: ["manager", "sales"] };
  const body = "We use AI to make hiring efficient.";
  assert.equal(screenJob({ title: "Associate General Counsel", descriptionText: body, location: "Remote - US", filters }).decision, "excluded");
  const manager = screenJob({ title: "Engineering Manager, Ads", descriptionText: body, location: "Remote - US", filters });
  assert.equal(manager.decision, "excluded");
  assert.ok(manager.reasons.some(reason => reason.code === "title_excluded" && /manager/.test(reason.detail)));
  const engineer = screenJob({ title: "Senior Machine Learning Engineer", descriptionText: body, location: "Remote - US", filters });
  assert.notEqual(engineer.decision, "excluded");
  assert.ok(engineer.reasons.some(reason => reason.code === "title_matched"));
});

test("re-screening a source applies its new filters to the listed text and leaves your own skips alone", (t) => {
  const { store, screening } = fixture(t);
  const postings = new Postings(store.db, () => 1_800_000_000_000);
  const sources = new Sources(store.db, () => 1_800_000_000_000);
  const loose = { keywords: ["python"] };
  sources.upsert({ id: "board", adapterId: "fixture", sourceKey: "board", enabled: true, config: { companyName: "Board", boardId: "board", filters: loose } });
  const add = (n: number, title: string) => {
    const { jobId } = postings.ingest({ sourceId: "board", adapterId: "fixture", externalId: String(n), company: "Board", title, originalUrl: `https://board.example/${n}`,
      descriptionText: "We use Python everywhere.", descriptionHtml: "<p>We use Python everywhere.</p>", provenance: "source" });
    screening.record({ jobId, sourceId: "board", settingsRevision: 1, actor: "filter", ...screening.evaluate({ title, descriptionText: "We use Python everywhere.", location: null, filters: loose }) });
    return jobId;
  };
  const counsel = add(1, "Associate General Counsel"), engineer = add(2, "Backend Engineer"), mine = add(3, "Platform Engineer");
  screening.skip(mine, "Not for me", 1);
  sources.upsert({ id: "board", adapterId: "fixture", sourceKey: "board", config: { companyName: "Board", boardId: "board", filters: { ...loose, titleKeywords: ["engineer"] } } });
  assert.deepEqual(screening.rescreenSource("board", 1), { screened: 2, eligible: 1, excluded: 1, needsReview: 0 });
  const state = (jobId: string) => store.db.prepare("SELECT state FROM applications WHERE job_id=?").get(jobId)!.state;
  assert.equal(state(counsel), "excluded");
  assert.notEqual(state(engineer), "excluded");
  assert.ok(!screening.latest(engineer)!.reasons.some(reason => reason.code === "keywords_unknown"), "the listed description is screened, not treated as missing");
  assert.equal(screening.latest(mine)!.actor, "operator", "your skip is not redone");
});

test("a source restating a job's place updates it; the job keeps its own source's word", (t) => {
  const { store } = fixture(t);
  const postings = new Postings(store.db, () => 1_800_000_000_000);
  const base = { sourceId: "acme", adapterId: "fixture", externalId: "9", company: "Acme", title: "Backend Engineer", originalUrl: "https://acme.example/9", descriptionText: "x", provenance: "source" as const };
  const { jobId } = postings.ingest({ ...base, location: "New York" });
  postings.ingest({ ...base, location: "New York, Remote, United States" });
  assert.equal(store.db.prepare("SELECT location FROM jobs WHERE id=?").get(jobId)!.location, "New York, Remote, United States");
});

test("a posting retitled on its own board takes the new title; another site's title for it does not", (t) => {
  const { store } = fixture(t);
  const postings = new Postings(store.db, () => 1_800_000_000_000);
  const base = { sourceId: "acme", adapterId: "fixture", externalId: "9", company: "Acme", title: "Backend Engineer", originalUrl: "https://acme.example/9", descriptionText: "x", provenance: "source" as const };
  const { jobId } = postings.ingest(base);
  const job = () => store.db.prepare("SELECT title, match_key FROM jobs WHERE id=?").get(jobId)!;
  const keyBefore = job().match_key;
  postings.ingest({ ...base, title: "Senior Backend Engineer" });
  assert.equal(job().title, "Senior Backend Engineer");
  assert.notEqual(job().match_key, keyBefore, "the duplicate-matching key follows the title");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='posting.retitled' AND subject_id=?").get(jobId)!.n, 1);
  postings.ingest({ ...base, title: "Senior Backend Engineer" });
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM events WHERE kind='posting.retitled' AND subject_id=?").get(jobId)!.n, 1, "an unchanged title records nothing");
  const { sourceId: _source, externalId: _external, ...elsewhere } = base;
  postings.ingest({ ...elsewhere, adapterId: "manual", provenance: "browser", title: "Engineer (Backend) - Acme" });
  assert.equal(job().title, "Senior Backend Engineer", "another source's listing is not the authority");
});

test("another configured board listing the job is not its authority; a retitle onto another listing's title asks whether they are one job", (t) => {
  const { store } = fixture(t);
  const sources = new Sources(store.db, () => 1_800_000_000_000);
  sources.upsert({ id: "board", adapterId: "fixture", sourceKey: "board", enabled: true, config: { companyName: "Acme", boardId: "board" } });
  const postings = new Postings(store.db, () => 1_800_000_000_000);
  const base = { sourceId: "acme", adapterId: "fixture", externalId: "9", company: "Acme", title: "Backend Engineer", originalUrl: "https://acme.example/9", descriptionText: "x", provenance: "source" as const };
  const { jobId } = postings.ingest({ ...base, location: "New York" });
  const job = () => store.db.prepare("SELECT title, location FROM jobs WHERE id=?").get(jobId)!;
  const mirror = { ...base, sourceId: "board", externalId: "b-9", title: "Backend Engineer (via Board)", location: "Anywhere" };
  postings.ingest(mirror); postings.ingest(mirror);
  assert.equal(job().title, "Backend Engineer", "a second board's title, even on its second poll, changes nothing");
  assert.equal(job().location, "New York", "nor its place");
  // Another listing already holds the new title: the retitle puts the pair to you.
  const { jobId: other } = postings.ingest({ adapterId: "manual", company: "Acme", title: "Senior Backend Engineer", originalUrl: "https://elsewhere.example/1", descriptionText: "", provenance: "browser" });
  postings.ingest({ ...base, title: "Senior Backend Engineer" });
  const pairs = () => store.db.prepare("SELECT count(*) AS n FROM job_matches WHERE (job_id=? AND other_job_id=?) OR (job_id=? AND other_job_id=?)").get(jobId, other, other, jobId)!.n;
  assert.equal(pairs(), 1);
  postings.ingest({ ...base, title: "Backend Engineer" }); postings.ingest({ ...base, title: "Senior Backend Engineer" });
  assert.equal(pairs(), 1, "a pair already asked is not asked again");
});

test("the first board keeps its authority when it reposts the job under a new id; a retitle's duplicate check uses the job's stored place", (t) => {
  const { store } = fixture(t);
  const postings = new Postings(store.db, () => 1_800_000_000_000);
  const base = { sourceId: "acme", adapterId: "fixture", externalId: "9", company: "Acme", title: "Backend Engineer", originalUrl: "https://acme.example/9", descriptionText: "Build and run the payment services that move money for our customers, in TypeScript and Go, with on-call duties shared across the whole team.", provenance: "source" as const };
  const { jobId } = postings.ingest({ ...base, location: "New York" });
  postings.ingest({ ...base, externalId: "10", title: "Principal Engineer" });
  assert.equal(store.db.prepare("SELECT title FROM jobs WHERE id=?").get(jobId)!.title, "Principal Engineer", "a repost by the same board is still its listing");
  // Berlin's opening of the next title: a retitle onto it from a poll with no place stays apart.
  const { jobId: berlin } = postings.ingest({ adapterId: "manual", company: "Acme", title: "Staff Engineer", location: "Berlin", originalUrl: "https://elsewhere.example/2", descriptionText: base.descriptionText, provenance: "browser" });
  postings.ingest({ ...base, externalId: "10", title: "Staff Engineer" });
  const asked = (a: string, b: string) => store.db.prepare("SELECT count(*) AS n FROM job_matches WHERE job_id IN (?,?) AND other_job_id IN (?,?)").get(a, b, a, b)!.n;
  assert.equal(asked(jobId, berlin), 0, "New York and Berlin are two openings");
  // The same text in the same city is asked: only the place kept Berlin apart.
  const { jobId: twin } = postings.ingest({ adapterId: "manual", company: "Acme", title: "Lead Engineer", location: "New York", originalUrl: "https://elsewhere.example/3", descriptionText: base.descriptionText, provenance: "browser" });
  postings.ingest({ ...base, externalId: "10", title: "Lead Engineer" });
  assert.equal(asked(jobId, twin), 1, "a New York twin is put to you");
  assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='job_aliases_job'").get(), "a job's listings are indexed by job");
});

test("remote is decided by the place; the description counts only when it says the role is remote", () => {
  const filters = { remote: true };
  const screen = (location: string | null, descriptionText: string) => screenJob({ title: "Software Engineer", descriptionText, location, filters }).decision;
  assert.equal(screen("Costa Mesa, California, United States", "Work on remote sensing with remote teams."), "excluded");
  assert.equal(screen("New York", "This role is remote within the US."), "eligible");
  assert.equal(screen("San Francisco, Remote, United States", ""), "eligible");
  assert.equal(screen(null, "Our remote teams collaborate."), "needs_review");
  assert.equal(screen(null, "Nothing about where."), "needs_review");
});

test("countries are read from how boards write places; an unknown country is a review, a foreign one a mismatch", () => {
  const filters = { countries: ["US", "CA"] as ("US" | "CA")[] };
  const screen = (location: string | null) => screenJob({ title: "Pega Developer", descriptionText: "Pega", location, filters }).decision;
  for (const place of ["Washington, DC", "Austin, TX", "Annapolis Junction, Maryland", "Toronto, ON, CAN", "Remote - US", "Home Based - Americas", "Vancouver", "London / New York"])
    assert.notEqual(screen(place), "excluded", place);
  for (const place of ["London, United Kingdom", "Berlin", "Valencia, Spain", "Remote or hybrid in Lisbon"]) assert.equal(screen(place), "excluded", place);
  assert.equal(screen("Remote"), "needs_review");
  assert.equal(screen(null), "needs_review");
});

test("a Greenhouse place that only names the arrangement gets the posting's offices", async () => {
  const { placeWithOffices } = await import("../src/adapters/greenhouse.js");
  assert.equal(placeWithOffices("Hybrid", [{ name: "Austin, TX" }, { name: "Toronto, Canada" }]), "Hybrid: Austin, TX / Toronto, Canada");
  assert.equal(placeWithOffices("Seattle, WA", [{ name: "Seattle" }]), "Seattle, WA");
  assert.equal(placeWithOffices("Hybrid", []), "Hybrid");
  assert.equal(screenJob({ title: "Software Engineer", descriptionText: "x", location: "Hybrid", filters: { countries: ["US"] } }).decision, "needs_review");
});

test("\"CA\" after a comma is Canada only when the rest of the place is plainly Canadian", async () => {
  const { countriesIn } = await import("../src/countries.js");
  const read = (place: string) => [...countriesIn(place)].sort().join("+");
  assert.deepEqual(["Toronto, ON, CA", "Montréal, QC, CA", "Toronto, CA", "Rocklin, CA", "San Francisco, CA", "Ontario, CA", "Remote, CA"].map(read),
    ["CA", "CA", "CA", "US", "US", "CA+US", "US"]);
});

test("re-screening never judges a posting by a partial capture's cut-off text", (t) => {
  const { store, screening } = fixture(t);
  const postings = new Postings(store.db, () => 1_800_000_000_000);
  const { jobId } = postings.ingest({ sourceId: "acme", adapterId: "fixture", externalId: "2", company: "Acme", title: "Platform Engineer", location: "Remote",
    originalUrl: "https://acme.example/2", descriptionText: "Run our Kubernetes platform", provenance: "source" });
  // A lazy-loaded page captured before its description arrived.
  postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Platform Engineer\nLoading…",
    captureVersion: "1", capture: {}, completeness: "partial" });
  assert.equal(screening.screenStored(jobId, { settingsRevision: 1 }).decision, "eligible", "the source's listing is used, not the partial text");
  postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Platform Engineer\nSell our product",
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPbytes"), captureVersion: "1", capture: {}, completeness: "complete" });
  assert.equal(screening.screenStored(jobId, { settingsRevision: 1 }).decision, "excluded", "a complete capture is what counts");
});


test("a title exclusion saved without keywords is no filter, never a crash", () => {
  // Sources store their config as given: discovery and the board finder must not throw on it.
  const malformed = { excludeTitleUnless: { unlessMentioned: ["pega"] } } as unknown as Filters;
  assert.equal(hasFilters(malformed), false);
  assert.equal(hasFilters({ ...malformed, remote: true } as Filters), true);
});
