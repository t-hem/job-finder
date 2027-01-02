// Ashby acceptance: a real supervised browser prepares and sends a local form laid out the way
// Ashby lays out its hosted application form, and that behaves like the React app it is: the
// page keeps its own state, updated only from the events React listens for (with React's value
// tracking, so assigning `.value` alone is lost), and sends that state, not the DOM. Unnamed
// controls, Yes/No buttons over a hidden checkbox, a hidden résumé input behind a drop zone, a
// place box that takes only its own suggestions, and an in-place confirmation. Nothing here
// contacts Ashby. Build first: npm run build && JOBS_BROWSER_EXECUTABLE=<chrome> node acceptance/ashby.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomUUID } from 'node:crypto';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the Ashby acceptance'); process.exit(0); }
const { atsService, resumeText, answerAs } = await import('./ats-support.mjs');

// A form's own location question (ElevenLabs' "Location") on the same place box, under its own id.
const LOC = '6f1b584f-0000-4000-8000-0000000000c0', LOC_Q = 'Location';
const PHONE = '4b71793a-c95c-4cc9-9d06-02e6ef7c5777', YEARS = '3080cfba-13cc-4441-94b9-159da1278e66', WHY = '0086e069-bc0c-467b-8d38-c3f023146e79';
// Live Ashby ends a "choose all that apply" question's id with [] (question_7511624007[]).
const SIDE = 'cd6d83fc-f7b7-4c26-8102-34f04f18c4bd[]', SIDE_Q = 'Do you have any side businesses or board positions?';
// Radios with no value of their own (each reads "on"), named by their labels; one has none.
// Their names start with an id the page makes afresh on each load; the title's "for" stays.
const HUB = '7d2605b9-0000-4000-8000-00000000hub0', HUB_Q = 'Which office could you work from 3+ days per week?', HUB_NAME = `LOADID_${HUB}`;
const hubs = (options) => `<fieldset class="ashby-application-form-input-radio-group"><label class="_heading_x _required_f7cvd_91 ashby-application-form-question-title" for="${HUB}">${HUB_Q}</label>`
  + options.map((option, i) => `<div class="ashby-application-form-input-radio-group-option"><span><input type="radio" id="${HUB_NAME}-labeled-radio-${i}" name="${HUB_NAME}"></span><label for="${HUB_NAME}-labeled-radio-${i}">${option}</label></div>`).join('') + '</fieldset>';
// A "choose all that apply" question as live Ashby draws it: each box is named after its option.
const boxes = (field, title, options) => `<fieldset class="_container_x _fieldEntry_x ashby-application-form-input-checkbox-group"><label class="_heading_x _required_f7cvd_91 ashby-application-form-question-title" for="${field}">${title}</label>`
  + options.map((option, i) => `<div class="ashby-application-form-input-checkbox-group-option"><span><input type="checkbox" id="form_${field}-labeled-checkbox-${i}" name="${option}"></span><label for="form_${field}-labeled-checkbox-${i}" class="ashby-application-form-input-checkbox-group-option-label">${option}</label></div>`).join('') + '</fieldset>';
const entry = (path, label, input, required = true) =>
  `<div class="_fieldEntry_x ashby-application-form-field-entry" data-field-path="${path}"><label class="_heading_x ${required ? '_required_f7cvd_91 ' : ''}ashby-application-form-question-title" for="${path}">${label}</label>${input}</div>`;
const form = `<!doctype html><html><body>
<div class="ashby-application-form-autofill-input-root"><input type="file" style="display:none"><button>Upload file</button></div>
<div class="ashby-application-form-container" id="form">
${entry('_systemfield_name', 'Legal Name', '<input class="ashby-application-form-input-text" id="_systemfield_name" name="_systemfield_name" required>')}
${entry('_systemfield_email', 'Email', '<input type="email" class="ashby-application-form-input-text" id="_systemfield_email" name="_systemfield_email" required>')}
${entry(PHONE, 'Phone', `<input type="tel" id="${PHONE}" name="${PHONE}" required><ul><li class="_consentRadioGroupItem_q1pga_22"><p>SMS</p><label><input type="radio" name="smsConsent" value="given"> Yes</label><label><input type="radio" name="smsConsent" value="notGiven"> No</label></li></ul>`)}
${entry('_systemfield_location', 'Where do you plan on working from (for payroll tax purposes)?', '<div><input class="ashby-application-form-input-autocomplete" role="combobox" placeholder="Start typing..."><div class="popup"></div></div>')}
${entry(LOC, LOC_Q, '<div><input class="ashby-application-form-input-autocomplete" role="combobox" placeholder="Start typing..."><div class="popup"></div></div>')}
${entry('_systemfield_resume', 'Resume', '<div class="ashby-application-form-input-file"><input type="file" id="_systemfield_resume" style="display:none"><button class="dropzone">Upload File</button></div>')}
${entry(YEARS, 'Do you have a minimum of 7 years of experience building software?&nbsp;', `<div class="_yesno_x ashby-application-form-input-yesno"><button aria-pressed="false" data-option="yes">Yes</button><button aria-pressed="false" data-option="no">No</button><input type="checkbox" name="${YEARS}" style="display:none"></div>`)}
${boxes(SIDE, SIDE_Q, ['No', 'Yes'])}
${hubs(['San Francisco', 'New York', 'Other - Remote', ''])}
${entry(WHY, 'Why do you want to work here?', `<textarea class="ashby-application-form-input-textarea" id="${WHY}" name="${WHY}" required></textarea>`)}
<button class="_button_x _submitButton_x ashby-application-form-submit-button"><span>Submit Application</span></button>
</div>
<script>
// React's value tracking: assigning .value through the element records the value as already
// seen, so the input event after it is not a change and the state keeps the old value.
const tracked = new WeakMap();
const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
const protoArea = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
for (const el of document.querySelectorAll('input:not([type=file]):not([type=radio]):not([type=checkbox]), textarea')) {
  const native = el.tagName === 'TEXTAREA' ? protoArea : proto;
  Object.defineProperty(el, 'value', { get() { return native.get.call(this); }, set(v) { tracked.set(this, v); native.set.call(this, v); } });
}
const state = { answers: {}, resume: null };
const key = el => el.name || el.id || el.closest('[data-field-path]').getAttribute('data-field-path');
document.addEventListener('input', event => {
  const el = event.target;
  if (el.type === 'file' || el.type === 'radio' || el.type === 'checkbox' || el.role === 'combobox') return;
  const now = (el.tagName === 'TEXTAREA' ? protoArea : proto).get.call(el);
  if (tracked.get(el) === now) return; // React: not a change
  tracked.set(el, now);
  state.answers[key(el)] = now;
});
document.addEventListener('click', event => {
  const box = event.target.closest('fieldset input[type=checkbox]');
  if (box) setTimeout(() => { state.answers[box.id.split('_')[1].split('-labeled')[0]] = [...box.closest('fieldset').querySelectorAll('input:checked')].map(b => b.name); });
  const radio = event.target.closest('input[type=radio]');
  // A radio with no value reads "on": what was chosen is its label.
  if (radio) state.answers[radio.closest('fieldset') ? radio.closest('fieldset').querySelector('label[for]').getAttribute('for') : radio.name] = radio.hasAttribute('value') ? radio.value : document.querySelector('label[for="' + radio.id + '"]').textContent;
  const option = event.target.closest('[data-option]');
  if (option) {
    for (const b of option.parentElement.querySelectorAll('[data-option]')) b.setAttribute('aria-pressed', String(b === option));
    state.answers[option.parentElement.querySelector('input').name] = option.dataset.option;
  }
});
const places = ['Toronto, Ontario, Canada', 'Toronto Islands, Ontario, Canada', 'Toronto, Ohio, United States'];
for (const place of document.querySelectorAll('.ashby-application-form-input-autocomplete')) {
  const popup = place.parentElement.querySelector('.popup'), field = place.closest('[data-field-path]').dataset.fieldPath;
  // Live lists can close again as soon as they open (Okta's candidate-location did): the first
  // full answer typed in the payroll place shows its list and closes it at once, and it stays
  // closed until the box is emptied and typed again.
  let closed = null;
  place.addEventListener('input', () => { if (!place.value && closed === 'shut') closed = 'done'; });
  place.addEventListener('input', () => setTimeout(() => {
    if (closed === 'shut') return;
    if (field === '_systemfield_location' && closed === null && place.value === 'Toronto, Ontario, Canada') { closed = 'shut'; setTimeout(() => { popup.innerHTML = ''; }, 10); }
    const typed = place.value.toLowerCase().split(',')[0];
    popup.innerHTML = '';
    for (const p of places.filter(p => typed && p.toLowerCase().startsWith(typed))) {
      const result = document.createElement('div'); result.className = '_result_x ashby-application-form-input-autocomplete-popup-result'; result.role = 'option'; result.textContent = p;
      result.addEventListener('click', () => { proto.set.call(place, p); state.answers[field] = p; popup.innerHTML = ''; });
      popup.appendChild(result);
    }
  }, 200));
}
document.getElementById('_systemfield_resume').addEventListener('change', async event => {
  const file = event.target.files[0];
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  state.resume = { name: file.name, sha256: Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('') };
});
document.querySelector('.ashby-application-form-submit-button').addEventListener('click', async () => {
  await fetch('/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state) });
  document.getElementById('form').outerHTML = '<div class="_success_x"><h2>Success</h2><p>Your application was successfully submitted. We will be in touch.</p></div>';
});
</script></body></html>`;

const posts = [];
const server = http.createServer((request, response) => {
  if (request.method === 'GET' && /\/application$/.test(request.url)) { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return response.end(form.replaceAll('LOADID', randomUUID())); }
  if (request.method === 'POST' && request.url === '/submit') {
    let body = ''; request.on('data', c => { body += c; });
    return request.on('end', () => { posts.push(JSON.parse(body)); response.writeHead(200); response.end('{}'); });
  }
  response.writeHead(404); response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const service = await atsService({ chrome, adapterId: 'ashby', names: ['sent'], siteUrl: origin });
const { apps, api, bank } = service;
const formUrl = `${origin}/acme/0a0a0a0a-0000-4000-8000-000000000001/application`;
const answers = { _systemfield_name: 'Ada Lovelace', _systemfield_email: 'ada@example.test', [PHONE]: '+1 416 555 0100', _systemfield_location: 'Toronto, Ontario, Canada' };

try {
  const waiting = await api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'ashby', formUrl, answers });
  assert.equal(waiting.body.code, 'unanswered_questions', JSON.stringify(waiting.body));
  const asked = Object.fromEntries(bank.list().map(q => [q.question, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Do you have a minimum of 7 years of experience building software?', SIDE_Q, 'SMS', HUB_Q, 'Why do you want to work here?', LOC_Q].sort(),
    'the Yes/No buttons are a question, the boxes named after their options are one, the consent radios carry their own heading, and the résumé (an unnamed, hidden input) is not a question');
  assert.deepEqual([asked[SIDE_Q].answerType, asked[SIDE_Q].options], ['checkboxes', ['No', 'Yes']], 'one question with its options, not a question per box');
  answerAs(bank, asked[SIDE_Q], ['No']);
  assert.deepEqual([asked[HUB_Q].answerType, asked[HUB_Q].options], ['radio', ['San Francisco', 'New York', 'Other - Remote']],
    'radios that all read "on" are offered by their labels; the one with no label is not an option');
  answerAs(bank, asked[HUB_Q], 'Other - Remote');
  assert.deepEqual([asked['Do you have a minimum of 7 years of experience building software?'].answerType, asked['Do you have a minimum of 7 years of experience building software?'].options], ['radio', ['Yes', 'No']]);
  assert.doesNotMatch(waiting.body.detail, /SMS/, 'the consent is optional');
  bank.answer(asked['Do you have a minimum of 7 years of experience building software?'].id, 'Yes');
  answerAs(bank, asked['Why do you want to work here?'], 'Because the fixtures are excellent.');
  answerAs(bank, asked[LOC_Q], 'Toronto, Ohio, United States');

  const draft = await api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'ashby', formUrl, answers });
  assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
  const filled = Object.fromEntries(draft.body.manifest.filled.map(entry => [entry.field, entry.value]));
  assert.equal(filled._systemfield_name, 'Ada Lovelace');
  assert.equal(filled._systemfield_location, 'Toronto, Ontario, Canada', 'the unnamed place box, keyed by its question');
  assert.equal(filled[YEARS], 'Yes', 'the pressed Yes button');
  assert.equal(filled[LOC], 'Toronto, Ohio, United States', 'the form\'s own location question picks from the same place box');
  assert.equal(filled[SIDE], JSON.stringify(['No']), 'the No box is ticked, keyed by its question');
  assert.equal(filled[HUB], 'Other - Remote', 'the radio chosen by its label, keyed by its title (its name changes on each load)');
  assert.equal(draft.body.manifest.uploads[0].field, '_systemfield_resume', 'the résumé went to the field labelled Resume');
  assert.equal(posts.length, 0, 'preparing never sends');

  await service.approve(draft.body, apps.sent);
  const sent = await service.send(draft.body.attemptId);
  assert.equal(sent.body.outcome, 'submitted', JSON.stringify(sent.body));
  assert.equal(posts.length, 1);
  // What the app itself recorded from the events it saw, exactly as React would.
  assert.deepEqual(posts[0].answers, { _systemfield_name: 'Ada Lovelace', _systemfield_email: 'ada@example.test', [PHONE]: '+1 416 555 0100',
    _systemfield_location: 'Toronto, Ontario, Canada', [YEARS]: 'yes', [SIDE]: ['No'], [HUB]: 'Other - Remote', [WHY]: 'Because the fixtures are excellent.', [LOC]: 'Toronto, Ohio, United States' });
  assert.equal(posts[0].resume.sha256, createHash('sha256').update(resumeText).digest('hex'), 'the exact résumé');
  assert.match(await service.receipt(sent.body.receiptHash), /successfully submitted/, 'the in-place confirmation is the receipt');
  console.log('ashby acceptance: ALL PASS');
} finally {
  await service.close();
  server.close();
}
