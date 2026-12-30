import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { Postings } from "../src/postings.js";
import { Sources } from "../src/sources.js";
import { estimateSalary } from "../src/salary.js";
import "../src/adapters/fixture.js";

const NOW = () => 1_800_000_000_000;
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-salary-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  new Sources(store.db, NOW).upsert({ id: "s1", adapterId: "fixture", sourceKey: "s1", config: { companyName: "Acme", boardId: "s1" }, enabled: true });
  const postings = new Postings(store.db, NOW);
  let n = 0;
  /** A posting with the given title and pay text; returns its application id. */
  const posting = (title: string, pay: string, company = `Co ${++n}`) => {
    const { jobId } = postings.ingest({ sourceId: "s1", adapterId: "fixture", externalId: `p${++n}`, company, title, originalUrl: `https://acme.example/p${n}`,
      descriptionText: `About the role. ${pay}`, provenance: "source" });
    return String(store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(jobId)!["id"]);
  };
  return { db: store.db, posting };
}

test("a salary estimate uses postings of the same level and kind, and widens to any engineering kind (never another level) when there are few", (t) => {
  const { db, posting } = fixture(t);
  const target = posting("Senior AI Engineer", "No pay stated.");
  // Two senior AI postings with pay: too few, so the pool widens to senior engineering of any kind.
  posting("Senior AI Engineer", "Pay range: $180,000 - $220,000");
  posting("Senior Machine Learning Engineer", "Pay range: $160,000 - $200,000");
  posting("Senior Software Engineer", "Pay range: $140,000 - $160,000");
  // Hourly pay counts at 2,080 hours a year: $70-$80/hr is $156,000.
  posting("Senior Backend Engineer", "The pay range for this position is $70.00 - $80.00/hr.");
  // Another level is never mixed in, however many there are.
  for (let i = 0; i < 6; i++) posting("Software Engineer Intern", "Pay range: $40,000 - $50,000");
  const estimate = estimateSalary(db, target, NOW)!;
  assert.equal(estimate.level, "senior");
  assert.equal(estimate.widened, true);
  assert.match(estimate.basis, /only \d+ ai at this level/);
  assert.equal(estimate.count, 4, "the four senior postings, no interns");
  assert.ok(estimate.examples.every(row => /^Senior/.test(row.title)));
  // Annual midpoints 150k, 156k, 180k, 200k: the median is 168k.
  assert.equal(estimate.median, 168_000);
  assert.equal(estimate.suggestion, 168_000);
  assert.equal(estimate.stated, null);
});

test("with five or more of the same kind and level the pool is not widened, and a posting's own pay is the suggestion", (t) => {
  const { db, posting } = fixture(t);
  for (let i = 0; i < 5; i++) posting("Senior AI Engineer", `Pay range: $${200 + i * 10},000 - $${240 + i * 10},000`);
  posting("Senior Software Engineer", "Pay range: $100,000 - $110,000");
  const target = posting("Senior AI Engineer", "Pay range: $190,000 - $210,000");
  const estimate = estimateSalary(db, target, NOW)!;
  assert.equal(estimate.widened, false);
  assert.equal(estimate.count, 5, "the software posting stays out");
  assert.equal(estimate.median, 240_000);
  assert.equal(estimate.suggestion, 200_000, "the posting's own stated pay");
  assert.equal(estimate.stated?.low, 190_000);
});
