// Breezy acceptance: a real supervised browser prepares and sends a local form laid out the way
// Breezy lays out its hosted form: an AngularJS page (state from input and click events),
// placeholder-only and section-header titles, questions in li.question with a hidden "*" on the
// optional ones, EEO radios whose labels differ from their values, a honeypot field no person
// sees, a hidden résumé input and a button-type submit. Nothing here contacts Breezy.
// Build first: npm run build && JOBS_BROWSER_EXECUTABLE=<chrome> node acceptance/breezy.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the Breezy acceptance'); process.exit(0); }
const { atsService, resumeText, answerAs } = await import('./ats-support.mjs');

const Q0 = 'section_1681415054063_question_0', Q1 = 'section_1681415054063_question_1';
const question = (name, title, required, options) => `<li class="question"><div class="multiplechoice"><h3><span>${title}</span><span class="${required ? '' : 'ng-hide '}required" title="Required">*</span></h3>
<ul class="options">${options.map(o => `<li class="option"><label><input type="radio" name="${name}" value="${o}" ${required ? 'required' : ''}><span>${o}</span></label></li>`).join('')}</ul></div></li>`;
const form = `<!doctype html><html><head><style>.ng-hide{display:none}</style></head><body>
<form name="form" novalidate>
<div data-section="application">
  <div class="section-header"><div class="file-input-container"><input id="main-attachment" name="cResume" style="display:none" type="file"></div></div>
  <div class="section"><div class="section-header"><h2>Personal Details</h2></div>
    <h3><span>Full Name</span><span class="required">*</span></h3><input required placeholder="Full Name" type="text" name="cName">
    <h3><span>Email Address</span><span class="required">*</span></h3><input required placeholder="Email Address" type="email" name="cEmail"></div>
  <div class="section"><div class="section-header">Cover Letter<span class="required">*</span></div><textarea class="description" name="cCoverLetter" required></textarea></div>
  <div class="apply-field-extra" aria-hidden="true" style="position:absolute;left:-9999px;height:0;overflow:hidden;opacity:0"><label for="hp_7f2b"></label><input id="hp_7f2b" tabindex="-1" type="text" name="hp_7f2b"></div>
</div>
<div data-section="1681415054063"><div class="section questions"><ul>
  ${question(Q0, 'Can you work weekends?', true, ['Yes', 'No'])}
  ${question(Q1, 'Anything you want to add?', false, ['Nothing', 'Something'])}
</ul></div></div>
<div data-section="eeoc"><div class="section questions"><ul><li class="question"><div class="multiplechoice"><h3>Gender</h3><ul class="options">
  <li class="option"><input required id="gender_male" type="radio" value="male" name="gender"><label for="gender_male"><span>Male</span></label></li>
  <li class="option"><input required id="gender_female" type="radio" value="female" name="gender"><label for="gender_female"><span>Female</span></label></li>
  <li class="option"><input required id="gender_no" type="radio" value="unspecified" name="gender"><label for="gender_no"><span>I don't wish to answer</span></label></li>
</ul></div></li></ul></div></div>
<button class="button green large" type="button" ng-click="apply()">Submit Application</button>
</form>
<script>
const state = {};
document.addEventListener('input', e => { if (e.target.name && e.target.type !== 'radio' && e.target.type !== 'file') state[e.target.name] = e.target.value; });
document.addEventListener('click', e => { const r = e.target.closest('input[type=radio]'); if (r) state[r.name] = r.value; });
document.querySelector('[name=cResume]').addEventListener('change', async e => {
  const file = e.target.files[0];
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  state.resume = { name: file.name, sha256: Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('') };
});
document.querySelector("[ng-click='apply()']").addEventListener('click', async () => {
  state.hp_7f2b = document.querySelector('[name=hp_7f2b]').value;
  await fetch('/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state) });
  location.href = location.pathname + '/success';
});
</script></body></html>`;
const success = '<!doctype html><html><body><h2>Your application has been submitted!</h2><p>Thanks for applying.</p></body></html>';

const posts = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const html = body => { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(body); };
  if (url.pathname === '/p/abc123-engineer/apply') return html(form);
  if (url.pathname === '/p/abc123-engineer/apply/success') return html(success);
  if (request.method === 'POST' && url.pathname === '/submit') {
    let body = ''; request.on('data', c => { body += c; });
    return request.on('end', () => { posts.push(JSON.parse(body)); response.writeHead(200); response.end('{}'); });
  }
  response.writeHead(404); response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const service = await atsService({ chrome, adapterId: 'breezy', names: ['sent'], siteUrl: origin });
const { apps, api, bank } = service;
const prepare = () => api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'breezy', formUrl: `${origin}/p/abc123-engineer/apply`,
  answers: { cName: 'Ada Lovelace', cEmail: 'ada@example.test' } });

try {
  const waiting = await prepare();
  assert.equal(waiting.body.code, 'unanswered_questions', JSON.stringify(waiting.body));
  const asked = Object.fromEntries(bank.list().map(q => [q.question, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Anything you want to add?', 'Can you work weekends?', 'Cover Letter', 'Gender'],
    'titles from section headers and h3s; the honeypot is never a question');
  assert.deepEqual(asked.Gender.options, ['Male', 'Female', "I don't wish to answer"], 'options as a person reads them, not the site\'s codes');
  assert.doesNotMatch(waiting.body.detail, /Anything you want to add/, 'a hidden "*" does not make a question required');
  bank.answer(asked['Can you work weekends?'].id, 'Yes');
  bank.answer(asked.Gender.id, "I don't wish to answer");
  answerAs(bank, asked['Cover Letter'], 'Dear Acme, ...');

  const draft = await prepare();
  assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
  const filled = Object.fromEntries(draft.body.manifest.filled.map(entry => [entry.field, entry.value]));
  assert.equal(filled.gender, "I don't wish to answer");
  assert.equal(filled.hp_7f2b, undefined, 'the honeypot is not part of the application');
  assert.equal(draft.body.manifest.uploads[0].field, 'cResume');

  await service.approve(draft.body, apps.sent);
  const sent = await service.send(draft.body.attemptId);
  assert.equal(sent.body.outcome, 'submitted', JSON.stringify(sent.body));
  assert.equal(posts.length, 1);
  const post = posts[0];
  assert.equal(post.hp_7f2b, '', 'the honeypot stayed empty');
  assert.equal(post.gender, 'unspecified', 'the site gets its own value for the chosen label');
  assert.equal(post[Q0], 'Yes');
  assert.equal(post[Q1], undefined, 'an optional question nobody answered is left alone');
  assert.equal(post.cName, 'Ada Lovelace');
  assert.equal(post.cCoverLetter, 'Dear Acme, ...');
  assert.equal(post.resume.sha256, createHash('sha256').update(resumeText).digest('hex'));
  assert.match(await service.receipt(sent.body.receiptHash), /has been submitted/);
  console.log('breezy acceptance: ALL PASS');
} finally {
  await service.close();
  server.close();
}
