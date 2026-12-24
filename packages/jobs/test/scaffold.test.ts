import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { buildServer } from "../src/server.js";
import { SettingsStore } from "../src/store.js";
import { assertRuntime } from "../src/config.js";
import { createSpawner, SwitchboardSpawner, type AgentSpawner } from "../src/adapters/spawner.js";

const token="test-jobs-token-never-for-host";
const headers={authorization:`Bearer ${token}`};
test("diagnostics reuse a timestamped snapshot until its TTL expires",async(t)=>{
 let now=1_800_000_000_000;
 t.mock.method(Date,"now",()=>now);
 await fixture(async(app)=>{
  assert.equal((await app.inject({url:"/api/diagnostics",headers:{host:"rebound.example"}})).statusCode,403);
  const first=(await app.inject({url:"/api/diagnostics",headers})).json();
  now+=59_999;
  assert.deepEqual((await app.inject({url:"/api/diagnostics",headers})).json(),first);
  now++;
  const next=(await app.inject({url:"/api/diagnostics",headers})).json();
  assert.notEqual(next.checkedAt,first.checkedAt);
 });
});
async function fixture(run:(app:ReturnType<typeof buildServer>,dir:string)=>Promise<void>){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"jobs-scaffold-"));
 const app=buildServer({port:7780,token,allowedOrigins:["https://jobs.example.test"]},new SettingsStore(path.join(dir,"jobs.sqlite")),dir);
 try{await run(app,dir);}finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
}
test("access needs no token: loopback names, or a configured host carrying a Tailscale login",async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"jobs-access-"));
 const app=buildServer({port:7780,token,allowedOrigins:[],allowedHosts:["box.tailnet.ts.net"],tailscaleLogins:["me@example.com"]},new SettingsStore(path.join(dir,"jobs.sqlite")),dir);
 try{
  const status=async(headers:Record<string,string>,url="/api/settings")=>(await app.inject({url,headers})).statusCode;
  for(const host of ["127.0.0.1:7780","localhost:7780","[::1]:7780","localhost"])assert.equal(await status({host}),200,host);
  // DNS rebinding: a page's own domain pointed at this machine is refused, on every route.
  for(const url of ["/api/settings","/","/mcp","/health"])assert.equal(await status({host:"rebound.example:7780"},url),403,url);
  assert.equal(await status({host:"box.tailnet.ts.net:8445"}),403,"through tailscale serve the login must be present");
  assert.equal(await status({host:"box.tailnet.ts.net:8445","tailscale-user-login":"someone@else.com"}),403,"and listed");
  assert.equal(await status({host:"box.tailnet.ts.net:8445","tailscale-user-login":"Me@Example.com"}),200);
  assert.equal(await status({host:"other.tailnet.ts.net:8445","tailscale-user-login":"me@example.com"}),403,"only configured hosts");
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});
test("standalone settings are versioned, durable and fail closed",async()=>fixture(async(app,dir)=>{
 assert.equal((await app.inject({url:"/health"})).statusCode,200);
 const initial=(await app.inject({url:"/api/settings",headers})).json();
 assert.equal(initial.value.enabled,false);assert.equal(initial.value.paused,true);
 assert.deepEqual(initial.value.reviews, { resume: "auto", application: "required" });
 for(const mutate of [(s:Record<string,unknown>)=>{s["enabled"]="yes";},(s:Record<string,unknown>)=>{s["secret"]="never accept";},(s:Record<string,unknown>)=>{s["schemaVersion"]=2;}]){
  const value=structuredClone(initial.value);mutate(value);
  const result=await app.inject({method:"PUT",url:"/api/settings",headers,payload:{expectedRevision:1,value}});
  assert.equal(result.statusCode,400);assert.ok(result.json().error.fields.length);
  assert.equal((await app.inject({url:"/api/settings",headers})).json().revision,1);
 }
 const next={...initial.value,enabled:true,paused:false};
 const saved=await app.inject({method:"PUT",url:"/api/settings",headers,payload:{expectedRevision:1,value:next}});
 assert.equal(saved.statusCode,200);assert.equal(saved.json().revision,2);
 assert.equal((await app.inject({method:"PUT",url:"/api/settings",headers,payload:{expectedRevision:1,value:initial.value}})).statusCode,409);
 const status=(await app.inject({url:"/api/status",headers})).json();
 // Enabling jobs makes discovery available; with no enabled source there is nothing due.
 assert.equal(status.scheduler.state,"idle");assert.equal(status.scheduler.dispatchAvailable,true);
 assert.deepEqual(status.scheduler.dueSources,[]);
 assert.equal(status.capabilities.agents,true);
 // Reopen with another connection: no host process or settings cache is required.
 const reopened=new SettingsStore(path.join(dir,"jobs.sqlite"));
 assert.deepEqual(reopened.current().value,next);reopened.close();
}));
test("origins are explicit and credentials never appear in settings/status",async()=>fixture(async(app)=>{
 assert.equal((await app.inject({url:"/api/settings",headers:{...headers,origin:"https://untrusted.example"}})).statusCode,403);
 const allowed=await app.inject({url:"/api/settings",headers:{...headers,origin:"https://jobs.example.test"}});
 assert.equal(allowed.headers["access-control-allow-origin"],"https://jobs.example.test");
 // The page's own host is same-origin directly (http) and behind an HTTPS proxy (tailscale serve).
 for(const origin of ["http://localhost:7780","https://localhost:7780"])
  assert.equal((await app.inject({url:"/api/settings",headers:{host:"localhost:7780",origin}})).statusCode,200,origin);
 assert.equal((await app.inject({url:"/api/settings",headers:{host:"localhost:7780",origin:"https://localhost:7781"}})).statusCode,403);
 assert.ok(!allowed.body.includes(token));
 const saved=allowed.json();saved.value.spawner.baseUrl="https://user:secret@example.test";
 assert.equal((await app.inject({method:"PUT",url:"/api/settings",headers,payload:{expectedRevision:1,value:saved.value}})).statusCode,400);
}));
test("unknown database versions are refused without changing schema",()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),"jobs-future-"));const file=path.join(dir,"future.sqlite");
 try{
  const db=new DatabaseSync(file);db.exec("PRAGMA user_version=99");db.close();
  const before=fs.readFileSync(file);assert.throws(()=>new SettingsStore(file),/newer than this app/);assert.deepEqual(fs.readFileSync(file),before);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test("jobs platform/runtime guard leaves the host's platform support independent",()=>{
 assert.throws(()=>assertRuntime("win32","22.23.2"),/Linux-only/);
 assert.throws(()=>assertRuntime("linux","22.10.0"),/22.23/);
 assertRuntime("linux","22.23.2");
});
const fake:AgentSpawner={provider:"alternative",create:async()=>({id:"one"}),stop:async()=>undefined};
for(const provider of ["switchboard","alternative"]){
 test(`${provider} satisfies the same create/stop spawner contract`,async()=>{
  let calls=0;
  const options={baseUrl:"http://fixture.invalid",token:"private"};
  const fixtureFetch:typeof fetch=async(url,init)=>{
   calls++;assert.equal((init?.headers as Record<string,string>)["Authorization"],"Bearer private");
   const route=new URL(String(url)).pathname;
   if(route==="/tasks"&&init?.method==="POST")return Response.json({id:"one"},{status:202});
   if(route==="/sessions/one"&&init?.method==="DELETE")return new Response(null,{status:204});
   return new Response("",{status:404});
  };
  const adapter=createSpawner(provider,options,{switchboard:opts=>new SwitchboardSpawner(opts,fixtureFetch),alternative:()=>fake});
  assert.equal(calls,0,"constructing an integration performs no background request");
  assert.equal((await adapter.create!({harness:"claude",model:"m/n",label:"fixture"})).id,"one");
  await adapter.stop!("one");
 });
}
test("unknown providers and aborted external requests fail visibly",async()=>{
 assert.throws(()=>createSpawner("missing",{baseUrl:"http://localhost",token:"secret"}),/Unknown/);
 const adapter=new SwitchboardSpawner({baseUrl:"http://localhost",token:"secret"},async()=>{throw Error("do not expose request credentials");});
 await assert.rejects(adapter.create({harness:"claude",model:"m/n",label:"x"}),/failed or was cancelled/);
});

test("Switchboard intake: a duplicate is the same task, a refusal says why, and every call names the source",async()=>{
 const sent:{route:string;method:string;headers:Record<string,string>;body:unknown}[]=[];
 let next:Response=Response.json({id:"t-1"},{status:202});
 const fixtureFetch:typeof fetch=async(url,init)=>{
  sent.push({route:new URL(String(url)).pathname,method:init?.method??"GET",headers:init?.headers as Record<string,string>,body:init?.body?JSON.parse(String(init.body)):null});
  return next;
 };
 const adapter=new SwitchboardSpawner({baseUrl:"https://switchboard.example.ts.net:8443",token:"intake-key"},fixtureFetch);
 const request={harness:"pi",model:"openrouter/deepseek/deepseek-v4.1-flash",label:"jobs:a:answer:s",prompt:"Go.",idempotencyKey:"session-1"};
 assert.deepEqual(await adapter.create(request),{id:"t-1"});
 assert.equal((sent[0]!.body as Record<string,unknown>)["source"],"job-finder");
 // A replay after a lost acknowledgement: Switchboard already has it under this key.
 next=Response.json({error:"Duplicate task",detail:{taskId:"t-1",externalId:null,sessionId:"pty-9"}},{status:409});
 assert.deepEqual(await adapter.create(request),{id:"t-1"},"adopted, not launched twice");
 next=Response.json({error:"Missing required fields: model",missing:["model"]},{status:400});
 await assert.rejects(adapter.create(request),/\(400\): Missing required fields: model \(missing model\)/);
 await assert.rejects(adapter.create({...request,model:" "}),/needs a model/);
 // At capacity: a refusal with a reason and Switchboard's own retry delay, not a queued 202.
 next=Response.json({error:"Not started",reason:"Application concurrency limit reached"},{status:429,headers:{"Retry-After":"45"}});
 const refused=await adapter.create(request).catch(e=>e);
 assert.match(refused.message,/\(429\): Not started: Application concurrency limit reached/);
 assert.equal(refused.retryAfterMs,45000);
 next=Response.json({error:"Cooling down",retryAfterMs:12000},{status:503});
 assert.equal((await adapter.create(request).catch(e=>e)).retryAfterMs,12000);
 // The v1 status is ignored: the terminal is read from the execution view.
 next=Response.json({id:"t-1",status:"running",stall:null,execution:{version:2,id:"t-1",sessionId:"s4",status:"open",reason:null,exitCode:null,signal:null,endedAt:null,error:null}},{status:200});
 assert.deepEqual(await adapter.receipt("session-1"),{id:"t-1",execution:{status:"open",reason:null,exitCode:null,error:null}});
 next=Response.json({id:"t-1",status:"stalled",stall:{stopReason:"adapter_error",message:"Upstream error",at:5},execution:{version:2,status:"open"}},{status:200});
 assert.deepEqual((await adapter.receipt("session-1"))!.stall,{stopReason:"adapter_error",message:"Upstream error",at:5});
 next=Response.json({id:"t-1",status:"failed",execution:{version:2,status:"error",error:{code:"not_launched",message:"No worker"}}},{status:200});
 assert.deepEqual((await adapter.receipt("session-1"))!.execution.error,{code:"not_launched",message:"No worker"});
 next=Response.json({id:"t-1",status:"running"},{status:200});
 await assert.rejects(adapter.receipt("session-1"),/no execution view/,"a receipt without the execution view is not guessed at");
 next=new Response(null,{status:204});
 await adapter.stop("t-1");
 assert.deepEqual(sent.map(r=>[r.method,r.route,r.headers["X-Switchboard-Source"],r.headers["Authorization"]]).slice(-2),
  [["GET","/task-receipts/session-1","job-finder","Bearer intake-key"],["DELETE","/sessions/t-1","job-finder","Bearer intake-key"]]);
});
