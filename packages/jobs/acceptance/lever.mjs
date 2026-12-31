// Lever acceptance: a real supervised browser prepares and sends a local form laid out the way
// Lever lays out its hosted application form (✱-marked questions, un-fieldset question groups,
// a location box that only takes Lever's own suggestions, a résumé parser that fills fields, a
// `type="button"` submit and a /thanks page). Nothing here contacts Lever.
// Build first: npm run build && JOBS_BROWSER_EXECUTABLE=<chrome> node acceptance/lever.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the Lever acceptance'); process.exit(0); }
const { SupervisedBrowser, browserPaths } = await import('../dist/browser.js');
const { SettingsStore } = await import('../dist/store.js');
const { ResumeTexts, hashKey } = await import('../dist/texts.js');
const { Postings } = await import('../dist/postings.js');
const { Library } = await import('../dist/library.js');
const { FetchHttpClient } = await import('../dist/net.js');
const { QuestionBank } = await import('../dist/questions.js');
const { buildServer } = await import('../dist/server.js');

const sha256 = value => createHash('sha256').update(value).digest('hex');
const resumeText = 'Ada Lovelace\nEngineer\n- Shipped fixtures\n';
const LANGS = '11111111-1111-4111-8111-111111111111', AUTH = '22222222-2222-4222-8222-222222222222';

// --- A Lever-shaped form ---------------------------------------------------------------------
const question = (label, field, required = true) => `<li class="application-question"><label><div class="application-label">${label}${required ? '<span class="required">✱</span>' : ''}</div><div class="application-field">${field}</div></label></li>`;
const card = (label, inputs) => `<li class="application-question custom-question"><div class="application-label"><div class="text">${label}<span class="required">✱</span></div></div><div class="application-field"><ul>${inputs}</ul></div></li>`;
const form = `<!doctype html><html><body><div class="application-page">
<form id="application-form" method="POST" enctype="multipart/form-data"><ul>
${question('Resume/CV', '<input type="file" name="resume" id="resume-upload-input">')}
${question('Full name', '<input type="text" name="name" required>')}
${question('Email', '<input type="email" name="email" required>')}
${question('Phone', '<input type="text" name="phone">', false)}
${question('Current location', '<input type="text" class="location-input" name="location" required><input type="hidden" name="selectedLocation"><div class="dropdown-container"><div class="dropdown-results"></div></div>')}
${card('Language Skill(s) (Check all that apply)', ['English', 'French', 'Spanish'].map(l => `<li><label><input type="checkbox" name="cards[${LANGS}][field0]" value="${l}" required><span>${l}</span></label></li>`).join(''))}
${card('Are you legally authorized to work in Canada?', ['Yes', 'No'].map(v => `<li><label><input type="radio" name="cards[${AUTH}][field0]" value="${v}" required><span>${v}</span></label></li>`).join(''))}
</ul>
<input type="hidden" name="cards[${LANGS}][baseTemplate]" value="{}">
<div id="h-captcha" class="h-captcha" data-sitekey="fixture"><iframe title="Widget containing checkbox for hCaptcha security challenge" src="about:blank" style="display:none"></iframe></div>
<iframe class="enclave" src="about:blank#hcaptcha-enclave.html" style="position:fixed;top:0;left:0;width:800px;height:600px;border:0;pointer-events:none;background:transparent"></iframe>
<iframe id="puzzle" title="Main content of the hCaptcha challenge" src="about:blank" style="display:none;width:400px;height:520px"></iframe>
<button type="button" id="btn-submit" class="postings-btn template-btn-submit">Submit application</button>
</form></div>
<script>
const formEl = document.getElementById('application-form');
const hex = buffer => Array.from(new Uint8Array(buffer)).map(b => b.toString(16).padStart(2, '0')).join('');
// Lever reads the résumé and fills fields from it.
document.querySelector('[name=resume]').addEventListener('change', async () => {
  await fetch('/parse', { method: 'POST' });
  document.querySelector('[name=name]').value = 'Parsed From Resume';
  document.querySelector('[name=phone]').value = '000 PARSED';
});
const cities = ['Toronto, ON, CAN', 'Toronto, OH, USA', 'London, ON, CAN', 'London, England, GBR'];
const results = document.querySelector('.dropdown-results');
document.querySelector('[name=location]').addEventListener('input', event => {
  document.querySelector('[name=selectedLocation]').value = '';
  const typed = event.target.value.toLowerCase();
  setTimeout(() => {
    results.innerHTML = '';
    for (const city of cities.filter(c => typed && c.toLowerCase().startsWith(typed.split(',')[0].trim()))) {
      const option = document.createElement('div'); option.className = 'dropdown-location'; option.textContent = city;
      option.addEventListener('click', () => { document.querySelector('[name=location]').value = city;
        document.querySelector('[name=selectedLocation]').value = JSON.stringify({ name: city }); results.innerHTML = ''; });
      results.appendChild(option);
    }
  }, 250);
});
// A failed invisible check shows a puzzle, and the form is posted only once it is solved
// (solvePuzzle stands in for the person at the window).
window.solvePuzzle = () => { document.getElementById('puzzle').style.display = 'none'; void post(); };
document.getElementById('btn-submit').addEventListener('click', () => {
  if (location.search.includes('puzzle')) { document.getElementById('puzzle').style.display = 'block'; return; }
  void post();
});
async function post() {
  const fields = {};
  for (const [key, value] of new FormData(formEl)) if (typeof value === 'string') fields[key] = key in fields ? [fields[key], value].flat() : value;
  const file = document.querySelector('[name=resume]').files[0];
  const payload = { fields, file: file ? { name: file.name, sha256: hex(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())) } : null };
  await fetch(location.pathname, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  // Slow to move on: the page is read while hCaptcha's helper frame is still there.
  await new Promise(resolve => setTimeout(resolve, 1500));
  location.href = location.pathname.replace(/apply$/, 'thanks');
}
</script></body></html>`;
const thanks = '<!doctype html><html><body><div class="template-thank-you"><h3 data-qa="msg-submit-success">Application submitted!</h3><p>Thanks for applying to Acme.</p></div></body></html>';

const record = { parses: 0, posts: [] };
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const html = body => { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(body); };
  if (request.method === 'GET' && /^\/acme\/[0-9a-f-]{36}\/apply$/.test(url.pathname)) return html(form);
  if (request.method === 'GET' && /^\/acme\/[0-9a-f-]{36}\/thanks$/.test(url.pathname)) return html(thanks);
  if (request.method === 'POST' && url.pathname === '/parse') { record.parses++; response.writeHead(200); return response.end('{}'); }
  if (request.method === 'POST' && /\/apply$/.test(url.pathname)) {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    return request.on('end', () => { record.posts.push({ path: url.pathname, ...JSON.parse(body) }); response.writeHead(200); response.end('{}'); });
  }
  response.writeHead(404); response.end('not found');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

// --- Disposable jobs service, in process --------------------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-lever-'));
const store = new SettingsStore(path.join(dir, 'jobs.sqlite'));
const postings = new Postings(store.db), library = new Library(store.db);
const profile = library.addProfile({ profileId: 'primary', data: { contact: { name: 'Ada' }, facts: [], suggestions: [] } });
const template = library.addTemplate({ templateId: 'base', data: { name: 'Base', sections: [{ id: 'summary', title: 'Summary', type: 'facts', factKeys: ['summary'], optional: true }] } });
const resumeHash = new ResumeTexts(store.db).put(resumeText);
const seed = name => {
  const { jobId } = postings.ingest({ adapterId: 'lever', company: 'Acme', title: `Engineer (${name})`, originalUrl: `https://jobs.lever.co/acme/${name}`, descriptionText: 'Body', provenance: 'browser' });
  const snapshotId = postings.recordSnapshot({ jobId, purpose: 'discovery', fetchedUrl: 'u', finalUrl: 'u', descriptionText: `Body ${name}`, screenshot: Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPfixture'), captureVersion: 'browser:1', capture: {}, completeness: 'complete' }).snapshotId;
  store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
    VALUES(?,?,?,?,NULL,NULL,'render','{}','[]','{}',?,?)`).run(`resume-${name}`, snapshotId, profile.id, template.id, hashKey(resumeHash), new Date().toISOString());
  const id = String(store.db.prepare('SELECT id FROM applications WHERE job_id=?').get(jobId).id);
  store.db.prepare('UPDATE applications SET selected_resume_id=? WHERE id=?').run(`resume-${name}`, id);
  return id;
};
const apps = { sent: seed('sent'), solved: seed('solved'), unsolved: seed('unsolved'), flagged: seed('flagged'), headless: seed('headless') };
const browser = new SupervisedBrowser({ executablePath: chrome, ...browserPaths(dir) });
const config = { port: 0, token: 'lever-acceptance-token', allowedOrigins: [], allowPrivateImport: true };
// A visible browser waits for a person (shortened here); a headless one never does.
const WAIT_MS = 8000;
const app = buildServer(config, store, dir, { browser, deps: { http: new FetchHttpClient({ allowPrivate: true }), challengeWaitMs: WAIT_MS } });
const headless = buildServer(config, store, dir, { browser, deps: { http: new FetchHttpClient({ allowPrivate: true }), challengeWaitMs: 0 } });
const call = server => async (url, payload, method = payload ? 'POST' : 'GET') => {
  const response = await server.inject({ url, method, headers: { authorization: `Bearer ${config.token}` }, payload });
  return { status: response.statusCode, body: response.body ? response.json() : null };
};
const api = call(app);
const postingIds = Object.fromEntries(Object.keys(apps).map((name, i) => [apps[name], `0a0a0a0a-0000-4000-8000-00000000000${i + 1}`]));
const formUrl = (id, puzzle = false) => `${origin}/acme/${postingIds[id]}/apply${puzzle ? '?puzzle=1' : ''}`;
const answers = { name: 'Ada Lovelace', email: 'ada@example.test', location: 'toronto, on, can' };

try {
  const current = (await api('/api/settings')).body;
  await api('/api/settings', { expectedRevision: current.revision, value: { ...current.value, enabled: true, paused: false, mode: 'review' } }, 'PUT');
  assert.equal((await api('/api/policies', { adapterId: 'lever', siteUrl: origin, capabilities: { prepare: true, fill: true, upload: true, submit: true }, restrictions: { maxPerDay: 10 } }, 'PUT')).status, 200);

  // The form's own questions, read as Lever lays them out, wait in the answer bank.
  const waiting = await api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'lever', formUrl: formUrl(apps.sent), answers });
  assert.equal(waiting.body.code, 'unanswered_questions', JSON.stringify(waiting.body));
  const bank = new QuestionBank(store.db);
  const asked = Object.fromEntries(bank.list().map(q => [q.question, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Are you legally authorized to work in Canada?', 'Language Skill(s) (Check all that apply)', 'Phone'],
    'question text comes from the question container, without the ✱; the résumé upload is not a question');
  assert.deepEqual([asked['Language Skill(s) (Check all that apply)'].answerType, asked['Language Skill(s) (Check all that apply)'].options], ['checkboxes', ['English', 'French', 'Spanish']]);
  assert.equal(asked['Are you legally authorized to work in Canada?'].answerType, 'radio');
  assert.match(waiting.body.detail, /Language Skill/);
  assert.match(waiting.body.detail, /legally authorized/);
  assert.doesNotMatch(waiting.body.detail, /Phone/, 'Phone has no ✱, so it does not hold the application up');
  bank.answer(asked['Language Skill(s) (Check all that apply)'].id, ['English', 'French']);
  bank.answer(asked['Are you legally authorized to work in Canada?'].id, 'Yes');

  // Filled from the bank: our answers win over the résumé parser, and the location is Lever's own suggestion.
  const draft = await api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'lever', formUrl: formUrl(apps.sent), answers });
  assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
  const filled = Object.fromEntries(draft.body.manifest.filled.map(entry => [entry.field, entry.value]));
  assert.equal(filled.name, 'Ada Lovelace', 'the résumé parser does not get the last word');
  assert.equal(filled.phone, '000 PARSED', 'an optional field nobody answered shows what the site put there');
  assert.equal(filled.location, 'Toronto, ON, CAN');
  assert.equal(JSON.parse(filled.selectedLocation ?? '"skipped"'), 'skipped', 'hidden fields are not reported');
  assert.equal(filled[`cards[${LANGS}][field0]`], JSON.stringify(['English', 'French']));
  assert.equal(filled[`cards[${AUTH}][field0]`], 'Yes');
  assert.ok(record.parses >= 1, 'the résumé was uploaded before the fields were filled');
  assert.equal(record.posts.length, 0, 'preparing never posts the form');

  // Approved and sent: Lever's button-type submit, then its thank-you page.
  const approve = async ({ attemptId }, applicationId) => {
    const pkg = (await api(`/api/applications/${applicationId}/package`)).body;
    const approved = await api(`/api/attempts/${attemptId}/approve`, { expectedManifestHash: pkg.attempt.manifest.manifestHash, reason: 'Reviewed' });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
  };
  await approve(draft.body, apps.sent);
  const sent = await api(`/api/attempts/${draft.body.attemptId}/submit`, {});
  assert.equal(sent.body.outcome, 'submitted', JSON.stringify(sent.body));
  assert.equal(record.posts.length, 1, 'sent exactly once');
  const post = record.posts[0];
  assert.equal(post.fields.name, 'Ada Lovelace');
  assert.equal(post.fields.location, 'Toronto, ON, CAN');
  assert.equal(JSON.parse(post.fields.selectedLocation).name, 'Toronto, ON, CAN', 'the suggestion was picked, not just typed');
  assert.deepEqual(post.fields[`cards[${LANGS}][field0]`], ['English', 'French']);
  assert.equal(post.fields[`cards[${AUTH}][field0]`], 'Yes');
  assert.equal(post.file.sha256, sha256(resumeText), 'the exact résumé');
  const receipt = await app.inject({ url: `/api/receipts/${sent.body.receiptHash}`, headers: { authorization: `Bearer ${config.token}` } });
  assert.match(receipt.body, /Application submitted!/, 'the receipt is the site\'s own confirmation');

  // A puzzle instead of a send: the window is handed to a person, the dashboard says so, and
  // once it is solved the site posts and the send finishes with its receipt.
  const prepared = async (name, server = api) => {
    const draft = await server(`/api/applications/${apps[name]}/prepare`, { adapterId: 'lever', formUrl: formUrl(apps[name], true), answers });
    assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
    await approve(draft.body, apps[name]);
    return draft.body.attemptId;
  };
  const live = async () => (await api('/api/challenges')).body.challenges;
  const solvedAttempt = await prepared('solved');
  const sending = api(`/api/attempts/${solvedAttempt}/submit`, {});
  for (let i = 0; i < 60 && !(await live()).length; i++) await new Promise(resolve => setTimeout(resolve, 100));
  const [handedOff] = await live();
  assert.equal(handedOff?.applicationId, apps.solved, 'the dashboard shows which application is waiting on you');
  assert.equal(handedOff.company, "Acme");
  assert.equal(record.posts.length, 1, 'nothing is posted while the puzzle is up');
  const pages = await (await browser.ensure()).pages();
  await pages.find(page => page.url().includes('puzzle')).evaluate(() => window.solvePuzzle());
  const solved = await sending;
  assert.equal(solved.body.outcome, 'submitted', JSON.stringify(solved.body));
  assert.equal(record.posts.length, 2);
  assert.deepEqual(await live(), [], 'the banner clears');
  const solvedEvents = store.db.prepare("SELECT kind,payload_json FROM events WHERE kind LIKE 'application.challenge_%' ORDER BY id").all().map(e => [e.kind, JSON.parse(e.payload_json).solved]);
  assert.deepEqual(solvedEvents, [['application.challenge_waiting', undefined], ['application.challenge_done', true]]);

  // Not solved in time: nothing was posted, it stays approved, and it says why.
  const unsolvedAttempt = await prepared('unsolved');
  const started = Date.now();
  const expired = await api(`/api/attempts/${unsolvedAttempt}/submit`, {});
  assert.equal(expired.body.blocked?.code, 'challenge_presented', JSON.stringify(expired.body));
  assert.match(expired.body.blocked.detail, /not solved within/);
  assert.ok(Date.now() - started >= WAIT_MS, 'it waited for the person');
  assert.equal(expired.body.state, 'approved', 'nothing was sent, so it can be sent again');
  assert.equal(record.posts.length, 2, 'the puzzle stopped the post');
  assert.deepEqual(await live(), []);

  // The site will not take it (flagged as spam): you say so, the send ends at once, nothing is
  // posted, and the application waits for you to apply yourself, its approval withdrawn.
  const flaggedAttempt = await prepared('flagged');
  const flaggedStarted = Date.now();
  const flagging = api(`/api/attempts/${flaggedAttempt}/submit`, {});
  for (let i = 0; i < 60 && !(await live()).length; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal((await api(`/api/applications/${apps.flagged}/not-sent`, { reason: 'flagged as spam' })).status, 200);
  const flagged = await flagging;
  assert.equal(flagged.body.blocked?.code, 'not_sent_apply_yourself', JSON.stringify(flagged.body));
  assert.ok(Date.now() - flaggedStarted < WAIT_MS, 'it did not wait out the puzzle');
  assert.equal(flagged.body.state, 'cancelled');
  assert.equal(record.posts.length, 2, 'nothing was posted');
  assert.deepEqual(await live(), []);
  const flaggedCase = store.db.prepare('SELECT state, block_reason, current_stage FROM applications WHERE id=?').get(apps.flagged);
  assert.deepEqual({ ...flaggedCase }, { state: 'needs_input', block_reason: 'apply_yourself: flagged as spam', current_stage: 'apply_yourself' });
  assert.equal((await api(`/api/applications/${apps.flagged}/not-sent`, { reason: 'again' })).status, 404, 'only a waiting send can be ended');

  // Headless, nobody can see the window: it stops at once.
  const headlessAttempt = await prepared('headless', call(headless));
  const stopped = await call(headless)(`/api/attempts/${headlessAttempt}/submit`, {});
  assert.equal(stopped.body.blocked?.code, 'challenge_presented');
  assert.doesNotMatch(stopped.body.blocked.detail, /not solved within/);
  assert.equal(record.posts.length, 2);
  console.log('lever acceptance: ALL PASS');
} finally {
  await app.close().catch(() => undefined);
  await browser.close();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
