// Stage prompts: the service lists this app's own prompts, one per agent stage.
// (Malformed-prompt isolation is covered by test/stage-prompts.test.ts.)
// Disposable service and data; no agent is spawned by this check.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'jobs-stage-prompts-'));
const token='stage-prompts-fixture-token-not-a-host-token';
const children=[];
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label){for(let i=0;i<150;i++){try{if(await fn())return;}catch{}await delay(100);}throw Error(`Timeout: ${label}`);}
async function stop(child){if(child&&child.exitCode===null){const done=once(child,'exit');child.kill('SIGTERM');await done;}}
async function startService(dir,port){
 fs.mkdirSync(dir,{recursive:true});
 fs.writeFileSync(path.join(dir,'service.json'),JSON.stringify({port,token,allowedOrigins:[]}));
 const child=spawn(process.execPath,[new URL('../dist/index.js',import.meta.url).pathname],{env:{...process.env,JOBS_DIR:dir},stdio:['ignore','pipe','pipe']});
 children.push(child);child.stdout.on('data',()=>{});child.stderr.on('data',()=>{});
 await until(async()=>(await fetch(`http://127.0.0.1:${port}/health`)).ok,'jobs startup');
 return `http://127.0.0.1:${port}`;
}
async function api(base,route,body,method){
 const response=await fetch(base+route,{method:method??(body?'POST':'GET'),headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
 return {status:response.status,body:await response.json()};
}
try{
 const base=await startService(path.join(root,'service'),17940);
 assert.equal((await fetch(`${base}/api/stage-prompts`)).status,200,'no login: loopback is enough');

 // The service reads this app's own stage-prompts folder, one prompt per stage, with no setting.
 const listed=await api(base,'/api/stage-prompts');
 assert.equal(listed.status,200);
 assert.equal(fs.realpathSync(listed.body.directory),fs.realpathSync(new URL('../stage-prompts/',import.meta.url).pathname));
 assert.deepEqual(listed.body.prompts.map(p=>p.id),['answer','assemble','edit']);
 assert.deepEqual(listed.body.errors,[]);
 const byId=Object.fromEntries(listed.body.prompts.map(p=>[p.id,p]));
 assert.equal(byId.assemble.model,'openrouter/deepseek/deepseek-v4.1-flash');
 assert.ok(byId.assemble.tools.includes('finalize_resume'));
 assert.ok(!byId.edit.tools.includes('select_bullet'),'the edit pass cannot re-select bullets');
 assert.deepEqual(byId.answer.tools,['submit_answers']);
 assert.ok(listed.body.tools.some(t=>t.id==='select_bullet'&&t.version==='1'));
 assert.equal((await api(base,'/api/personas')).status,404,'the old route is gone');

 // The persona directory is no longer a setting.
 const settings=(await api(base,'/api/settings')).body;
 assert.equal('personaDirectory' in settings.value,false);
 assert.equal((await api(base,'/api/settings',{expectedRevision:settings.revision,value:{...settings.value,personaDirectory:'/tmp/x'}},'PUT')).status,400,'no longer a setting');

 console.log('PASS stage prompts served from the app, one per stage, with model/tool exposure');
}catch(error){console.error(error);throw error;}finally{
 for(const child of children)await stop(child);fs.rmSync(root,{recursive:true,force:true});
}