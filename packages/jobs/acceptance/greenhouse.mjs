// Greenhouse acceptance: a real supervised browser prepares and sends a local form laid out the
// way Greenhouse's job-boards forms are: a React app (state from events, React's value tracking),
// dropdowns that are React-Select widgets whose options exist only once opened, a public questions
// API that names each dropdown's options, a phone widget with its own country search, a hidden
// résumé input and a /confirmation page. Nothing here contacts Greenhouse.
// Build first: npm run build && JOBS_BROWSER_EXECUTABLE=<chrome> node acceptance/greenhouse.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the Greenhouse acceptance'); process.exit(0); }
const { atsService, resumeText, answerAs } = await import('./ats-support.mjs');

const SPONSOR = 'question_111', LANGS = 'question_222', WHY = 'question_333';
// A lone required box the API calls a multiple choice with one option (Cloudflare's "Acknowledge/Confirm").
const ACK = 'question_444[]', ACK_Q = 'I confirm that everything in this application is accurate.', ACK_BOX = 'Acknowledge/Confirm';
const sponsorOptions = ['No', 'Yes, H-1B transfer', 'Yes, new sponsorship'], langOptions = ['English', 'French', 'Spanish'];
// A React-Select widget: the options are drawn only when it is opened.
const select = (id, label, multi) => `<div class="field"><label id="${id}-label" for="${id}">${label}<span aria-hidden="true">*</span></label>
<div class="select__control" data-multi="${multi}"><div class="select__value-container"></div><div class="select__input-container"><input class="select__input" role="combobox" type="text" id="${id}" aria-required="true" autocomplete="off"></div></div></div>`;
const form = `<!doctype html><html><body><h1>Apply</h1>
<form id="application-form">
<div class="field"><label for="first_name">First Name<span>*</span></label><input id="first_name" type="text" aria-required="true"></div>
<div class="field"><label for="email">Email<span>*</span></label><input id="email" type="text" aria-required="true"></div>
<div class="field phone"><label for="phone">Phone</label><input id="phone" type="tel">
  <div class="iti"><input type="search" id="iti-0__search-input" placeholder="Search"><ul><li role="option" class="iti__country">Canada+1</li><li role="option" class="iti__country">Yes+99</li></ul></div></div>
<div class="field"><label for="resume">Resume/CV<span>*</span></label><button type="button">Attach</button><input type="file" id="resume" style="display:none"></div>
${select(SPONSOR, 'Will you now or in the future require sponsorship?', false)}
${select(LANGS, 'Which languages do you speak?', true)}
<div class="field"><input type="checkbox" id="ack" name="${ACK}" value="1" aria-required="true"><label for="ack">${ACK_BOX}</label></div>
<div class="field"><label for="${WHY}">Why GitLab?<span>*</span></label><textarea id="${WHY}" aria-required="true"></textarea></div>
<button type="submit" class="btn btn--pill">Submit application</button>
</form>
<script>
const options = { ${SPONSOR}: ${JSON.stringify(sponsorOptions)}, ${LANGS}: ${JSON.stringify(langOptions)} };
const tracked = new WeakMap();
const native = el => Object.getOwnPropertyDescriptor(el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value');
for (const el of document.querySelectorAll('input[type=text], input[type=tel], textarea')) {
  const d = native(el);
  Object.defineProperty(el, 'value', { get() { return d.get.call(this); }, set(v) { tracked.set(this, v); d.set.call(this, v); } });
}
const state = { answers: {}, resume: null };
document.addEventListener('input', event => {
  const el = event.target;
  if (el.type === 'checkbox') { state.answers[el.name] = el.checked; return; }
  if (el.classList.contains('select__input') || el.type === 'search' || el.type === 'file') return;
  const now = native(el).get.call(el);
  if (tracked.get(el) === now) return; // React: not a change
  tracked.set(el, now);
  state.answers[el.id] = now;
});
for (const control of document.querySelectorAll('.select__control')) {
  const input = control.querySelector('.select__input'), multi = control.dataset.multi === 'true';
  const chosen = [];
  const draw = () => {
    control.querySelector('.select__value-container').innerHTML = chosen.map(c => multi ? '<div class="select__multi-value"><div class="select__multi-value__label">' + c + '</div></div>' : '<div class="select__single-value">' + c + '</div>').join('');
  };
  const open = () => {
    control.querySelector('.select__menu')?.remove();
    const typed = native(input).get.call(input).toLowerCase();
    const menu = document.createElement('div'); menu.className = 'select__menu';
    for (const option of options[input.id].filter(o => o.toLowerCase().includes(typed) && !chosen.includes(o))) {
      const item = document.createElement('div'); item.className = 'select__option'; item.setAttribute('role', 'option'); item.textContent = option;
      item.addEventListener('click', () => {
        if (multi) chosen.push(option); else chosen.splice(0, chosen.length, option);
        state.answers[input.id] = multi ? [...chosen] : option;
        native(input).set.call(input, ''); menu.remove(); draw();
      });
      menu.appendChild(item);
    }
    control.appendChild(menu);
  };
  input.addEventListener('focus', () => setTimeout(open, 50));
  input.addEventListener('input', () => setTimeout(open, 50));
}
document.getElementById('resume').addEventListener('change', async event => {
  const file = event.target.files[0];
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  state.resume = { name: file.name, sha256: Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('') };
});
document.getElementById('application-form').addEventListener('submit', async event => {
  event.preventDefault();
  await fetch('/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state) });
  location.href = location.pathname + '/confirmation';
});
</script></body></html>`;
const confirmation = '<!doctype html><html><body><main><h1>Thank you for applying.</h1><p>Your application has been received.</p></main></body></html>';
// Shaped like boards-api.greenhouse.io/v1/boards/<board>/jobs/<id>?questions=true.
const questionsApi = { id: 123, title: 'Engineer', questions: [
  { label: 'First Name', required: true, fields: [{ name: 'first_name', type: 'input_text', values: [] }] },
  { label: 'Will you now or in the future require sponsorship?', required: true, fields: [{ name: SPONSOR, type: 'multi_value_single_select', values: sponsorOptions.map((label, value) => ({ label, value })) }] },
  { label: 'Which languages do you speak?', required: true, fields: [{ name: LANGS, type: 'multi_value_multi_select', values: langOptions.map((label, value) => ({ label, value })) }] },
  { label: ACK_Q, required: true, fields: [{ name: ACK, type: 'multi_value_multi_select', values: [{ label: ACK_BOX, value: 1 }] }] },
], location_questions: [], compliance: [] };

const posts = [];
let apiCalls = 0;
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const html = body => { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(body); };
  if (url.pathname === '/acme/jobs/123') return html(form);
  if (url.pathname === '/acme/jobs/123/confirmation') return html(confirmation);
  if (url.pathname === '/v1/boards/acme/jobs/123' && url.searchParams.get('questions') === 'true') { apiCalls++; response.writeHead(200, { 'Content-Type': 'application/json' }); return response.end(JSON.stringify(questionsApi)); }
  if (request.method === 'POST' && url.pathname === '/submit') {
    let body = ''; request.on('data', c => { body += c; });
    return request.on('end', () => { posts.push(JSON.parse(body)); response.writeHead(200); response.end('{}'); });
  }
  response.writeHead(404); response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const service = await atsService({ chrome, adapterId: 'greenhouse', names: ['sent'], siteUrl: origin });
const { apps, api, bank } = service;
const prepare = () => api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'greenhouse', formUrl: `${origin}/acme/jobs/123`,
  answers: { first_name: 'Ada', email: 'ada@example.test' }, adapterOptions: { questionsApi: origin } });

try {
  const waiting = await prepare();
  assert.equal(waiting.body.code, 'unanswered_questions', JSON.stringify(waiting.body));
  assert.ok(apiCalls >= 1, 'the questions API was read');
  const asked = Object.fromEntries(bank.list().map(q => [q.question, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Phone', 'Which languages do you speak?', 'Why GitLab?', 'Will you now or in the future require sponsorship?', ACK_Q].sort(),
    'the phone widget\'s country search is not a question, and the résumé is not one either');
  const sponsor = asked['Will you now or in the future require sponsorship?'], langs = asked['Which languages do you speak?'];
  assert.deepEqual([sponsor.answerType, sponsor.options], ['select', sponsorOptions], 'the dropdown asks with the options the API names');
  assert.deepEqual([langs.answerType, langs.options], ['checkboxes', langOptions]);
  bank.answer(sponsor.id, 'Yes, H-1B transfer');
  bank.answer(langs.id, ['English', 'Spanish']);
  assert.deepEqual([asked[ACK_Q].answerType, asked[ACK_Q].options], ['checkboxes', [ACK_BOX]], 'the lone box is asked as the API words it, with its one option');
  bank.answer(asked[ACK_Q].id, [ACK_BOX]);
  answerAs(bank, asked['Why GitLab?'], 'Open source, all remote.');

  const draft = await prepare();
  assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
  const filled = Object.fromEntries(draft.body.manifest.filled.map(entry => [entry.field, entry.value]));
  assert.equal(filled[SPONSOR], 'Yes, H-1B transfer', 'the widget shows the chosen option');
  assert.equal(filled[LANGS], JSON.stringify(['English', 'Spanish']));
  assert.equal(filled.first_name, 'Ada');
  assert.equal(filled[ACK], 'true', 'the lone box answered with its one option is ticked');
  assert.equal(posts.length, 0, 'preparing never sends');

  await service.approve(draft.body, apps.sent);
  const sent = await service.send(draft.body.attemptId);
  assert.equal(sent.body.outcome, 'submitted', JSON.stringify(sent.body));
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].answers, { first_name: 'Ada', email: 'ada@example.test', [SPONSOR]: 'Yes, H-1B transfer', [LANGS]: ['English', 'Spanish'], [WHY]: 'Open source, all remote.', [ACK]: true },
    'what the app recorded from the events it saw');
  assert.equal(posts[0].resume.sha256, createHash('sha256').update(resumeText).digest('hex'), 'the exact résumé');
  assert.match(await service.receipt(sent.body.receiptHash), /Thank you for applying/);
  console.log('greenhouse acceptance: ALL PASS');
} finally {
  await service.close();
  server.close();
}
