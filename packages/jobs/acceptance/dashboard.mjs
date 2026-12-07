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
 const toastText=page=>page.$eval('#toast',e=>e.hidden?'':e.textContent);
 async function device(width){const context=await browser.createBrowserContext();const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
  await page.setViewport({width,height:844,isMobile:width<500,hasTouch:width<500});
  await page.goto(`${jobsUrl}/#/review`);await page.waitForSelector('input[type=password]');
  await page.type('input[type=password]',token);await clickText(page,'button','Connect');
  await until(async()=>(await page.$eval('h1',e=>e.textContent)).startsWith('Review queue (3)'),'review queue lists every open item');return page;}
 const desktop=await device(1200),phone=await device(390);
 // Approve one item on the desktop; the phone still shows the old version and is refused.
 const approveRow=(page,id,label)=>page.evaluate((id,label)=>{const row=[...document.querySelectorAll('tr')].find(r=>r.textContent.includes(`Review ${id}`));
  const b=[...(row?.querySelectorAll('button')??[])].find(x=>x.textContent===label);b?.click();return !!b;},id,label);
 assert.ok(await approveRow(desktop,'approve','Approve'));
 await until(async()=>(await toastText(desktop)).includes('Approved'),'approval');
 assert.ok(await approveRow(phone,'approve','Deny'));
 await until(async()=>(await toastText(phone)).includes('changed'),'stale review conflict');
 assert.ok(await approveRow(phone,'deny','Deny'));
 await until(async()=>(await toastText(phone)).includes('Denied'),'deny');
 // A lazy pass approves the rest and says so in the record.
 await clickText(phone,'button','Lazy pass');
 await until(async()=>store.db.prepare("SELECT count(*) AS n FROM review_decisions").get().n===3,'lazy pass');
 assert.equal(store.db.prepare("SELECT reason FROM review_decisions WHERE subject_id='request_changes'").get().reason,'Lazy pass: approved in bulk without individual review');
 assert.equal(queue.get('approve').state,'waiting_review','a generic approval never dispatches work');
 const download=await fetch(`${jobsUrl}/api/artifacts/${artifact.hash}`,{headers:{Authorization:`Bearer ${token}`}});
 assert.equal(await download.text(),'Exact saved resume fixture');
 // Settings are shared: enable on the desktop, see it on the phone, disable there.
 const setEnabled=async(page,on)=>{await page.goto(`${jobsUrl}/#/settings`);await page.waitForFunction(()=>document.querySelector('h1')?.textContent==='Settings');
  await page.evaluate(on=>{const box=[...document.querySelectorAll('label.inline')].find(l=>l.textContent==='Enabled').querySelector('input');if(box.checked!==on)box.click();
   const p=[...document.querySelectorAll('label.inline')].find(l=>l.textContent==='Paused').querySelector('input');if(p.checked===on)p.click();},on);
  await clickText(page,'button','Save settings');};
 await setEnabled(desktop,true);await until(async()=>store.current().value.enabled,'enable preference');
 await phone.goto(`${jobsUrl}/#/settings`);
 await until(async()=>phone.evaluate(()=>[...document.querySelectorAll('label.inline')].find(l=>l.textContent==='Enabled')?.querySelector('input').checked),'shared settings');
 await setEnabled(phone,false);await until(async()=>!store.current().value.enabled,'disable preference');
 queue.enqueue({id:'blocked',kind:'prepare',input:{},settingsRevision:store.current().revision});
 const owner=queue.acquireScheduler('fixture',30000);assert.equal(queue.claim(owner),null);
 // A wrong token returns to the connect screen.
 await clickText(phone,'button','Forget token');await phone.waitForSelector('input[type=password]');
 await phone.type('input[type=password]','wrong-token');await clickText(phone,'button','Connect');
 await until(async()=>(await phone.$eval('main',e=>e.textContent)).includes('refused'),'authentication failure');
 assert.deepEqual(errors,[]);
 console.log('PASS standalone dashboard review queue, lazy pass, authentication and settings checks');
}finally{
 await browser?.close();await app?.close();fs.rmSync(dir,{recursive:true,force:true});
}
