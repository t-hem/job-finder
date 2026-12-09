// Personio acceptance: a real supervised browser prepares and sends a local form laid out the way
// Personio lays out its hosted form: a script-posted form; "First" and "Last" inside a "Name *"
// group; labels ending "* (required)"; dropdowns whose option values are codes; a checkbox group;
// a date field; a CV input behind an "Add file" button; a thank-you shown in place.
// Nothing here contacts Personio.
// Build first: npm run build && JOBS_BROWSER_EXECUTABLE=<chrome> node acceptance/personio.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the Personio acceptance'); process.exit(0); }
const { atsService, resumeText } = await import('./ats-support.mjs');

const req = '<span aria-hidden="true">*</span><span> (required)</span>';
const form = `<!doctype html><html><body>
<form method="get">
  <div role="group" aria-labelledby="name-group-label"><span id="name-group-label">Name${req}</span>
    <label for="field-first_name">First</label><input id="field-first_name" type="text" placeholder="First" name="first_name">
    <label for="field-last_name">Last</label><input id="field-last_name" type="text" placeholder="Last" name="last_name"></div>
  <label for="field-email">Email${req}</label><input id="field-email" type="email" name="email">
  <label for="field-english">Your English level (CEFR)${req}</label>
  <select name="language_skills_english" id="field-english"><option value="" selected>Please select</option>
    <option value="opt_b2_upper_intermediate">B2 (Upper Intermediate)</option><option value="opt_c1_advanced">C1 (Advanced)</option><option value="opt_c2_mastery">C2 (Mastery)</option></select>
  <fieldset><legend>Preferred Work Location</legend>
    <label><input type="checkbox" name="preferred_work_location" value="amsterdam"> Amsterdam</label>
    <label><input type="checkbox" name="preferred_work_location" value="berlin"> Berlin</label>
    <label><input type="checkbox" name="preferred_work_location" value="london"> London</label></fieldset>
  <label for="field-available">Available from</label><input id="field-available" type="date" name="application.available_from">
  <div><span>Upload CV</span><button type="button">Add file</button><input type="file" name="documents.cv" style="display:none"></div>
  <button type="submit">Submit Application</button>
</form>
<script>
const state = {};
document.querySelector('[name="documents.cv"]').addEventListener('change', async e => {
  const file = e.target.files[0];
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  state.cv = { name: file.name, sha256: Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('') };
});
document.querySelector('form').addEventListener('submit', async e => {
  e.preventDefault();
  const data = new FormData(e.target);
  for (const key of new Set(data.keys())) if (key !== 'documents.cv') state[key] = data.getAll(key).length > 1 || key === 'preferred_work_location' ? data.getAll(key) : data.get(key);
  await fetch('/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state) });
  document.body.innerHTML = '<h1>Thank you for your application!</h1>';
});
</script></body></html>`;

const posts = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/job/2919711/apply') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return response.end(form); }
  if (request.method === 'POST' && url.pathname === '/submit') {
    let body = ''; request.on('data', c => { body += c; });
    return request.on('end', () => { posts.push(JSON.parse(body)); response.writeHead(200); response.end('{}'); });
  }
  response.writeHead(404); response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const service = await atsService({ chrome, adapterId: 'personio', names: ['sent'], siteUrl: origin });
const { apps, api, bank } = service;
const prepare = () => api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'personio', formUrl: `${origin}/job/2919711/apply`,
  answers: { email: 'ada@example.test' } });

try {
  const waiting = await prepare();
  assert.equal(waiting.body.code, 'unanswered_questions', JSON.stringify(waiting.body));
  const asked = Object.fromEntries(bank.list().map(q => [q.question, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Available from', 'Name: First', 'Name: Last', 'Preferred Work Location', 'Your English level (CEFR)']);
  assert.match(waiting.body.detail, /Name: First; Name: Last|Name: Last; Name: First/, 'the group\'s "*" makes both names required');
  const english = asked['Your English level (CEFR)'];
  assert.deepEqual([english.answerType, english.options], ['select', ['B2 (Upper Intermediate)', 'C1 (Advanced)', 'C2 (Mastery)']], 'a dropdown is offered by its text, not its codes');
  bank.answer(asked['Name: First'].id, 'Ada');
  bank.answer(asked['Name: Last'].id, 'Lovelace');
  bank.answer(english.id, 'C2 (Mastery)');
  bank.answer(asked['Preferred Work Location'].id, ['Berlin', 'London']);
  bank.answer(asked['Available from'].id, '2027-01-15');

  const draft = await prepare();
  assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
  const filled = Object.fromEntries(draft.body.manifest.filled.map(entry => [entry.field, entry.value]));
  assert.equal(filled.language_skills_english, 'C2 (Mastery)', 'the page shows the chosen text');
  assert.equal(draft.body.manifest.uploads[0].field, 'documents.cv');

  await service.approve(draft.body, apps.sent);
  const sent = await service.send(draft.body.attemptId);
  assert.equal(sent.body.outcome, 'submitted', JSON.stringify(sent.body));
  assert.equal(posts.length, 1);
  const post = posts[0];
  assert.equal(post.language_skills_english, 'opt_c2_mastery', 'the site gets its own code for the chosen text');
  assert.deepEqual(post.preferred_work_location, ['berlin', 'london']);
  assert.deepEqual([post.first_name, post.last_name, post.email, post['application.available_from']], ['Ada', 'Lovelace', 'ada@example.test', '2027-01-15']);
  assert.equal(post.cv.sha256, createHash('sha256').update(resumeText).digest('hex'));
  assert.match(await service.receipt(sent.body.receiptHash), /Thank you for your application/);
  console.log('personio acceptance: ALL PASS');
} finally {
  await service.close();
  server.close();
}
