import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { SettingsStore } from "../src/store.js";
import { Postings } from "../src/postings.js";
import { Sources } from "../src/sources.js";
import { SCHEMA_VERSION } from "../src/database.js";
import "../src/adapters/fixture.js";

test("version 19 rewrites the old end states: skipped becomes excluded or cancelled (with its reason), and a refused, unknown or failed send becomes an error", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-v19-")), file = path.join(dir, "v19.sqlite");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let store = new SettingsStore(file);
  const now = () => 1_800_000_000_000;
  new Sources(store.db, now).upsert({ id: "s1", adapterId: "fixture", sourceKey: "s1", config: { companyName: "Acme", boardId: "s1" }, enabled: true });
  const postings = new Postings(store.db, now);
  const ids: Record<string, { app: string; job: string }> = {};
  for (const name of ["screened-out", "by-you", "by-you-plain", "same-job", "refused", "unknown", "failed", "submitted"]) {
    const { jobId } = postings.ingest({ sourceId: "s1", adapterId: "fixture", externalId: name, company: "Acme", title: `Role ${name}`,
      originalUrl: `https://acme.example/${name}`, descriptionText: `Body ${name}`, provenance: "source" });
    ids[name] = { job: jobId, app: String(store.db.prepare("SELECT id FROM applications WHERE job_id=?").get(jobId)!["id"]) };
  }
  const db = store.db;
  db.exec("ALTER TABLE applications DROP COLUMN state_code; ALTER TABLE applications DROP COLUMN state_reason;");
  const set = (name: string, state: string, stage: string | null, block: string | null = null) =>
    db.prepare("UPDATE applications SET state=?, current_stage=?, block_reason=? WHERE id=?").run(state, stage, block, ids[name]!.app);
  const skippedBy = (name: string, detail: string) => db.prepare(`INSERT INTO screening_decisions(id,job_id,source_id,settings_revision,decision,score,reasons_json,actor,created_at)
    VALUES(?,?,NULL,(SELECT max(revision) FROM settings_revisions),'skipped',0,?,'operator','2027-01-01T00:00:00Z')`).run(randomUUID(), ids[name]!.job, JSON.stringify([{ detail }]));
  set("screened-out", "skipped", "screen", "Outside the US");
  set("by-you", "skipped", "skipped"); skippedBy("by-you", "Not interested");
  set("by-you-plain", "skipped", "skipped");
  set("same-job", "skipped", "skipped"); skippedBy("same-job", "Same job as Acme — Role refused");
  set("refused", "rejected", "submit");
  set("unknown", "submission_unknown", "submit");
  set("failed", "terminal_failure", "assemble", "The model gave up");
  set("submitted", "submitted", "submit");
  db.exec("PRAGMA user_version=18");
  store.close();
  store = new SettingsStore(file);
  try {
    assert.equal(store.db.prepare("PRAGMA user_version").get()!["user_version"], SCHEMA_VERSION);
    const row = (name: string) => ({ ...store.db.prepare("SELECT state, state_code, state_reason, block_reason FROM applications WHERE id=?").get(ids[name]!.app) });
    assert.deepEqual(row("screened-out"), { state: "excluded", state_code: "screening", state_reason: "Outside the US", block_reason: null });
    assert.deepEqual(row("by-you"), { state: "cancelled", state_code: "by_you", state_reason: "Cancelled by you: Not interested", block_reason: null });
    assert.deepEqual(row("by-you-plain"), { state: "cancelled", state_code: "by_you", state_reason: "Cancelled by you: Skipped", block_reason: null });
    assert.deepEqual(row("same-job"), { state: "cancelled", state_code: "duplicate", state_reason: "Same job as Acme — Role refused", block_reason: null });
    assert.deepEqual(row("refused"), { state: "error", state_code: "send_refused", state_reason: "The site refused the send", block_reason: null });
    assert.deepEqual(row("unknown"), { state: "error", state_code: "outcome_unknown", state_reason: "Outcome unknown: the send began but was never confirmed", block_reason: null });
    assert.deepEqual(row("failed"), { state: "error", state_code: "terminal_failure", state_reason: "The model gave up", block_reason: "The model gave up" });
    assert.deepEqual(row("submitted"), { state: "submitted", state_code: null, state_reason: null, block_reason: null });
  } finally { store.close(); }
});
