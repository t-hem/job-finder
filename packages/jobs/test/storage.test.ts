import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { SettingsStore } from '../src/store.js';
import { SCHEMA_VERSION } from '../src/database.js';
import { ResumeTexts } from '../src/texts.js';
import { inspectDatabase } from '../src/health.js';
import { SchedulerLock } from '../src/lease.js';
import { createBackup, restoreBackup } from '../src/backup.js';
import { defaultSettings } from '../src/settings.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-storage-'));
  const file = path.join(root, 'jobs.sqlite');
  const store = new SettingsStore(file);
  t.after(() => { store.close(); fs.rmSync(root, { recursive:true, force:true }); });
  return {root,file,store,lock:new SchedulerLock(store.db)};
}
function enable(store:SettingsStore) { const s=store.current(); return store.update(s.revision,{...s.value,enabled:true,paused:false}).revision; }
function preRelease(file:string,version:number) {
  const db=new DatabaseSync(file);
  db.exec(`CREATE TABLE settings_revisions(revision INTEGER PRIMARY KEY AUTOINCREMENT,created_at TEXT NOT NULL,actor TEXT NOT NULL,value_json TEXT NOT NULL); PRAGMA user_version=${version}`);
  db.close();
}
test('a new database gets the whole schema; pre-release layouts are refused untouched', t => {
  const {root,store}=fixture(t);
  assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version,SCHEMA_VERSION);
  assert.equal(store.current().revision,1);
  assert.throws(()=>store.db.exec("UPDATE settings_revisions SET actor='changed'"),/immutable/);
  for(const version of [1,8]){
    const old=path.join(root,`v${version}.sqlite`);preRelease(old,version);
    assert.throws(()=>new SettingsStore(old),/pre-release layout/);
    const db=new DatabaseSync(old);
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version,version,'nothing was changed');
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='stage_runs'").get(),undefined);
    db.close();
  }
});
test("version 9 upgrades in place and keeps its settings", t=>{
  const {root}=fixture(t),file=path.join(root,"upgrade.sqlite");
  let store=new SettingsStore(file);
  const before=store.current();
  store.db.exec("DROP TABLE questions; DROP TABLE stage_submissions; PRAGMA user_version=9");
  store.close();store=new SettingsStore(file);
  try{assert.deepEqual(store.current(),before);assert.equal(store.db.prepare("SELECT count(*) AS n FROM stage_submissions").get()!.n,0);}finally{store.close();}
});
test("both version 10 layouts upgrade without rebuilding the existing table", t=>{
  const {root}=fixture(t);
  for(const existing of ["questions","stage_submissions"]){
    const file=path.join(root,existing+".sqlite");
    const old=new SettingsStore(file);
    const missing=existing==="questions"?"stage_submissions":"questions";
    // A marker index also proves that the original table survived the upgrade intact.
    old.db.exec(`CREATE INDEX migration_marker ON ${existing}(${existing==="questions"?"question":"retry_at"});
      DROP TABLE ${missing}; PRAGMA user_version=10`);
    old.close();
    const upgraded=new SettingsStore(file);
    try {
      assert.equal(upgraded.db.prepare("PRAGMA user_version").get()!.user_version,SCHEMA_VERSION);
      for(const name of [existing,missing,"migration_marker"]){
        assert.ok(upgraded.db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name));
      }
    } finally {upgraded.close();}
  }
});
test("version 12 upgrades to stage prompts: the persona columns are renamed and an old persona directory setting is dropped", t=>{
  const {root}=fixture(t),file=path.join(root,"v12.sqlite");
  let store=new SettingsStore(file);
  const current=store.current();
  // A version 12 database: questions without a scope, stage runs with persona columns, and a
  // settings revision that still names a persona directory.
  store.db.exec(`DROP TABLE scoped_answers; ALTER TABLE questions DROP COLUMN scope;
    ALTER TABLE stage_runs RENAME COLUMN prompt_id TO persona_id; ALTER TABLE stage_runs RENAME COLUMN prompt_text TO persona_text; PRAGMA user_version=12`);
  store.db.prepare("INSERT INTO settings_revisions(created_at,actor,value_json) VALUES(?,?,?)").run(new Date().toISOString(),"operator",
    JSON.stringify({...current.value,personaDirectory:"/home/someone/.switchboard/personas"}));
  store.close();store=new SettingsStore(file);
  try{
    assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version,SCHEMA_VERSION);
    const columns=(store.db.prepare("SELECT name FROM pragma_table_info('stage_runs')").all() as {name:string}[]).map(row=>row.name);
    assert.ok(columns.includes("prompt_id")&&columns.includes("prompt_text")&&!columns.includes("persona_id"));
    assert.ok(store.db.prepare("SELECT 1 FROM pragma_table_info('questions') WHERE name='scope'").get());
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='scoped_answers'").get());
    assert.equal("personaDirectory" in store.current().value,false);
    // The immutability trigger follows the renamed column.
    assert.match(String(store.db.prepare("SELECT sql FROM sqlite_master WHERE name='stage_input_immutable'").get()!.sql),/prompt_id,prompt_text/);
  }finally{store.close();}
});
test("version 13 upgrades to job matching: existing jobs get their posting keys and match keys", t=>{
  const {root}=fixture(t),file=path.join(root,"v13.sqlite");
  let store=new SettingsStore(file);
  const time=new Date().toISOString();
  store.db.prepare(`INSERT INTO jobs(id,canonical_url,dedup_key,company,title,location,normalized_json,discovered_at,last_seen_at)
    VALUES('j1','https://job-boards.greenhouse.io/acme/jobs/123','https://job-boards.greenhouse.io/acme/jobs/123','Acme, Inc.','Site Reliability Engineer (Remote)',NULL,'{}',?,?)`).run(time,time);
  store.db.exec(`DROP TABLE job_matches; DROP TABLE job_keys; DROP INDEX jobs_match_key; ALTER TABLE jobs DROP COLUMN match_key; PRAGMA user_version=13`);
  store.close();store=new SettingsStore(file);
  try{
    assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version,SCHEMA_VERSION);
    assert.deepEqual(store.db.prepare("SELECT key,job_id FROM job_keys").all().map(row=>({...row})),[{key:"greenhouse:123",job_id:"j1"}]);
    assert.equal(store.db.prepare("SELECT match_key FROM jobs WHERE id='j1'").get()!.match_key,"acme|site reliability engineer");
  }finally{store.close();}
});
test('foreign keys, deduplication, immutable evidence, and complete preflight constraints', t => {
  const {store}=fixture(t); const db=store.db;
  assert.throws(()=>db.exec("INSERT INTO screening_decisions VALUES('d','missing-job',NULL,1,'eligible',0,'[]','test','now')"),/FOREIGN KEY/);
  db.exec("INSERT INTO jobs VALUES('job','https://example.test','dedup','Company','Role',NULL,'{}','now','now',NULL)");
  assert.throws(()=>db.exec("INSERT INTO jobs VALUES('other','https://example.test','dedup','Company','Role',NULL,'{}','now','now',NULL)"),/UNIQUE/);
  assert.throws(()=>db.exec("INSERT INTO job_snapshots VALUES('snap','job','application_preflight','now','url','url','description',NULL,'hash','1','{}','complete',NULL)"),/CHECK/);
  db.exec("INSERT INTO job_snapshots VALUES('snap','job','discovery','now','url','url','description',NULL,'hash','1','{}','partial',NULL)");
  assert.throws(()=>db.exec("DELETE FROM job_snapshots"),/immutable/);
});
test('stored texts deduplicate, cannot be changed, and inspection names a row that no longer matches its hash', t => {
  const {store}=fixture(t);
  const texts=new ResumeTexts(store.db);
  const hash=texts.put('original');
  assert.equal(texts.put('original'),hash);
  assert.equal(texts.read(hash),'original');
  assert.throws(()=>store.db.exec('DELETE FROM resume_texts'),/immutable/);
  assert.throws(()=>store.db.exec("UPDATE resume_texts SET text='tampered'"),/immutable/);
  assert.deepEqual(inspectDatabase(store.db).hashErrors,[]);
  // Only by removing the guard can a row be altered; reads and inspection then refuse it.
  store.db.exec('DROP TRIGGER resume_texts_immutable_update');
  store.db.exec("UPDATE resume_texts SET text='tampered'");
  assert.throws(()=>texts.read(hash),/does not match its hash/);
  assert.deepEqual(inspectDatabase(store.db).hashErrors,[{table:'resume_texts',hash}]);
});
test('scheduler ownership is exclusive, expires, and never revives an old generation',t=>{
  const {lock}=fixture(t);
  const first=lock.acquire('first',100,1000)!;
  assert.equal(lock.acquire('second',100,1001),null);
  const second=lock.acquire('second',1000,1101)!;
  assert.ok(second.generation>first.generation);
  assert.throws(()=>lock.renew(first,100,1102),/expired or changed/);
  lock.release(second,1103);
  const third=lock.acquire('first',100,1104)!;
  assert.throws(()=>lock.assert(first,1105),/expired or changed/,'a released generation stays dead');
  assert.equal(third.generation,second.generation+1);
});
test('independent processes compete for a single scheduler',async t=>{
  const {file}=fixture(t);
  const run=(owner:string)=>new Promise<{acquired:boolean}>((resolve,reject)=>{
    const child=spawn(process.execPath,['--import','tsx','test/fixtures/storage-child.ts','claim',file,owner],{cwd:path.resolve(import.meta.dirname,'..')});
    let out='',err='';child.stdout.on('data',data=>out+=data);child.stderr.on('data',data=>err+=data);child.on('error',reject);
    child.on('exit',code=>{if(code!==0)reject(new Error(err));else resolve(JSON.parse(out));});
  });
  const results=await Promise.all([run('a'),run('b'),run('c')]);
  assert.equal(results.filter(r=>r.acquired).length,1);
});
test('consistent backup roundtrip verifies the database and restores disabled with every session revoked',async t=>{
  const {root,store}=fixture(t);enable(store);
  const hash=new ResumeTexts(store.db).put('exact resume text');
  const archive=path.join(root,'archive'), restored=path.join(root,'restored');
  await createBackup(store.db,root,archive);
  restoreBackup(archive,restored);
  const copy=new SettingsStore(path.join(restored,'jobs.sqlite'));
  try {
    assert.equal(copy.current().value.enabled,false);assert.equal(copy.current().value.paused,true);
    assert.equal(new ResumeTexts(copy.db).read(hash),'exact resume text');
    assert.deepEqual(fs.readdirSync(restored).filter(name=>!/-(wal|shm)$/.test(name)),['jobs.sqlite'],'the database is the whole archive');
    assert.equal(copy.db.prepare("SELECT count(*) AS n FROM agent_sessions WHERE state IN('requested','open')").get()!.n,0);
    assert.equal(copy.db.prepare('SELECT count(*) AS n FROM scheduler_lock').get()!.n,0);
  } finally {copy.close();}
  assert.equal(store.current().value.enabled,true);
  assert.throws(()=>restoreBackup(archive,restored),/nonexistent/);
  await assert.rejects(createBackup(store.db,root,archive),/already exists/);
  fs.appendFileSync(path.join(archive,'jobs.sqlite'),'corruption');
  assert.throws(()=>restoreBackup(archive,path.join(root,'bad')),/corrupt/);
  assert.equal(fs.existsSync(path.join(root,'bad')),false);
});
test("version 14 upgrades to job priorities: applications gain an empty priority", t=>{
  const {root}=fixture(t),file=path.join(root,"v14.sqlite");
  let store=new SettingsStore(file);
  store.db.exec(`ALTER TABLE applications DROP COLUMN priority; ALTER TABLE applications DROP COLUMN priority_json; PRAGMA user_version=14`);
  store.close();store=new SettingsStore(file);
  try{
    assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version,SCHEMA_VERSION);
    assert.deepEqual(store.db.prepare("SELECT name FROM pragma_table_info('applications') WHERE name LIKE 'priority%' ORDER BY name").all().map(row=>row.name),["priority","priority_json"]);
  }finally{store.close();}
});

test("a version 22 database gains the index of a job's listings by job", (t) => {
  const {root}=fixture(t),file=path.join(root,"v22.sqlite");
  let store=new SettingsStore(file);
  store.db.exec("DROP INDEX job_aliases_job; PRAGMA user_version=22");
  store.close();store=new SettingsStore(file);
  try{
    assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version,SCHEMA_VERSION);
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='job_aliases_job'").get());
  }finally{store.close();}
});
