import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { SettingsStore } from "../src/store.js";
import { ArtifactStore } from "../src/artifacts.js";
import { Library } from "../src/library.js";
import { Postings } from "../src/postings.js";
import { Receipts, receiptKey } from "../src/receipts.js";
import { Records } from "../src/records.js";
import { healthOf, isReadOnly, readOnlyMarker } from "../src/health.js";

const NOW = 1_800_000_000_000;

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-records-"));
  const store = new SettingsStore(path.join(dir, "jobs.sqlite"));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const db = store.db;
  const artifacts = new ArtifactStore(db, dir);
  const postings = new Postings(db, artifacts, () => NOW);
  const library = new Library(db, () => NOW);
  const { jobId } = postings.ingest({ adapterId: "fixture", company: "Acme", title: "Engineer", originalUrl: "https://acme.example/1", descriptionText: "Body", provenance: "browser" });
  const snapshotId = postings.recordSnapshot({ jobId, purpose: "discovery", fetchedUrl: "u", finalUrl: "u", descriptionText: "Posting body",
    screenshot: Buffer.from("RIFF\u0000\u0000\u0000\u0000WEBPfixture"), captureVersion: "browser:1", capture: {}, completeness: "complete" }).snapshotId;
  const profile = library.addProfile({ profileId: "primary", data: { contact: { name: "Ada" }, facts: [], suggestions: [] } });
  const template = library.addTemplate({ templateId: "base", data: { name: "Base", sections: [{ id: "summary", title: "Summary", type: "facts", factKeys: ["summary"], optional: true }] } });
  const applicationId = String(db.prepare("SELECT id FROM applications WHERE job_id=?").get(jobId)!.id);

  // A stage run, its session and a tool call, exactly as the stage engine records them.
  const runId = randomUUID(), sessionId = randomUUID();
  db.prepare(`INSERT INTO stage_runs(id,application_id,stage,state,input_json,persona_id,persona_text,skills_json,instructions,harness,model,tools_json,permissions_json,revision_hashes_json,
    settings_revision,available_at,created_at,updated_at,finished_at,outcome_json)
    VALUES(?,?,'assemble','done','{}','resume-assembler','You are the resume assembler.','["bullet-selection"]','Tailor the resume.','claude','deepseek-v4.1-flash','["select_bullet"]','{"mode":"restricted"}','{"persona":"abc"}',?,?,?,?,?,'{"pass":"build"}')`)
    .run(runId, applicationId, store.current().revision, NOW, new Date(NOW).toISOString(), new Date(NOW).toISOString(), new Date(NOW + 1000).toISOString());
  db.prepare(`INSERT INTO agent_sessions(id,stage_run_id,sequence,provider,instance,external_id,token_hash,state,reason,created_at) VALUES(?,?,1,'switchboard','inst-1','sess-1',?,'closed','dispatch',?)`)
    .run(sessionId, runId, "h".repeat(64), new Date(NOW).toISOString());
  db.prepare("INSERT INTO tool_events(stage_run_id,session_id,sequence,tool_id,tool_version,request_json,result_json,state,occurred_at) VALUES(?,?,1,'select_bullet','1','{\"bulletId\":\"b1\"}','{\"ok\":true}','succeeded',?)").run(runId, sessionId, new Date(NOW).toISOString());

  // Both resume passes: the build, then the edit that links to it.
  const buildText = artifacts.put(Buffer.from("BUILD RESUME", "utf8"), "text/plain", "resume-text");
  const editText = artifacts.put(Buffer.from("EDITED RESUME", "utf8"), "text/plain", "resume-text");
  const insertResume = (id: string, phase: string, parent: string | null, hash: string) => db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_artifact_hash,pdf_artifact_hash,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?)`).run(id, snapshotId, profile.id, template.id, parent, runId, phase, '{"source":"profile"}', '["b1"]', phase === "edit" ? '{"tightened":true}' : '{}', hash, new Date(NOW).toISOString());
  insertResume("resume-build", "build", null, buildText.hash);
  insertResume("resume-edit", "edit", "resume-build", editText.hash);
  db.prepare("UPDATE applications SET selected_resume_id='resume-edit' WHERE id=?").run(applicationId);

  // An approved attempt with an observed receipt.
  const receipt = { hash: new Receipts(db).put("Confirmation REF-9") };
  const policyId = String(db.prepare("INSERT INTO source_policies(id,scope_key,revision,adapter_id,site_url,terms_url,reviewed_at,capabilities_json,restrictions_json,created_at) VALUES(?,?,1,'fixture-form','https://forms.example',NULL,NULL,'{\"prepare\":true,\"fill\":true,\"upload\":true,\"submit\":true}','{}',?) RETURNING id").get(randomUUID(), "fixture-form:forms.example", new Date(NOW).toISOString())!.id);
  const attemptId = randomUUID();
  const manifest = { manifestHash: "a".repeat(64), formUrl: "https://forms.example/apply", snapshotId, resumeTextHash: editText.hash, answers: { name: "Ada" } };
  db.prepare(`INSERT INTO application_attempts(id,application_id,idempotency_key,adapter_id,state,snapshot_id,resume_id,settings_revision,policy_id,manifest_json,preflight_at,send_started_at,finished_at,outcome_json,receipt_hash,created_at)
    VALUES(?,?,?,?, 'submitted',?,?,?,?,?,?,?,?,?,?,?)`).run(attemptId, applicationId, randomUUID(), "fixture-form", snapshotId, "resume-edit",
    store.current().revision, policyId, JSON.stringify(manifest), new Date(NOW).toISOString(), new Date(NOW).toISOString(), new Date(NOW + 5000).toISOString(),
    JSON.stringify({ outcome: "submitted", observedBy: "service", externalId: "REF-9" }), receiptKey(receipt.hash), new Date(NOW).toISOString());
  db.prepare(`INSERT INTO review_decisions(id,subject_type,subject_id,subject_version,decision,reason,before_json,after_json,settings_revision,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), "application-attempt", attemptId, "a".repeat(64), "approve", "reviewed", "{}", "{}", store.current().revision, new Date(NOW).toISOString());
  const records = new Records({ db, artifacts, now: () => NOW });
  return { dir, store, db, artifacts, library, records, applicationId, snapshotId, runId, attemptId, receipt, resumeText: editText, profile };
}

test("a record carries both resume passes, the persona, tool results, decisions and the receipt", (t) => {
  const f = fixture(t);
  const record = f.records.recordOf(f.applicationId);
  const resumes = record["resumes"] as Record<string, unknown>[];
  assert.deepEqual(resumes.map(resume => resume["phase"]), ["build", "edit"]);
  assert.equal(resumes.find(resume => resume["phase"] === "edit")!["text"], "EDITED RESUME");
  assert.equal((resumes.find(resume => resume["phase"] === "edit")!["parent"] as Record<string, unknown>)["phase"], "build", "the edit pass links to the build pass");
  const runs = record["stageRuns"] as Record<string, unknown>[];
  assert.equal(runs[0]!["persona_text"], "You are the resume assembler.");
  assert.deepEqual(runs[0]!["skills"], ["bullet-selection"]);
  assert.equal(runs[0]!["model"], "deepseek-v4.1-flash");
  assert.equal((record["toolEvents"] as unknown[]).length, 1);
  assert.equal((record["sessions"] as Record<string, unknown>[])[0]!["external_id"], "sess-1");
  assert.ok(!JSON.stringify(record).includes("h".repeat(64)), "session token hashes stay out of records");
  assert.deepEqual((record["stageHistory"] as Record<string, unknown>[]).map(row => row["stage"]), ["new", "captured"]);
  const attempts = record["attempts"] as Record<string, unknown>[];
  assert.equal(attempts[0]!["state"], "submitted");
  assert.equal((attempts[0]!["manifest"] as Record<string, unknown>)["formUrl"], "https://forms.example/apply");
  assert.equal(attempts[0]!["receiptText"], "Confirmation REF-9");
  assert.equal((record["decisions"] as Record<string, unknown>[])[0]!["decision"], "approve");
  assert.equal((record["snapshots"] as Record<string, unknown>[])[0]!["description_text"], "Posting body");
  assert.equal((record["screening"] as unknown[]).length >= 0, true);
});

test("an export reconstructs offline, and later profile changes cannot rewrite it", (t) => {
  const f = fixture(t);
  const first = f.records.exportApplication(f.applicationId, path.join(f.dir, "exports", "first"));
  assert.ok(first.manifest.artifacts.length >= 2, "the export includes both resume passes");
  const reconstructed = Records.reconstruct(first.directory);
  assert.equal(reconstructed.verifiedArtifacts, first.manifest.artifacts.length);
  // The posting screenshot comes out of the database as a verified .webp file, and the record
  // names it by its hex hash.
  const screenshotHash = (reconstructed.record["snapshots"] as Record<string, unknown>[])[0]!["screenshot_hash"];
  assert.match(String(screenshotHash), /^[0-9a-f]{64}$/);
  assert.deepEqual(first.manifest.screenshots.map(entry => entry.hash), [screenshotHash]);
  assert.equal(reconstructed.verifiedScreenshots, 1);
  fs.writeFileSync(path.join(first.directory, "screenshots", `${String(screenshotHash)}.webp`), "tampered");
  assert.throws(() => Records.reconstruct(first.directory), /Screenshot .* altered/);
  fs.writeFileSync(path.join(first.directory, "screenshots", `${String(screenshotHash)}.webp`), f.db.prepare("SELECT image FROM screenshots").get()!.image as Uint8Array);
  assert.equal(reconstructed.record["application"]!["id"], f.applicationId);

  // Editing the career library afterwards must not change the exported history.
  f.library.addProfile({ profileId: "primary", data: { contact: { name: "Ada Lovelace" }, facts: [], suggestions: [] } });
  const second = f.records.exportApplication(f.applicationId, path.join(f.dir, "exports", "second"));
  const before = f.records.recordOf(f.applicationId)["resumes"] as Record<string, unknown>[];
  const after = Records.reconstruct(second.directory).record["resumes"] as Record<string, unknown>[];
  assert.deepEqual(after.map(resume => resume["profile_revision_id"]), before.map(resume => resume["profile_revision_id"]));
  assert.notEqual(before[0]!["profile_revision_id"], String((f.db.prepare("SELECT id FROM profile_revisions ORDER BY revision DESC LIMIT 1").get() as Record<string, unknown>)["id"]), "the newer revision is not what history points at");

  // A tampered or missing artifact is detected, not silently accepted.
  const victim = first.manifest.artifacts[0]!.hash;
  fs.writeFileSync(path.join(first.directory, "artifacts", victim), "tampered");
  assert.throws(() => Records.reconstruct(first.directory), /missing, truncated or altered/);
  fs.rmSync(path.join(first.directory, "artifacts", victim));
  assert.throws(() => Records.reconstruct(first.directory), /ENOENT|no such file/);
});

test("an export refuses to produce an incomplete bundle", (t) => {
  const f = fixture(t);
  fs.rmSync(path.join(f.artifacts.directory, f.resumeText.hash));
  assert.throws(() => f.records.exportApplication(f.applicationId, path.join(f.dir, "exports", "broken")), /Export incomplete/);
  assert.equal(fs.existsSync(path.join(f.dir, "exports", "broken")), false, "no partial directory is left at the destination");
});

test("records retain failed runs, resume decisions, policies and nested artifact evidence", t => {
  const f = fixture(t);
  f.db.prepare(`INSERT INTO stage_runs SELECT 'failed-run',application_id,stage,parent_stage_run_id,'failed',input_json,persona_id,persona_text,skills_json,instructions,harness,model,
    tools_json,permissions_json,revision_hashes_json,settings_revision,NULL,NULL,NULL,?,available_at,dispatch_failures,auto_resumes,last_activity_at,created_at,updated_at,finished_at FROM stage_runs WHERE id=?`)
    .run(JSON.stringify({ diagnosticHash: f.artifacts.put(Buffer.from("tool-only evidence"), "text/plain", "tool-output").hash }), f.runId);
  f.db.prepare("INSERT INTO review_decisions SELECT 'resume-decision','resume-edit','resume-edit',subject_version,'deny',reason,before_json,after_json,settings_revision,created_at FROM review_decisions LIMIT 1").run();
  const artifact = f.artifacts.get(String(JSON.parse(String(f.db.prepare("SELECT outcome_json FROM stage_runs WHERE id='failed-run'").get()!.outcome_json)).diagnosticHash))!;
  const record = f.records.recordOf(f.applicationId);
  assert.ok((record.stageRuns as Record<string, unknown>[]).some(run => run.id === "failed-run"));
  assert.ok((record.decisions as Record<string, unknown>[]).some(row => row.id === "resume-decision"));
  assert.equal((record.attemptPolicies as unknown[]).length, 1);
  assert.equal((record.profileRevisions as Record<string, unknown>[])[0]!.id, f.profile.id);
  const exported = f.records.exportApplication(f.applicationId, path.join(f.dir, "full-export"));
  assert.ok(exported.manifest.artifacts.some(item => item.hash === artifact.hash));
  const manifestPath = path.join(exported.directory, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify({ ...exported.manifest, artifacts: [{ hash: "../../outside", sizeBytes: 1 }] }));
  assert.throws(() => Records.reconstruct(exported.directory), /Malformed artifact/);
});

test("health names missing artifacts, low disk, leftovers and a missing backup", (t) => {
  const f = fixture(t);
  const clean = healthOf(f.db, f.dir, { artifacts: f.artifacts, now: () => NOW });
  assert.equal(clean.status, "degraded", "no recorded backup is a named gap, not silence");
  assert.deepEqual(clean.problems.filter(problem => problem.severity === "error"), []);
  assert.ok(clean.problems.some(problem => problem.code === "backup_history_missing"));
  assert.equal(clean.retention.policy, "retain-all");
  assert.equal(clean.retention.pruned, 0);

  fs.rmSync(path.join(f.artifacts.directory, f.resumeText.hash));
  const broken = healthOf(f.db, f.dir, { artifacts: f.artifacts, now: () => NOW, minimumFreeBytes: Number.MAX_SAFE_INTEGER });
  assert.equal(broken.status, "failed");
  assert.ok(broken.problems.some(problem => problem.code === "artifact_missing"));
  assert.ok(broken.problems.some(problem => problem.code === "disk_low"));
  fs.writeFileSync(path.join(f.artifacts.directory, "f".repeat(64)), "orphan");
  assert.ok(healthOf(f.db, f.dir, { artifacts: f.artifacts, now: () => NOW }).problems.some(problem => problem.code === "artifact_unreferenced"));
});

test("a read-only marker is visible and creates a health note", (t) => {
  const f = fixture(t);
  assert.equal(isReadOnly(f.dir), false);
  fs.writeFileSync(readOnlyMarker(f.dir), JSON.stringify({ readOnly: true }));
  assert.equal(isReadOnly(f.dir), true);
  const report = healthOf(f.db, f.dir, { artifacts: f.artifacts, now: () => NOW });
  assert.equal(report.readOnly, true);
  assert.ok(report.problems.some(problem => problem.code === "read_only_archive"));
});
