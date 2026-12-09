// Recruitee acceptance: a real supervised browser prepares and sends a local form laid out the way
// a Recruitee careers site on a company's own domain lays it out: a Cookiebot dialog covering the
// page whose first screen has no decline (only "Manage preferences" and "Allow all"), a company
// notice over the form closed with "×", dotted field names, Yes/No questions, a required consent
// and a test-id'd submit. The adapter is not named and the host is not Recruitee's: it is known
// from the source the job came from. Nothing here contacts Recruitee.
// Build first: npm run build && JOBS_BROWSER_EXECUTABLE=<chrome> node acceptance/recruitee.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the Recruitee acceptance'); process.exit(0); }
const { atsService, resumeText } = await import('./ats-support.mjs');

const Q = 'candidate.openQuestionAnswers.7850364.flag';
const form = `<!doctype html><html><head><style>
  #CybotCookiebotDialog{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:20}#popupModal{position:fixed;inset:0;background:rgba(0,0,0,.3);z-index:10}
  .details{display:none}.details.open{display:block}</style></head><body>
<form id="offer-application-form">
  <label for="name">Full name *</label><input id="name" name="candidate.name" required>
  <label for="email">Email address *</label><input id="email" type="email" name="candidate.email" required>
  <label for="cv">CV or resume *</label><input id="cv" type="file" name="candidate.cv" required>
  <fieldset><legend>Do you speak French at C2 level? *</legend>
    <label><input type="radio" name="${Q}" value="true" required> Yes</label><label><input type="radio" name="${Q}" value="false"> No</label></fieldset>
  <label><input type="checkbox" name="candidate.agreements.0.consent" required> We value your privacy. I agree to the processing of my data. *</label>
  <button type="submit" data-testid="submit-application-form-button">Send</button>
</form>
<div id="popupModal"><div id="popupModalContent"><button onclick="closeModal()">×</button><h2>Please watch out for recruitment scams</h2></div></div>
<div id="CybotCookiebotDialog"><p>This website uses cookies</p>
  <div class="details"><label><input type="checkbox" id="CybotNecessary" checked disabled> Necessary</label>
    <label><input type="checkbox" id="CybotStatistics" checked> Statistics</label><label><input type="checkbox" id="CybotMarketing"> Marketing</label>
    <button id="CybotCookiebotDialogBodyButtonDecline">Allow selection</button></div>
  <button id="CybotCookiebotDialogBodyLevelButtonCustomize">Manage preferences</button>
  <button id="CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll">Allow all</button></div>
<script>
let consent = null;
function closeModal() { document.getElementById('popupModal').remove(); }
document.getElementById('CybotCookiebotDialogBodyLevelButtonCustomize').onclick = () => document.querySelector('.details').classList.add('open');
document.getElementById('CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll').onclick = () => { consent = 'all'; document.getElementById('CybotCookiebotDialog').remove(); };
document.getElementById('CybotCookiebotDialogBodyButtonDecline').onclick = () => {
  consent = { statistics: document.getElementById('CybotStatistics').checked, marketing: document.getElementById('CybotMarketing').checked };
  document.getElementById('CybotCookiebotDialog').remove();
};
const state = {};
document.getElementById('cv').addEventListener('change', async e => {
  const file = e.target.files[0];
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  state.cv = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
});
document.querySelector('form').addEventListener('submit', async e => {
  e.preventDefault();
  const data = Object.fromEntries(new FormData(e.target)); delete data['candidate.cv'];
  await fetch('/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...data, ...state, consent }) });
  document.body.innerHTML = '<h1>Thank you for applying!</h1>';
});
</script></body></html>`;

const posts = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/o/customer-success-manager/c/new') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return response.end(form); }
  if (request.method === 'POST' && url.pathname === '/submit') {
    let body = ''; request.on('data', c => { body += c; });
    return request.on('end', () => { posts.push(JSON.parse(body)); response.writeHead(200); response.end('{}'); });
  }
  response.writeHead(404); response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const service = await atsService({ chrome, adapterId: 'recruitee', names: ['sent'], siteUrl: origin });
const { apps, api, bank, store } = service;
// The job came from a Recruitee source: that is how its adapter is known on a company's own domain.
const now = new Date().toISOString();
store.db.prepare("INSERT INTO sources(id,adapter_id,source_key,config_json,enabled,created_at,updated_at) VALUES('src-r','recruitee','acme','{}',1,?,?)").run(now, now);
const jobId = store.db.prepare('SELECT job_id FROM applications WHERE id=?').get(apps.sent).job_id;
store.db.prepare("INSERT INTO job_aliases(id,job_id,source_id,external_id,original_url,discovered_at) VALUES('alias-r',?,'src-r','2859976','u',?)").run(jobId, now);
const prepare = () => api(`/api/applications/${apps.sent}/prepare`, { formUrl: `${origin}/o/customer-success-manager/c/new`,
  answers: { 'candidate.name': 'Ada Lovelace', 'candidate.email': 'ada@example.test' } });

try {
  const waiting = await prepare();
  assert.equal(waiting.body.code, 'unanswered_questions', JSON.stringify(waiting.body));
  const asked = Object.fromEntries(bank.list().map(q => [q.question, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Do you speak French at C2 level?', 'We value your privacy. I agree to the processing of my data.'],
    'the cookie dialog\'s switches are not questions');
  bank.answer(asked['Do you speak French at C2 level?'].id, 'No');
  bank.answer(asked['We value your privacy. I agree to the processing of my data.'].id, 'true');

  const draft = await prepare();
  assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
  assert.equal(store.db.prepare('SELECT adapter_id FROM application_attempts WHERE id=?').get(draft.body.attemptId).adapter_id, 'recruitee', 'the adapter came from the job\'s source');

  await service.approve(draft.body, apps.sent);
  const sent = await service.send(draft.body.attemptId);
  assert.equal(sent.body.outcome, 'submitted', JSON.stringify(sent.body));
  assert.equal(posts.length, 1);
  const post = posts[0];
  assert.deepEqual(post.consent, { statistics: false, marketing: false }, 'cookies: only the necessary ones, via the preferences screen; never "Allow all"');
  assert.equal(post[Q], 'false');
  assert.equal(post['candidate.agreements.0.consent'], 'on');
  assert.equal(post['candidate.name'], 'Ada Lovelace');
  assert.equal(post.cv, createHash('sha256').update(resumeText).digest('hex'));
  assert.match(await service.receipt(sent.body.receiptHash), /Thank you for applying/);
  console.log('recruitee acceptance: ALL PASS');
} finally {
  await service.close();
  server.close();
}
