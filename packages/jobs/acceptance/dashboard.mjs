// Disposable services and two browser contexts; no live jobs or production daemon.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';
import {buildServer} from '../dist/server.js';
import {createServices} from '../dist/services.js';
import {SettingsStore} from '../dist/store.js';
import {Postings} from '../dist/postings.js';
import {Reviews} from '../dist/reviews.js';
import {ResumeTexts} from '../dist/texts.js';
import {QuestionBank} from '../dist/questions.js';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jobs-dashboard-'));
const token='dashboard-fixture-token';
let browser,app;
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label){for(let i=0;i<100;i++){if(await fn())return;await delay(100);}throw Error(`Timeout: ${label}`);}
async function clickText(page,selector,text){await page.bringToFront();const found=await page.evaluate((selector,text)=>{
 const el=[...document.querySelectorAll(selector)].find(e=>e.textContent.includes(text));el?.click();return !!el;
},selector,text);assert.ok(found,`Control ${text}`);}
try{
 const store=new SettingsStore(path.join(dir,'jobs.sqlite')),reviews=new Reviews(store.db);
 const postings=new Postings(store.db);
 const resumeHash=new ResumeTexts(store.db).put('Exact saved resume fixture');
 const apps={};
 for(const id of ['approve','deny','lazy']){
  const {jobId}=postings.ingest({adapterId:'fixture',company:`Co ${id}`,title:`Role ${id}`,originalUrl:`https://example.test/${id}`,descriptionText:'Body',provenance:'browser'});
  apps[id]=String(store.db.prepare('SELECT id FROM applications WHERE job_id=?').get(jobId).id);
  reviews.open({applicationId:apps[id],subjectType:'resume',subjectId:id,subjectVersion:'v1',title:`Review ${id}`,detail:'Compare saved facts',context:{text:'Exact draft'},settingsRevision:1});
 }
 // Questions forms have asked, one per kind of answer, none answered yet.
 const bank=new QuestionBank(store.db);
 const q={
  text:bank.add({question:'Preferred name',answerType:'text'}).question,
  radio:bank.add({question:'Will you require sponsorship?',answerType:'radio',options:['Yes','No']}).question,
  boxes:bank.add({question:'Languages',answerType:'checkboxes',options:['English','French','Spanish']}).question,
  select:bank.add({question:'Country',answerType:'select',options:['Canada','United States']}).question,
  yesNo:bank.add({question:'I agree to the privacy notice',answerType:'checkbox'}).question,
 };
 const services=createServices({port:0,token,allowedOrigins:[]},store,dir);
 app=buildServer({port:0,token,allowedOrigins:[]},store,dir,{services});
 await app.listen({port:0,host:'127.0.0.1'});
 const jobsUrl=`http://127.0.0.1:${app.server.address().port}`;
 browser=await puppeteer.launch({headless:true,executablePath:process.env.JOBS_BROWSER_EXECUTABLE,args:['--disable-dev-shm-usage']});
 const errors=[];
 const toastText=page=>page.$eval('#toast',e=>e.hidden?'':e.textContent);
 async function device(width){const context=await browser.createBrowserContext();const page=await context.newPage();
  page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
  await page.setViewport({width,height:844,isMobile:width<500,hasTouch:width<500});
  await page.goto(`${jobsUrl}/#/`); // no login
  await until(async()=>(await page.$eval('h1',e=>e.textContent)).startsWith('Applications (3)'),'the list shows every application');
  await until(async()=>page.evaluate(()=>document.querySelectorAll('tr.needs-you').length===3),'all three wait on a review');return page;}
 const desktop=await device(1200),phone=await device(390);
 // Approve one on the desktop; the phone still shows the old version and is refused.
 const selectRow=(page,id)=>page.evaluate(id=>{const row=[...document.querySelectorAll('tr')].find(r=>r.textContent.includes(`Role ${id}`));
  const box=row?.querySelector('input[type=checkbox]');box?.click();return !!box;},id);
 const bulkButton=(page,label)=>page.evaluate(label=>{const b=[...document.querySelectorAll('button')].find(x=>x.textContent===label);b?.click();return !!b;},label);
 assert.ok(await selectRow(desktop,'approve'));assert.ok(await bulkButton(desktop,'Approve'));
 await until(async()=>(await toastText(desktop)).includes('Approve: 1 done'),'approval');
 assert.ok(await selectRow(phone,'approve'));assert.ok(await bulkButton(phone,'Approve'));
 await until(async()=>(await toastText(phone)).includes('changed'),'stale review conflict');
 // Deny one from its own page.
 await phone.goto(`${jobsUrl}/#/app/${apps.deny}`);
 await until(async()=>phone.evaluate(()=>document.body.textContent.includes('Waiting on you')&&document.body.textContent.includes('Stage history')),'application page');
 await clickText(phone,'.attention button','Deny');
 await until(async()=>(await toastText(phone)).includes('Denied'),'deny');
 // A lazy pass approves the rest and says so in the record.
 await phone.goto(`${jobsUrl}/#/`);
 await until(async()=>phone.evaluate(()=>[...document.querySelectorAll('button')].some(b=>b.textContent==='Lazy pass: approve 1')),'one left waiting');
 await clickText(phone,'button','Lazy pass');
 await until(async()=>store.db.prepare("SELECT count(*) AS n FROM review_decisions").get().n===3,'lazy pass');
 assert.equal(store.db.prepare("SELECT reason FROM review_decisions WHERE subject_id='lazy'").get().reason,'Lazy pass: approved in bulk without individual review');
 assert.equal(store.db.prepare("SELECT decision FROM review_decisions WHERE subject_id='deny'").get().decision,'deny');
 const download=await fetch(`${jobsUrl}/api/resume-texts/${resumeHash}`,{headers:{Authorization:`Bearer ${token}`}});
 assert.equal(await download.text(),'Exact saved resume fixture');
 // The answer bank: the badge counts what needs an answer, and each kind of answer is edited
 // with its own control.
 await desktop.goto(`${jobsUrl}/#/answers`);
 await until(async()=>desktop.evaluate(()=>document.querySelector('h1')?.textContent==='Answers'&&document.querySelectorAll('table.answers tbody tr').length===5),'answers page');
 await until(async()=>desktop.$eval('#answer-count',e=>!e.hidden&&e.textContent==='5'),'answer badge');
 const answerRow=(text,fn)=>desktop.evaluate((text,fn)=>{const row=[...document.querySelectorAll('table.answers tbody tr')].find(r=>r.querySelector('td').textContent.startsWith(text));
  new Function('row',fn)(row);[...row.querySelectorAll('button')].find(b=>b.textContent==='Save').click();},text,fn);
 const saved=async(id,expected)=>until(async()=>JSON.stringify(bank.get(id).answer)===JSON.stringify(expected),`answer ${id}`);
 // Saving an empty answer stores none: the question stays listed and counted as waiting.
 await answerRow('Preferred name',"row.querySelector('input').value='';");
 await until(async()=>(await toastText(desktop)).includes('Answer saved'),'empty answer saved');
 assert.equal(await desktop.evaluate(()=>document.querySelectorAll('table.answers tbody tr.unanswered').length),5,'still listed as waiting');
 assert.equal(await desktop.$eval('#answer-count',e=>e.textContent),'5');
 assert.equal(bank.get(q.text.id).answer,null);
 await answerRow('Preferred name',"const i=row.querySelector('input');i.value='Ada';");await saved(q.text.id,'Ada');
 await answerRow('Will you require sponsorship?',"row.querySelector('input[value=No]').click();");await saved(q.radio.id,'No');
 // A checkbox list saved with nothing ticked is an answer ("none of these"): the row stops waiting, as on the server.
 await answerRow('Languages',"");await saved(q.boxes.id,[]);
 await until(async()=>desktop.evaluate(()=>![...document.querySelectorAll('table.answers tbody tr')].some(r=>r.querySelector('td').textContent.startsWith('Languages'))),'no-box answer leaves the waiting list');
 await answerRow('Country',"const s=row.querySelector('td.answer select');s.value='Canada';");await saved(q.select.id,'Canada');
 await answerRow('I agree',"const s=row.querySelector('td.answer select');s.value='true';");await saved(q.yesNo.id,'true');
 // Saving changes only its own row: each stays in place, no longer marked as waiting.
 await until(async()=>desktop.evaluate(()=>document.querySelectorAll('table.answers tbody tr.unanswered').length===0),'nothing left to answer');
 await until(async()=>desktop.$eval('#answer-count',e=>e.hidden),'badge clears');
 await clickText(desktop,'.tabs button','All (5)');
 await until(async()=>desktop.evaluate(()=>document.querySelectorAll('table.answers tbody tr').length===5),'all answers listed');
 // The tabs and the buttons beside them sit on one line.
 const centres=await desktop.evaluate(()=>[...document.querySelector('.tabs').parentElement.querySelectorAll('button')].map(b=>{const r=b.getBoundingClientRect();return Math.round(r.top+r.height/2);}));
 assert.equal(new Set(centres).size,1,`tab and button centres differ: ${centres}`);
 // Lazy approve saves the model's waiting suggestion unchecked, marked as lazy approved.
 const notice=bank.add({question:'Notice period',answerType:'select',options:['Immediately','2 weeks']}).question;
 bank.suggest(notice.id,{answer:'2 weeks',model:'m',from:[q.select.id],note:null,runId:'r',at:new Date().toISOString()});
 await desktop.reload();
 await clickText(desktop,'.row button','Lazy approve (1)');
 await saved(notice.id,'2 weeks');
 assert.equal(bank.get(notice.id).answerSource.savedBy,'lazy');
 await until(async()=>desktop.evaluate(()=>[...document.querySelectorAll('table.answers tbody tr')].some(r=>r.textContent.startsWith('Notice period')&&r.textContent.includes('Lazy approved'))),'lazy approved badge');
 assert.equal(await desktop.evaluate(()=>[...document.querySelectorAll('.row button')].some(b=>b.textContent.startsWith('Lazy approve'))),false,'nothing left to lazy approve');
 bank.remove(notice.id);
 await desktop.reload();
 await until(async()=>desktop.evaluate(()=>document.querySelectorAll('table.answers tbody tr').length===5),'back to five');
 // A per-company question the agent declined waits on you under its company; answering it
 // there keeps it for that company only. Its scope can be changed from its row.
 const why=bank.add({question:'Why do you want to work here?',answerType:'textarea'}).question;
 assert.equal(why.scope,'company');
 bank.decline(why.id,{scopeKey:'acme',label:'Acme',reason:'The résumé says nothing about Acme',by:'agent'});
 // Another company's answer, listed before Acme's under "All" but not under "Needs an answer".
 bank.answerScoped(why.id,{scopeKey:'aardvark',label:'Aardvark',answer:'Burrows.',by:'you'});
 await desktop.reload();
 await until(async()=>desktop.evaluate(()=>[...document.querySelectorAll('.tabs button')].some(b=>b.textContent==='Needs an answer (1)')),'one waiting');
 await clickText(desktop,'.tabs button','Needs an answer (1)');
 await until(async()=>desktop.evaluate(()=>document.querySelectorAll('table.answers tbody tr').length===1&&document.body.textContent.includes('waiting on you: The résumé says nothing about Acme')),'declined answer listed');
 // A draft typed for Acme stays in Acme's box when the tab changes, and Aardvark's answer is untouched.
 await desktop.evaluate(()=>{const area=document.querySelector('table.answers tbody tr .scoped textarea');area.value='Draft for Acme';area.dispatchEvent(new Event('input',{bubbles:true}));});
 await clickText(desktop,'.tabs button','All (6)');
 const boxes=async()=>desktop.evaluate(()=>Object.fromEntries([...[...document.querySelectorAll('table.answers tbody tr')].find(r=>r.textContent.startsWith('Why do you want')).querySelectorAll('.scoped')]
  .map(box=>[box.querySelector('strong').textContent,box.querySelector('textarea')?.value])));
 await until(async()=>(await boxes()).Acme!==undefined,'both companies listed');
 assert.deepEqual(await boxes(),{Aardvark:'Burrows.',Acme:'Draft for Acme'},'each draft stays in its own company\'s box');
 await clickText(desktop,'.tabs button','Needs an answer (1)');
 await until(async()=>desktop.evaluate(()=>document.querySelectorAll('table.answers tbody tr').length===1),'back to the one waiting');
 await desktop.evaluate(()=>{const row=document.querySelector('table.answers tbody tr');row.querySelector('.scoped textarea').value='Anvils.';
  [...row.querySelectorAll('button')].find(b=>b.textContent==='Save for this company').click();});
 await until(async()=>bank.scopedAnswer(why.id,'company','acme')?.answer==='Anvils.','company answer saved');
 assert.equal(bank.get(why.id).answer,null,'kept for the company, not everywhere');
 await until(async()=>desktop.$eval('#answer-count',e=>e.hidden),'badge clears again');
 await clickText(desktop,'.tabs button','All (6)');
 await until(async()=>desktop.evaluate(()=>document.querySelectorAll('table.answers tbody tr').length===6),'six listed');
 // An answer typed and not yet saved in one row survives the page redrawing after another row's
 // scope changes.
 await desktop.evaluate(()=>{const row=[...document.querySelectorAll('table.answers tbody tr')].find(r=>r.querySelector('td').textContent.startsWith('Preferred name'));
  const i=row.querySelector('td.answer input');i.value='Ada L. (unsaved)';i.dispatchEvent(new Event('input',{bubbles:true}));});
 await desktop.evaluate(()=>{const row=[...document.querySelectorAll('table.answers tbody tr')].find(r=>r.textContent.startsWith('Why do you want'));
  const s=row.querySelector('td select');s.value='application';s.dispatchEvent(new Event('change'));});
 await until(async()=>bank.get(why.id).scope==='application','rescoped');
 await until(async()=>(await toastText(desktop)).includes('Scope changed'),'scope change re-rendered');
 assert.equal(await desktop.evaluate(()=>[...document.querySelectorAll('table.answers tbody tr')].find(r=>r.querySelector('td').textContent.startsWith('Preferred name')).querySelector('td.answer input').value),
  'Ada L. (unsaved)','the unsaved answer is still there');
 assert.equal(bank.get(q.text.id).answer,'Ada','and nothing was saved for it');
 // A send waiting on a puzzle in the browser window shows on every page, links to its
 // application, and goes away by itself when the send stops waiting.
 let live=[{applicationId:apps.lazy,attemptId:'attempt-1',company:'Co lazy',title:'Role lazy',formUrl:'https://example.test',since:new Date().toISOString(),until:new Date(Date.now()+480000).toISOString()}];
 services.submission.liveChallenges=()=>live;
 await until(async()=>desktop.$eval('#challenge-banner',e=>!e.hidden&&e.textContent.includes('Solve a CAPTCHA puzzle')&&e.textContent.includes('Co lazy — Role lazy')),'challenge banner');
 assert.equal(await desktop.$eval('#challenge-banner a',a=>a.getAttribute('href')),`#/app/${apps.lazy}`);
 live=[];
 await until(async()=>desktop.$eval('#challenge-banner',e=>e.hidden),'banner clears');
 // Settings are shared: enable on the desktop, see it on the phone, disable there.
 const setEnabled=async(page,on)=>{await page.goto(`${jobsUrl}/#/settings`);await page.waitForFunction(()=>document.querySelector('h1')?.textContent==='Settings');
  await page.evaluate(on=>{const box=[...document.querySelectorAll('label.inline')].find(l=>l.textContent==='Enabled').querySelector('input');if(box.checked!==on)box.click();
   const p=[...document.querySelectorAll('label.inline')].find(l=>l.textContent==='Paused').querySelector('input');if(p.checked===on)p.click();},on);
  await clickText(page,'button','Save settings');};
 await setEnabled(desktop,true);await until(async()=>store.current().value.enabled,'enable preference');
 await phone.goto(`${jobsUrl}/#/settings`);
 await until(async()=>phone.evaluate(()=>[...document.querySelectorAll('label.inline')].find(l=>l.textContent==='Enabled')?.querySelector('input').checked),'shared settings');
 await setEnabled(phone,false);await until(async()=>!store.current().value.enabled,'disable preference');
 assert.deepEqual(errors,[]);
 console.log('PASS standalone dashboard applications list, stale refusal, deny, lazy pass, answer bank and settings checks');
}finally{
 await browser?.close();await app?.close();fs.rmSync(dir,{recursive:true,force:true});
}
