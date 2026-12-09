// Workable acceptance: a real supervised browser prepares and sends a local form laid out the way
// Workable lays out its hosted form, behaving like the React app it is (state only from the
// events React listens for). A cookie dialog's backdrop covers the page until declined; labels
// come from aria-labelledby with the "*" in a separate span; ids are generated afresh on each
// load (the résumé input is found by its data-ui); Yes/No questions are radiogroups; a pick-only
// dropdown lists its options only while open; the form posts by script and thanks you in place.
// Nothing here contacts Workable.
// Build first: npm run build && JOBS_BROWSER_EXECUTABLE=<chrome> node acceptance/workable.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the Workable acceptance'); process.exit(0); }
const { atsService, resumeText } = await import('./ats-support.mjs');

const page = () => {
  const r = () => Math.random().toString(36).slice(2, 10); // fresh ids on every load, as React renders them
  const ids = { resume: r(), first: r(), q: r(), notice: r(), gdpr: r() };
  const star = '<span><strong>*</strong></span>';
  return `<!doctype html><html><head><style>
  .backdrop{position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:10}.cookie{position:fixed;bottom:0;left:0;right:0;z-index:11;background:#fff;padding:8px}
  [role=listbox][hidden]{display:none}</style></head><body>
<form data-ui="application-form">
  <label><span>${star}<span id="${ids.first}_label"><strong>First name</strong></span></span>
    <input id="${ids.first}" name="firstname" aria-labelledby="${ids.first}_label" aria-required="true" required type="text"></label>
  <label><span>${star}<span id="em_label_${ids.first}"><strong>Email</strong></span></span>
    <input id="em${ids.first}" name="email" aria-labelledby="em_label_${ids.first}" required type="email"></label>
  <div><span>${star}<span id="${ids.resume}_label"><strong>Resume</strong><svg><text>SVGs not supported by this browser.</text></svg></span></span>
    <label for="input_files_input_${ids.resume}" id="description_input_${ids.resume}">Choose file</label>
    <input data-ui="resume" tabindex="-1" id="input_files_input_${ids.resume}" type="file" aria-labelledby="${ids.resume}_label description_input_${ids.resume}" required style="opacity:0;position:absolute;width:1px;height:1px"></div>
  <div><span>${star}<span id="${ids.q}_label"><strong>Can you confirm that everything in this application is true?</strong></span></span>
    <fieldset role="radiogroup" data-ui="QA_1" aria-labelledby="${ids.q}_label">
      <div role="radio" aria-checked="false"><label><input aria-required="true" required id="${ids.q}y" tabindex="-1" aria-hidden="true" type="radio" name="QA_1" value="true"><span>YES</span></label></div>
      <div role="radio" aria-checked="false"><label><input aria-required="true" required id="${ids.q}n" tabindex="-1" aria-hidden="true" type="radio" name="QA_1" value="false"><span>NO</span></label></div></fieldset></div>
  <div data-ui="CA_2" data-input-type="select"><span><span id="CA_2_label"><strong>Notice period / availability</strong></span></span>
    <label><input id="input_CA_2_input" role="combobox" aria-haspopup="listbox" aria-expanded="false" aria-controls="input_CA_2_listbox" aria-labelledby="CA_2_label" placeholder="Select an option…" type="text" value="" readonly="true"></label>
    <input name="CA_2" tabindex="-1" aria-hidden="true" value="" style="opacity:0;position:absolute;width:1px;height:1px">
    <div role="listbox" id="input_CA_2_listbox" hidden></div></div>
  <label><label data-ui="gdpr"><div role="checkbox" aria-checked="false"><input tabindex="-1" aria-hidden="true" type="checkbox" name="gdpr"></div>
    <span id="checkbox_label_${ids.gdpr}"><span>I accept the Privacy Notice.</span></span></label></label>
  <button data-ui="apply-button" type="submit">Submit application</button>
</form>
<div class="backdrop" data-ui="backdrop"></div>
<div class="cookie" data-ui="cookie-consent"><p>We use cookies.</p>
  <button data-ui="cookie-consent-accept">Accept all</button><button data-ui="cookie-consent-decline">Decline all</button></div>
<script>
const tracked = new WeakMap();
const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
for (const el of document.querySelectorAll('input[type=text], input[type=email]')) {
  Object.defineProperty(el, 'value', { get() { return proto.get.call(this); }, set(v) { tracked.set(this, v); proto.set.call(this, v); } });
}
const state = { answers: {}, resume: null, cookies: null };
document.addEventListener('input', event => {
  const el = event.target;
  if (!el.name || el.type === 'file' || el.type === 'radio' || el.type === 'checkbox') return;
  const now = proto.get.call(el);
  if (tracked.get(el) === now) return; // React: not a change
  tracked.set(el, now); state.answers[el.name] = now;
});
document.addEventListener('change', event => {
  const el = event.target;
  if (el.type === 'radio' && el.checked) state.answers[el.name] = el.value;
  if (el.type === 'checkbox') state.answers[el.name] = el.checked;
});
for (const button of document.querySelectorAll('.cookie button')) button.addEventListener('click', () => {
  state.cookies = button.dataset.ui; document.querySelector('.backdrop').remove(); document.querySelector('.cookie').remove();
});
// The pick-only dropdown: opened by Arrow Down or a click, options drawn only while open.
const notice = document.getElementById('input_CA_2_input'), list = document.getElementById('input_CA_2_listbox');
const open = () => {
  list.innerHTML = ['Available immediately', '1 week', '2 weeks'].map(o => '<div role="option">' + o + '</div>').join('');
  list.hidden = false; notice.setAttribute('aria-expanded', 'true');
};
const close = () => { list.hidden = true; list.innerHTML = ''; notice.setAttribute('aria-expanded', 'false'); };
notice.addEventListener('keydown', e => { if (e.key === 'ArrowDown') open(); if (e.key === 'Escape') close(); });
notice.addEventListener('click', open);
list.addEventListener('click', e => {
  const option = e.target.closest('[role=option]'); if (!option) return;
  proto.set.call(notice, option.textContent); state.answers.CA_2 = option.textContent; close();
});
document.querySelector('[data-ui=resume]').addEventListener('change', async e => {
  const file = e.target.files[0];
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  state.resume = { name: file.name, sha256: Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('') };
});
document.querySelector('form').addEventListener('submit', async e => {
  e.preventDefault();
  await fetch('/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state) });
  document.body.innerHTML = '<h2>Thank you for applying!</h2><p>Your application was submitted successfully.</p>';
});
</script></body></html>`;
};

const posts = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/acme/j/ABC123/apply/') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return response.end(page()); }
  if (request.method === 'POST' && url.pathname === '/submit') {
    let body = ''; request.on('data', c => { body += c; });
    return request.on('end', () => { posts.push(JSON.parse(body)); response.writeHead(200); response.end('{}'); });
  }
  response.writeHead(404); response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const service = await atsService({ chrome, adapterId: 'workable', names: ['sent'], siteUrl: origin });
const { apps, api, bank } = service;
const prepare = () => api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'workable', formUrl: `${origin}/acme/j/ABC123/apply/`,
  answers: { firstname: 'Ada', email: 'ada@example.test' } });

try {
  const waiting = await prepare();
  assert.equal(waiting.body.code, 'unanswered_questions', JSON.stringify(waiting.body));
  const asked = Object.fromEntries(bank.list().map(q => [q.question, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Can you confirm that everything in this application is true?', 'I accept the Privacy Notice.', 'Notice period / availability'],
    'labels from aria-labelledby; the cookie dialog and the dropdown\'s hidden value are not questions');
  const confirm = asked['Can you confirm that everything in this application is true?'];
  assert.deepEqual([confirm.answerType, confirm.options], ['radio', ['YES', 'NO']]);
  const notice = asked['Notice period / availability'];
  assert.deepEqual([notice.answerType, notice.options], ['select', ['Available immediately', '1 week', '2 weeks']], 'the dropdown was opened to read its options');
  assert.match(waiting.body.detail, /Can you confirm/, 'a leading "*" marks a required question');
  bank.answer(confirm.id, 'YES');
  bank.answer(notice.id, '2 weeks');
  bank.answer(asked['I accept the Privacy Notice.'].id, 'true');

  const draft = await prepare();
  assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
  const filled = Object.fromEntries(draft.body.manifest.filled.map(entry => [entry.field, entry.value]));
  assert.equal(filled.input_CA_2_input, '2 weeks', 'the dropdown shows the chosen option');
  assert.equal(draft.body.manifest.uploads[0].field, 'resume', 'the résumé input is keyed by its data-ui, not its fresh id');

  await service.approve(draft.body, apps.sent);
  const sent = await service.send(draft.body.attemptId);
  assert.equal(sent.body.outcome, 'submitted', JSON.stringify(sent.body));
  assert.equal(posts.length, 1);
  const post = posts[0];
  assert.equal(post.cookies, 'cookie-consent-decline', 'the cookie dialog was declined, never accepted');
  assert.deepEqual(post.answers, { firstname: 'Ada', email: 'ada@example.test', QA_1: 'true', CA_2: '2 weeks', gdpr: true });
  assert.equal(post.resume.sha256, createHash('sha256').update(resumeText).digest('hex'));
  assert.match(await service.receipt(sent.body.receiptHash), /Thank you for applying/);
  console.log('workable acceptance: ALL PASS');
} finally {
  await service.close();
  server.close();
}
