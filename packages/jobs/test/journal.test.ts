import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { captureJournal, logProblem, logFailure, REPEAT_MS } from "../src/journal.js";
import { event } from "../src/events.js";
import { journalExchange } from "../src/services.js";

function capture(): string[] { const lines: string[] = []; captureJournal(line => lines.push(line)); return lines; }

test("a problem is one line at journald priority, with its details as JSON and secrets redacted", t => {
  t.after(() => captureJournal(null));
  const lines = capture();
  logProblem("error", "switchboard", "Refused", { response: 'token jrt_abc123XYZ and {"password":"hunter2"}' });
  logProblem("warning", "stage.resend", "Replacing the agent");
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^<3>ERROR job-finder \[switchboard\] Refused \{/);
  assert.ok(!lines[0]!.includes("jrt_abc123XYZ") && !lines[0]!.includes("hunter2"));
  assert.match(lines[1]!, /^<4>WARNING job-finder \[stage.resend\]/);
});

test("the same problem repeating is written once per window, then says how many were held back", t => {
  t.after(() => captureJournal(null));
  const lines = capture();
  for (let i = 0; i < 5; i++) logProblem("error", "worker", "Tick failed", {}, undefined, 1000 + i);
  assert.equal(lines.length, 1);
  logProblem("error", "worker", "Tick failed", {}, undefined, 1000 + REPEAT_MS);
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /"repeatedSinceLastLine":4/);
});

test("logFailure names the thrown error", t => {
  t.after(() => captureJournal(null));
  const lines = capture();
  logFailure("discovery", "Discovery failed", new Error("boom"));
  assert.match(lines[0]!, /\[discovery\] Discovery failed: boom/);
});

test("problem events are journaled with the job's company and title (a no-adapter prepare as a warning); ordinary events are not", t => {
  t.after(() => captureJournal(null));
  const lines = capture();
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE events(id INTEGER PRIMARY KEY, occurred_at TEXT, kind TEXT, subject_type TEXT, subject_id TEXT, payload_json TEXT);
    CREATE TABLE jobs(id TEXT, company TEXT, title TEXT); CREATE TABLE applications(id TEXT, job_id TEXT);
    INSERT INTO jobs VALUES('j1','Acme','Engineer'); INSERT INTO applications VALUES('a1','j1');`);
  event(db, "application.submitted", "application", "a1", {});
  event(db, "application.send_failed", "application", "a1", { code: "form_invalid", detail: "Email is required" });
  event(db, "application.prepare_failed", "application", "a1", { code: "adapter_unknown", error: "No application adapter handles careers.example.com; name one (manual hands it to you)" });
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^<3>ERROR .*A send failed .* — Acme, Engineer: Email is required/);
  assert.match(lines[1]!, /^<4>WARNING .*Preparing an application failed — Acme, Engineer: No application adapter handles careers\.example\.com/);
  assert.equal(Number((db.prepare("SELECT count(*) AS n FROM events").get() as { n: number }).n), 3);
  // The same warning for another application is held (counted on the next line), an error is not.
  db.exec("INSERT INTO jobs VALUES('j2','Beta','Dev'); INSERT INTO applications VALUES('a2','j2');");
  event(db, "application.prepare_failed", "application", "a2", { code: "adapter_unknown", error: "No application adapter handles careers.example.com; name one (manual hands it to you)" });
  event(db, "application.send_failed", "application", "a2", { code: "form_invalid", detail: "Email is required" });
  assert.equal(lines.length, 3);
  assert.match(lines[2]!, /^<3>ERROR .*— Beta, Dev: Email is required/);
});

test("Switchboard exchanges: unreachable and 5xx are errors, 4xx warnings, a cleanup 404 nothing", t => {
  t.after(() => captureJournal(null));
  const lines = capture();
  const base = { url: "", requestBody: null, responseText: "", startedAt: 0, durationMs: 5 };
  journalExchange("switchboard", "local", { ...base, method: "POST", status: 503, error: null, responseText: '{"reason":"no worker"}' }, "/tasks", null);
  journalExchange("switchboard", "local", { ...base, method: "POST", status: null, error: "ECONNREFUSED" }, "/tasks/x", null);
  journalExchange("switchboard", "local", { ...base, method: "POST", status: 400, error: null }, "/tasks/y", null);
  journalExchange("switchboard", "local", { ...base, method: "DELETE", status: 404, error: null }, "/sessions/abc", null);
  journalExchange("switchboard", "local", { ...base, method: "GET", status: 200, error: null }, "/task-receipts/abc", null);
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /^<3>ERROR .*POST \/tasks answered 503/);
  assert.match(lines[1]!, /^<3>ERROR .*could not be reached \(ECONNREFUSED\)/);
  assert.match(lines[2]!, /^<4>WARNING .*answered 400/);
});

test("a problem event recorded in a transaction is journaled when it commits, and never when it rolls back", async t => {
  t.after(() => captureJournal(null));
  const { transaction } = await import("../src/database.js");
  const lines = capture();
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE events(id INTEGER PRIMARY KEY, occurred_at TEXT, kind TEXT, subject_type TEXT, subject_id TEXT, payload_json TEXT)");
  assert.throws(() => transaction(db, () => {
    event(db, "discovery.failed", "source", "rolled-back", { error: "timeout" });
    throw new Error("the work failed after the event");
  }));
  assert.equal(lines.length, 0, "a rolled-back event is never journaled");
  assert.equal(db.prepare("SELECT count(*) AS n FROM events").get()!["n"], 0);
  transaction(db, () => {
    event(db, "discovery.failed", "source", "kept", { error: "timeout" });
    assert.equal(lines.length, 0, "not before the commit");
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /Reading a job source failed/);
  event(db, "discovery.failed", "source", "outside", { error: "refused" });
  assert.equal(lines.length, 2, "outside a transaction it is written at once");
});

test("when SQLite has already rolled a transaction back by itself, its events stay unjournaled and the original error is reported", async t => {
  t.after(() => captureJournal(null));
  const { transaction } = await import("../src/database.js");
  const lines = capture();
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE events(id INTEGER PRIMARY KEY, occurred_at TEXT, kind TEXT, subject_type TEXT, subject_id TEXT, payload_json TEXT)");
  assert.throws(() => transaction(db, () => {
    event(db, "discovery.failed", "source", "auto-rolled-back", { error: "timeout" });
    db.exec("ROLLBACK"); // as SQLite does on a full disk or an I/O error
    throw new Error("disk full");
  }), /disk full/);
  assert.equal(db.isTransaction, false);
  transaction(db, () => { event(db, "discovery.failed", "source", "later", { error: "refused" }); });
  assert.equal(lines.length, 1, "only the later, committed event is journaled");
  assert.match(lines[0]!, /later/);
});
