// Disposable services and two browser contexts; no live jobs or production daemon.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import {buildServer} from '../dist/server.js';
import {SettingsStore} from '../dist/store.js';
import {TaskQueue} from '../dist/queue.js';
import {Reviews} from '../dist/reviews.js';
import {ArtifactStore} from '../dist/artifacts.js';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jobs-dashboard-'));
const token='dashboard-fixture-token';
let browser,app;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label){for(let i=0;i<100;i++){if(await fn())return;await delay(100);}throw Error(`Timeout: ${label}`);}
async function clickText(page,selector,text){await page.bringToFront();const found=await page.evaluate((selector,text)=>{
 const el=[...document.querySelectorAll(selector)].find(e=>e.textContent.includes(text));el?.click();return !!el;
},selector,text);assert.ok(found,`Control ${text}`);}
try{
 const store=new SettingsStore(path.join(dir,'jobs.sqlite')),queue=new TaskQueue(store.db),reviews=new Reviews(store.db);
 const artifact=new ArtifactStore(store.db,dir).put(Buffer.from('Exact saved resume fixture'),'text/plain','resume');
 for(const id of ['approve','deny','request_changes']){
  queue.enqueue({id,kind:'assemble',input:{},settingsRevision:1});
  store.db.prepare("UPDATE tasks SET state='waiting_review' WHERE id=?").run(id);
  reviews.open({taskId:id,subjectType:'resume',subjectId:id,subjectVersion:'v1',title:`Review ${id}`,detail:'Compare saved facts',context:{text:'Exact draft'},artifactHash:artifact.hash,settingsRevision:1});
 }
 app=buildServer({port:0,token,allowedOrigins:[]},store,dir);
 await app.listen({port:0,host:'127.0.0.1'});
 const jobsUrl=`http://127.0.0.1:${app.server.address().port}`;
 browser=await puppeteer.launch({headless:true,executablePath:process.env.JOBS_BROWSER_EXECUTABLE,args:['--no-sandbox','--disable-dev-shm-usage']});
 const errors=[];
 async function device(width){const context=await browser.createBrowserContext();const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));await page.setViewport({width,height:844,isMobile:width<500,hasTouch:width<500});
  await page.goto(jobsUrl);await page.type('#token',token);await page.click('#connect button');await page.waitForSelector('#dashboard:not([hidden])');return page;}
 const desktop=await device(1200),phone=await device(390);
 await clickText(desktop,'#attention button','Review approve');await desktop.waitForSelector('#decision:not([hidden])');
 await clickText(phone,'#attention button','Review approve');await phone.waitForSelector('#decision:not([hidden])');
 assert.ok(await phone.$('#record-links button'));
 await clickText(desktop,'#decision button','Approve');
 await until(async()=> (await desktop.$eval('#message',e=>e.textContent)).includes('Decision recorded'),'approval');
 await clickText(phone,'#decision button','Deny');
 await until(async()=> (await phone.$eval('#message',e=>e.textContent)).includes('changed'),'stale review conflict');
 for(const [id,label] of [['deny','Deny'],['request_changes','Request changes']]){
  await clickText(phone,'#attention button',`Review ${id}`);await phone.waitForSelector('#decision:not([hidden])');
  await phone.type('#reason','Reviewed on phone');await clickText(phone,'#decision button',label);
  await until(async()=> (await phone.$eval('#message',e=>e.textContent)).includes('Decision recorded'),'decision');
 }
 assert.equal(store.db.prepare('SELECT count(*) AS n FROM review_decisions').get().n,3);
 assert.equal(queue.get('approve').state,'waiting_review');
 const download=await fetch(`${jobsUrl}/api/artifacts/${artifact.hash}`,{headers:{Authorization:`Bearer ${token}`}});
 assert.equal(await download.text(),'Exact saved resume fixture');
 await phone.click('#diagnostics-details summary');await phone.click('#diagnostics');await until(async()=> (await phone.$eval('#diagnostics-data',e=>e.textContent)).includes('checkedAt'),'diagnostics');
 // A second device disables work against the same authoritative settings.
 await desktop.bringToFront();await desktop.$eval('#editor',e=>{const s=JSON.parse(e.value);s.enabled=true;s.paused=false;e.value=JSON.stringify(s);});
 await desktop.click('#save');await until(async()=>store.current().value.enabled,'enable preference');
 await phone.bringToFront();await phone.click('#reload');await until(async()=>JSON.parse(await phone.$eval('#editor',e=>e.value)).enabled,'shared settings');
 await phone.$eval('#editor',e=>{const s=JSON.parse(e.value);s.enabled=false;e.value=JSON.stringify(s);});await phone.click('#save');
 await until(async()=>!store.current().value.enabled,'disable preference');
 queue.enqueue({id:'blocked',kind:'prepare',input:{},settingsRevision:store.current().revision});
 const owner=queue.acquireScheduler('fixture',30000);assert.equal(queue.claim(owner),null);
 await phone.click('#disconnect');await phone.type('#token','wrong-token');await phone.click('#connect button');
 await until(async()=> (await phone.$eval('#message',e=>e.textContent)).includes('valid jobs service token'),'authentication failure');
 assert.equal(await phone.$eval('#dashboard',e=>e.hidden),true);
 assert.deepEqual(errors,[]);
 console.log('PASS standalone dashboard review, authentication and settings checks');
}finally{
 await browser?.close();await app?.close();fs.rmSync(dir,{recursive:true,force:true});
}
