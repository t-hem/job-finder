import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SettingsStore } from "../src/store.js";
import { AUTO_REASON, Reviews } from "../src/reviews.js";
import { Receipts, ResumeTexts } from "../src/texts.js";
import { buildServer } from "../src/server.js";

function fixture(t: TestContext) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"jobs-reviews-"));
  const store=new SettingsStore(path.join(dir,"jobs.sqlite"));
  let closed=false;
  const close=store.close.bind(store);
  store.close=()=>{if(!closed){closed=true;close();}};
  t.after(()=>{store.close();fs.rmSync(dir,{recursive:true,force:true});});
  const reviews=new Reviews(store.db);
  const input={subjectType:"resume",subjectId:"resume",subjectVersion:"one",title:"Review resume",detail:"Check facts",context:{text:"exact draft"},settingsRevision:1};
  return {dir,store,reviews,input};
}

test("reviews bind immutable inputs, reject repeats and do not dispatch approved work",t=>{
  const {store,reviews,input}=fixture(t);
  const id=reviews.open(input);assert.equal(reviews.open(input),id,"the same subject version is raised once");
  assert.throws(()=>store.db.prepare("UPDATE attention_items SET context_json='{}' WHERE id=?").run(id),/immutable/);
  assert.throws(()=>store.db.prepare("DELETE FROM attention_items").run(),/retain/);
  assert.throws(()=>reviews.decide(id,{expectedVersion:2,expectedSettingsRevision:1,decision:"approve",reason:"wrong version"}),/changed/);
  const result=reviews.decide(id,{expectedVersion:1,expectedSettingsRevision:1,decision:"approve",reason:"checked"});
  assert.equal(store.db.prepare("SELECT before_json FROM review_decisions WHERE id=?").get(result.decisionId)!["before_json"],JSON.stringify(input.context));
  assert.throws(()=>reviews.decide(id,{expectedVersion:1,expectedSettingsRevision:1,decision:"deny",reason:"duplicate"}),/changed/);
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM review_decisions").get()!["n"],1);
  // An automatic approval is a decision like any other, with its own reason, and no item.
  reviews.approveAutomatically({applicationId:"nowhere",subjectType:"resume",subjectId:"other",subjectVersion:"one",context:{},settingsRevision:1});
  assert.equal(store.db.prepare("SELECT reason FROM review_decisions WHERE subject_id='other'").get()!["reason"],AUTO_REASON);
});

test("a handoff or an unconfirmed send cannot be approved or denied: it stays open for you to do",t=>{
  const {store,reviews,input}=fixture(t);
  for(const subjectType of ["application-handoff","submission-reconcile"]){
    const id=reviews.open({...input,subjectType,subjectId:`app-${subjectType}`});
    for(const decision of ["approve","deny"] as const)
      assert.throws(()=>reviews.decide(id,{expectedVersion:1,expectedSettingsRevision:1,decision,reason:"lazy pass"}),(error:unknown)=>(error as {code?:string}).code==="not_a_decision");
    assert.equal(store.db.prepare("SELECT state FROM attention_items WHERE id=?").get(id)!["state"],"open");
  }
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM review_decisions").get()!["n"],0);
});

test("a newer subject version supersedes the open one, stale clients refresh, and failed audit rolls back",t=>{
  const {store,reviews,input}=fixture(t);
  const old=reviews.open(input),current=reviews.open({...input,subjectVersion:"two"});
  assert.equal(store.db.prepare("SELECT state FROM attention_items WHERE id=?").get(old)!["state"],"superseded");
  const decision={expectedVersion:1,expectedSettingsRevision:1,decision:"request_changes" as const,reason:"revise"};
  assert.throws(()=>reviews.decide(old,decision),/changed/);
  store.db.exec("CREATE TRIGGER reject_decision_event BEFORE INSERT ON events WHEN NEW.kind='review.decided' BEGIN SELECT RAISE(ABORT,'audit failure'); END");
  assert.throws(()=>reviews.decide(current,decision),/audit failure/);
  assert.equal(store.db.prepare("SELECT state FROM attention_items WHERE id=?").get(current)!["state"],"open");
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM review_decisions").get()!["n"],0);
  store.db.exec("DROP TRIGGER reject_decision_event");
  store.update(1,store.current().value);
  assert.throws(()=>reviews.decide(current,decision),/changed/,"a client that has not seen the new settings must refresh");
  // An item opened under older settings is still decidable once the client has refreshed.
  const decided=reviews.decide(current,{...decision,expectedSettingsRevision:2});
  assert.equal(store.db.prepare("SELECT settings_revision FROM review_decisions WHERE id=?").get(decided.decisionId)!["settings_revision"],2);
  assert.equal(store.db.prepare("SELECT settings_revision FROM attention_items WHERE id=?").get(current)!["settings_revision"],1);
});

test("dashboard APIs authenticate, validate decisions and download stored texts inertly",async t=>{
  const {dir,store,reviews,input}=fixture(t);
  const resumeHash=new ResumeTexts(store.db).put('<script>alert(1)</script>');
  const receiptHash=new Receipts(store.db).put('Reference ABC');
  const id=reviews.open(input);
  const app=buildServer({port:7780,token:"test",allowedOrigins:[]},store,dir);
  const headers={authorization:"Bearer test"};
  for(const url of ["/api/dashboard","/api/diagnostics",`/api/reviews/${id}`,"/api/work","/api/stats",`/api/resume-texts/${resumeHash}`,`/api/receipts/${receiptHash}`]){
    assert.equal((await app.inject({url,headers:{host:"rebound.example:7780"}})).statusCode,403);
    assert.equal((await app.inject({url,headers})).statusCode,200);
  }
  const download=await app.inject({url:`/api/resume-texts/${resumeHash}`,headers});
  assert.match(download.headers["content-type"]!,/text\/plain/);
  assert.equal(download.headers["x-content-type-options"],"nosniff");
  assert.match(String(download.headers["content-disposition"]),/attachment/);
  assert.equal(download.body,'<script>alert(1)</script>');
  assert.equal((await app.inject({url:`/api/reviews/${id}/decision`,method:"POST",headers,payload:{decision:"approve"}})).statusCode,400);
  const payload={expectedVersion:1,expectedSettingsRevision:1,decision:"deny",reason:"not ready"};
  assert.equal((await app.inject({url:`/api/reviews/${id}/decision`,method:"POST",headers,payload})).statusCode,200);
  assert.equal((await app.inject({url:`/api/reviews/${id}/decision`,method:"POST",headers,payload})).statusCode,409);
  const dashboard=(await app.inject({url:"/api/dashboard",headers})).json();
  assert.equal(dashboard.attention.length,0);assert.equal(dashboard.decisions[0].attention_id,id);
  for(const route of ["jobs","applications","reviews","stages","work"]){
    assert.equal((await app.inject({url:`/api/${route}/missing`,headers})).statusCode,404);
  }
  await app.close();
});
