import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Postings } from "../src/postings.js";
import { Screening } from "../src/screening.js";
import { priorityOf, rebalance } from "../src/priority.js";
import { screenJob } from "../src/filtering.js";

test("Pega first, then Python, Java or databases, then the rest; junior to senior ahead of staff and principal", () => {
  const pega = priorityOf("Pega Lead System Architect", "Design Pega case types and integrations.");
  const stack = priorityOf("Senior Software Engineer", "Python services on PostgreSQL.");
  const other = priorityOf("Software Engineer", "Build delightful things in Go.");
  const principal = priorityOf("Principal Software Engineer", "Python services on PostgreSQL.");
  assert.equal(pega.focus, "pega");
  assert.ok(priorityOf("Pega Developer", "Pega.").score > priorityOf("App Developer", "Power Platform, Pega or ServiceNow.").score, "a Pega title outranks a passing mention");
  assert.notEqual(pega.level, "staff", "a Pega system architect title is the role, not a seniority step");
  assert.equal(stack.focus, "stack");
  assert.equal(other.focus, "other");
  assert.ok(pega.score > stack.score && stack.score > other.score);
  assert.ok(stack.score > principal.score, "the same stack at principal level ranks lower");
  assert.equal(priorityOf("Software Engineer II", "JavaScript only.").focus, "other", "JavaScript is not Java");
  assert.equal(priorityOf("Associate Engineer", "").level, "junior");
  assert.equal(priorityOf("Member of Technical Staff, Inference", "").level, "mid");
  assert.equal(priorityOf("Senior / Staff Product Engineer", "").level, "senior");
});

test("architect titles are excluded unless the posting mentions Pega", () => {
  const filters = { excludeTitleUnless: { keywords: ["architect"], unlessMentioned: ["pega"] } };
  assert.equal(screenJob({ title: "Solutions Architect", descriptionText: "Cloud migrations.", location: "Remote", filters }).decision, "excluded");
  assert.notEqual(screenJob({ title: "Senior System Architect", descriptionText: "Pega 8.x, CSSA certified.", location: "Remote", filters }).decision, "excluded");
});

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-priority-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const now = () => 1_800_000_000_000;
  const postings = new Postings(store.db, now), screening = new Screening(store.db, now);
  let n = 0;
  const add = (company: string, title: string, text: string) => {
    const { jobId, applicationId } = postings.ingest({ adapterId: "fixture", company, title, originalUrl: `https://${company.toLowerCase()}.example/${++n}`,
      descriptionText: text, descriptionHtml: `<p>${text}</p>`, provenance: "source" });
    screening.record({ jobId, settingsRevision: 1, actor: "filter", decision: "eligible", score: 1, reasons: [] });
    return { jobId, applicationId };
  };
  const state = (id: string) => String(store.db.prepare("SELECT state FROM applications WHERE id=?").get(id)!["state"]);
  return { store, screening, add, state, now };
}

test("per company only the best are queued; the rest are held and move up when a place frees", (t) => {
  const { store, screening, add, state, now } = fixture(t);
  const pega = add("Acme", "Pega Developer", "Pega and Java.");
  const python = add("Acme", "Software Engineer", "Python and SQL.");
  const plain = add("Acme", "Principal Engineer", "Go.");
  const elsewhere = add("Initech", "Principal Engineer", "Go.");
  assert.deepEqual(rebalance(store.db, 2, now), { queued: 3, held: 1, promoted: 0, demoted: 1 });
  assert.equal(state(pega.applicationId), "screened");
  assert.equal(state(python.applicationId), "screened");
  assert.equal(state(plain.applicationId), "held");
  assert.equal(state(elsewhere.applicationId), "screened", "each company has its own limit");

  // Work started on one counts against the limit; skipping another frees a place.
  store.db.prepare("UPDATE applications SET state='review_required' WHERE id=?").run(pega.applicationId);
  rebalance(store.db, 2, now);
  assert.equal(state(plain.applicationId), "held");
  screening.skip(python.jobId, "Not for me", 1);
  assert.equal(rebalance(store.db, 2, now).promoted, 1);
  assert.equal(state(plain.applicationId), "screened");
});

test("a staffing firm has its own, higher limit", (t) => {
  const { store, add, state, now } = fixture(t);
  const time = new Date(now()).toISOString();
  store.db.prepare(`INSERT INTO sources(id,adapter_id,source_key,config_json,enabled,created_at,updated_at) VALUES('s-staffing','staffing','teksystems','{}',0,?,?)`).run(time, time);
  const firm = [1, 2, 3, 4].map(() => add("TEKsystems", "Software Engineer", "Python."));
  // One of the firm's jobs came from the staffing source; the firm's other jobs share its limit.
  store.db.prepare("INSERT INTO job_aliases(id,job_id,source_id,external_id,original_url,discovered_at) VALUES('al-1',?,'s-staffing','JP-1','https://example.test/JP-1',?)").run(firm[0]!.jobId, time);
  const company = [1, 2, 3].map(() => add("Acme", "Software Engineer", "Python."));
  assert.deepEqual(rebalance(store.db, 2, now, 3), { queued: 5, held: 2, promoted: 0, demoted: 2 });
  assert.deepEqual(firm.map(job => state(job.applicationId)), ["screened", "screened", "screened", "held"]);
  assert.deepEqual(company.map(job => state(job.applicationId)), ["screened", "screened", "held"]);
});
