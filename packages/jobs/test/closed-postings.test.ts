import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { SettingsStore } from "../src/store.js";
import { Postings } from "../src/postings.js";
import { Sources } from "../src/sources.js";
import { event } from "../src/events.js";
import { closedCheckDue, closedPostingCases } from "../src/closed-postings.js";
import "../src/adapters/fixture.js";

const T0 = Date.parse("2027-01-04T12:00:00Z");
const at = (hours: number) => new Date(T0 + hours * 3_600_000).toISOString();

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-closed-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const sources = new Sources(store.db, () => T0);
  for (const id of ["s1", "s2", "s3"]) sources.upsert({ id, adapterId: "fixture", sourceKey: id, config: { companyName: "Acme", boardId: id }, enabled: true });
  const postings = new Postings(store.db, () => T0);
  const db = store.db;
  /** A job listed on the given boards, last seen at the given hour. */
  const job = (name: string, boards: string[], lastSeenHour = 0, discoveredHour = 0) => {
    let jobId = "";
    for (const sourceId of boards) jobId = postings.ingest({ sourceId, adapterId: "fixture", externalId: name, company: "Acme", title: `Role ${name}`,
      originalUrl: `https://acme.example/${name}`, descriptionText: `Body of ${name}`, provenance: "source" }).jobId;
    db.prepare("UPDATE jobs SET last_seen_at=?, discovered_at=? WHERE id=?").run(at(lastSeenHour), at(discoveredHour), jobId);
    return { jobId, applicationId: String(db.prepare("SELECT id FROM applications WHERE job_id=?").get(jobId)!["id"]) };
  };
  const scan = (sourceId: string, hour: number, state = "completed") =>
    db.prepare("INSERT INTO search_runs(id,source_id,settings_revision,state,created_at) VALUES(?,?,(SELECT max(revision) FROM settings_revisions),?,?)")
      .run(randomUUID(), sourceId, state, at(hour));
  const closed = () => closedPostingCases(db).map(row => row.title).sort();
  return { db, job, scan, closed };
}

test("a job missing from the last two complete scans of every board it is on is closed; anything less closes nothing", (t) => {
  const { db, job, scan, closed } = fixture(t);
  const gone = job("gone", ["s1"]);
  job("still-listed", ["s1"], 7);           // seen after the second-newest scan of s1
  job("one-board-unsure", ["s1", "s2"]);    // s2 has had only one complete scan
  job("failed-scans", ["s3"]);              // s3's second scan failed: one complete scan only
  const sent = job("sent", ["s1"]);
  const offBoard = job("board-off", ["s1"]);
  scan("s1", 6); scan("s1", 8);
  scan("s2", 8);
  scan("s3", 6); scan("s3", 8, "failed");
  db.prepare("UPDATE applications SET state='submitted' WHERE id=?").run(sent.applicationId);
  db.prepare("UPDATE applications SET state='board_off' WHERE id=?").run(offBoard.applicationId);
  assert.deepEqual(closed(), ["Role gone"]);
  assert.equal(closedPostingCases(db)[0]!.applicationId, gone.applicationId);

  // Once s2 has had two complete scans that left it out, the job on both boards is closed too.
  scan("s2", 9);
  assert.deepEqual(closed(), ["Role gone", "Role one-board-unsure"]);
  // A cancelled case is already ended and is not closed again.
  db.prepare("UPDATE applications SET state='cancelled' WHERE id=?").run(gone.applicationId);
  assert.deepEqual(closed(), ["Role one-board-unsure"]);
});

test("a switched-off board does not hold a job open: only the boards still switched on decide", (t) => {
  const { db, job, scan, closed } = fixture(t);
  job("also-on-s2", ["s1", "s2"]);
  scan("s2", 1); scan("s2", 2);            // s2's last scans, before it was switched off
  db.prepare("UPDATE jobs SET last_seen_at=? WHERE id=(SELECT job_id FROM job_aliases WHERE external_id='also-on-s2' LIMIT 1)").run(at(4));
  db.prepare("UPDATE sources SET enabled=0 WHERE id='s2'").run();
  scan("s1", 6); scan("s1", 8);            // s1 left it out twice since it was last seen
  assert.deepEqual(closed(), ["Role also-on-s2"]);
  // With every board switched off, their last scans before that decide: s2's held it as listed.
  db.prepare("UPDATE sources SET enabled=0 WHERE id='s1'").run();
  assert.deepEqual(closed(), []);
  // A job whose only board was switched off after its last two scans missed it is still closed.
  job("gone-then-off", ["s3"]);
  scan("s3", 6); scan("s3", 8);
  db.prepare("UPDATE sources SET enabled=0 WHERE id='s3'").run();
  assert.deepEqual(closed(), ["Role gone-then-off"]);
});

test("the closed-postings check runs once a day, at the first tick after 4am local time", (t) => {
  const { db } = fixture(t);
  const local = (day: number, hour: number, minute = 0) => new Date(2027, 0, day, hour, minute).getTime();
  assert.equal(closedCheckDue(db, local(5, 3, 59)), false, "not before 4am");
  assert.equal(closedCheckDue(db, local(5, 4, 1)), true, "the first tick after 4am");
  event(db, "postings.closed_checked", "system", "closed-postings", { cancelled: 0 }, local(5, 4, 1));
  assert.equal(closedCheckDue(db, local(5, 23, 0)), false, "already ran today");
  assert.equal(closedCheckDue(db, local(6, 3, 0)), false, "not yet 4am the next day");
  assert.equal(closedCheckDue(db, local(6, 4, 30)), true, "the next day after 4am");
});
