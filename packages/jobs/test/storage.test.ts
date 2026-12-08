import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { SettingsStore } from '../src/store.js';
import { ArtifactStore } from '../src/artifacts.js';
import { SchedulerLock } from '../src/lease.js';
import { createBackup, restoreBackup } from '../src/backup.js';
import { defaultSettings } from '../src/settings.js';

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-storage-'));
  const file = path.join(root, 'jobs.sqlite');
  const store = new SettingsStore(file);
  t.after(() => { store.close(); fs.rmSync(root, { recursive:true, force:true }); });
  return {root,file,store,lock:new SchedulerLock(store.db),artifacts:new ArtifactStore(store.db,root)};
}
function enable(store:SettingsStore) { const s=store.current(); return store.update(s.revision,{...s.value,enabled:true,paused:false}).revision; }
function preRelease(file:string,version:number) {
  const db=new DatabaseSync(file);
  db.exec(`CREATE TABLE settings_revisions(revision INTEGER PRIMARY KEY AUTOINCREMENT,created_at TEXT NOT NULL,actor TEXT NOT NULL,value_json TEXT NOT NULL); PRAGMA user_version=${version}`);
  db.close();
}
test('a new database gets the whole schema; pre-release layouts are refused untouched', t => {
  const {root,store}=fixture(t);
  assert.equal(store.db.prepare("PRAGMA user_version").get()!.user_version,8);
  assert.equal(store.current().revision,1);
  assert.throws(()=>store.db.exec("UPDATE settings_revisions SET actor='changed'"),/immutable/);
  for(const version of [1,7]){
    const old=path.join(root,`v${version}.sqlite`);preRelease(old,version);
    assert.throws(()=>new SettingsStore(old),/pre-release layout/);
    const db=new DatabaseSync(old);
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version,version,'nothing was changed');
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='stage_runs'").get(),undefined);
    db.close();
  }
});
test('foreign keys, deduplication, immutable evidence, and complete preflight constraints', t => {
  const {store}=fixture(t); const db=store.db;
  assert.throws(()=>db.exec("INSERT INTO screening_decisions VALUES('d','missing-job',NULL,1,'eligible',0,'[]','test','now')"),/FOREIGN KEY/);
  db.exec("INSERT INTO jobs VALUES('job','https://example.test','dedup','Company','Role',NULL,'{}','now','now')");
  assert.throws(()=>db.exec("INSERT INTO jobs VALUES('other','https://example.test','dedup','Company','Role',NULL,'{}','now','now')"),/UNIQUE/);
  assert.throws(()=>db.exec("INSERT INTO job_snapshots VALUES('snap','job','application_preflight','now','url','url','description',NULL,'hash','1','{}','complete',NULL)"),/CHECK/);
  db.exec("INSERT INTO job_snapshots VALUES('snap','job','discovery','now','url','url','description',NULL,'hash','1','{}','partial',NULL)");
  assert.throws(()=>db.exec("DELETE FROM job_snapshots"),/immutable/);
});
test('artifacts verify bytes, deduplicate, retain failed-write evidence, and block corrupt references', t => {
  const {store,artifacts}=fixture(t);
  const a=artifacts.put(Buffer.from('original'),'text/plain','description');
  assert.equal(artifacts.put(Buffer.from('original'),'text/plain','another use').hash,a.hash);
  assert.equal(artifacts.read(a.hash).toString(),'original');
  assert.throws(()=>store.db.exec('DELETE FROM artifacts'),/immutable/);
  store.db.exec("CREATE TRIGGER reject_artifact BEFORE INSERT ON artifacts BEGIN SELECT RAISE(ABORT,'injected failure'); END");
  assert.throws(()=>artifacts.put(Buffer.from('orphan'),'text/plain','test'),/injected failure/);
  assert.equal(artifacts.inspect().unreferencedFiles.length,1);
  fs.writeFileSync(path.join(artifacts.directory,a.hash),'tampered');
  assert.throws(()=>artifacts.read(a.hash),/integrity/);
  assert.equal(artifacts.inspect().artifactErrors[0]?.code,'artifact_corrupt');
  fs.unlinkSync(path.join(artifacts.directory,a.hash));
  assert.equal(artifacts.inspect().artifactErrors[0]?.code,'artifact_missing');
});
for(const boundary of ['flushed','published']) test(`SIGKILL after artifact ${boundary} never commits a dangling reference`,t=>{
  const {file,root,store,artifacts}=fixture(t);
  const child=spawnSync(process.execPath,['--import','tsx','test/fixtures/storage-child.ts','crash',file,root,boundary],{cwd:path.resolve(import.meta.dirname,'..'),encoding:'utf8'});
  assert.equal(child.signal,'SIGKILL',child.stderr);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM artifacts').get()!.n,0);
  const report=artifacts.inspect();
  assert.equal(report.stagingFiles.length,1);
  assert.equal(report.unreferencedFiles.length,boundary==='published'?1:0);
  assert.deepEqual(report.sqlite,['ok']);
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
test('consistent backup roundtrip verifies artifacts and restores disabled with every session revoked',async t=>{
  const {root,store,artifacts}=fixture(t);enable(store);
  const a=artifacts.put(Buffer.from('exact resume PDF bytes'),'application/pdf','resume');
  const archive=path.join(root,'archive'), restored=path.join(root,'restored');
  await createBackup(store.db,root,archive);
  restoreBackup(archive,restored);
  const copy=new SettingsStore(path.join(restored,'jobs.sqlite'));
  try {
    assert.equal(copy.current().value.enabled,false);assert.equal(copy.current().value.paused,true);
    assert.equal(new ArtifactStore(copy.db,restored).read(a.hash).toString(),'exact resume PDF bytes');
    assert.equal(copy.db.prepare("SELECT count(*) AS n FROM agent_sessions WHERE state IN('requested','open')").get()!.n,0);
    assert.equal(copy.db.prepare('SELECT count(*) AS n FROM scheduler_lock').get()!.n,0);
  } finally {copy.close();}
  assert.equal(store.current().value.enabled,true);
  assert.throws(()=>restoreBackup(archive,restored),/nonexistent/);
  await assert.rejects(createBackup(store.db,root,archive),/already exists/);
  fs.writeFileSync(path.join(archive,'artifacts',a.hash),'corruption');
  assert.throws(()=>restoreBackup(archive,path.join(root,'bad')),/integrity/);
  assert.equal(fs.existsSync(path.join(root,'bad')),false);
});
for(const boundary of ['uncommitted','committed']) test(`SIGKILL with ${boundary} artifact transaction preserves file-before-reference ordering`,t=>{
  const {file,root,store,artifacts}=fixture(t);
  const child=spawnSync(process.execPath,['--import','tsx','test/fixtures/storage-child.ts','transaction',file,root,boundary],{cwd:path.resolve(import.meta.dirname,'..'),encoding:'utf8'});
  assert.equal(child.signal,'SIGKILL',child.stderr);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM artifacts').get()!.n,boundary==='committed'?1:0);
  const report=artifacts.inspect();assert.deepEqual(report.artifactErrors,[]);
  assert.equal(report.unreferencedFiles.length,boundary==='committed'?0:1);
});
