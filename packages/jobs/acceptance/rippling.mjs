// Rippling acceptance: a real supervised browser prepares and sends a local form laid out the way
// Rippling lays out its hosted form: every name generated afresh on each load (fields are found
// by their data-testid, so the send finds what the preparation read), a résumé input with no
// name or id, a phone country widget the page has already filled, a location box answered by
// picking the site's suggestion, a searchable dropdown, and a test-id'd Apply button.
// Nothing here contacts Rippling.
// Build first: npm run build && JOBS_BROWSER_EXECUTABLE=<chrome> node acceptance/rippling.mjs
import assert from 'node:assert/strict';
import http from 'node:http';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the Rippling acceptance'); process.exit(0); }
const { atsService } = await import('./ats-support.mjs');

const page = (refuse = false) => {
  const r = () => Math.random().toString(36).slice(2, 12); // names and ids differ on every load
  const field = (testid, label, extra = '') => { const id = 'field-' + r(); return `<div data-testid="${testid}"><label id="${id}-label">${label}</label>
    <input data-input="${testid}" data-testid="input-${testid}" id="${id}" aria-labelledby="${id}-label" name="${r()}" ${extra}></div>`; };
  const select = (testid, label, options) => { const id = 'field-' + r(); return `<div data-testid="${testid}"><label id="${id}-label">${label}</label>
    <div data-testid="select-controller"><input data-input="select-search-input" data-testid="input-select-search-input" role="combobox" aria-label="Search" aria-labelledby="${id}-label" name="${r()}" value="">
    <div role="listbox" data-options="${options.join('|')}"></div></div></div>`; };
  return `<!doctype html><html><body>
<form>
  <div data-testid="resume"><button type="button" data-testid="test_button">Drop or select (.doc / .docx / .pdf)</button><input title="" accept=".doc,.docx,.pdf" data-testid="input-resume" type="File" style="display:none"></div>
  ${field('first_name', 'First name', 'aria-required="true"')}
  ${field('email', 'Email', 'aria-required="true"')}
  <div data-testid="phone_number-code"><div data-testid="select-controller"><input data-input="select-search-input" data-testid="input-select-search-input" role="combobox" aria-label="Search" aria-required="true" name="${r()}" value="+1 US"></div></div>
  ${field('phone_number', 'Phone number', 'aria-required="true"')}
  <div><span>This field is required</span></div>
  <div data-testid="location"><label id="loc-label">Location (city only)</label><div><div><input data-testid="input-undefined" aria-label="textbox" aria-labelledby="loc-label" aria-required="true" aria-autocomplete="list" name="${r()}"><div role="listbox" id="loc-list"></div></div></div></div>
  ${select('eeoc.race', 'Please identify your race', ['Asian', 'Black or African American', 'White', 'Decline to self identify'])}
  <button type="submit" data-testid="Apply">Apply</button>
</form>
<script>
const state = { answers: {} };
const keyOf = el => el.closest('[data-testid]:not([data-testid^=input-]):not([data-testid=select-controller])').dataset.testid;
const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
document.addEventListener('input', e => {
  const el = e.target; if (el.type === 'file') return;
  const key = keyOf(el);
  if (key === 'location') {
    const list = document.getElementById('loc-list');
    list.innerHTML = ['Toronto, ON, Canada', 'Toronto, OH, USA'].filter(p => p.toLowerCase().startsWith(el.value.toLowerCase())).map(p => '<div role="option">' + p + '</div>').join('');
    return;
  }
  if (el.dataset.input === 'select-search-input') {
    const list = el.parentElement.querySelector('[role=listbox]');
    list.innerHTML = list.dataset.options.split('|').filter(o => o.toLowerCase().includes(el.value.toLowerCase())).map(o => '<div role="option">' + o + '</div>').join('');
    return;
  }
  state.answers[key] = el.value;
});
document.addEventListener('click', e => {
  const option = e.target.closest('[role=option]'); if (!option) return;
  const box = option.closest('[data-testid="location"], [data-testid="select-controller"]');
  const input = box.querySelector('input');
  if (box.dataset.testid === 'location') { native.set.call(input, option.textContent); state.answers.location = option.textContent; }
  else { native.set.call(input, ''); box.querySelector('[role=listbox]').insertAdjacentHTML('beforebegin', '<p>' + option.textContent + '</p>'); state.answers[keyOf(input)] = option.textContent; }
  option.parentElement.innerHTML = '';
});
document.querySelector('[data-testid=input-resume]').addEventListener('change', async e => {
  const file = e.target.files[0];
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  state.resume = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
});
document.querySelector('form').addEventListener('submit', async e => {
  e.preventDefault();
  // A required question the draft did not fill: the site says so under it and posts nothing.
  if (${refuse}) { document.querySelector('[data-testid=location]').insertAdjacentHTML('beforeend', '<div><span>This field is required</span></div>'); return; }
  state.phoneCode = document.querySelector('[data-testid=phone_number-code] input').value;
  await fetch('/submit', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(state) });
  // Slow to thank you: the page is read while the message left from filling still shows.
  await new Promise(resolve => setTimeout(resolve, 1500));
  document.body.innerHTML = '<h1>Thank you for applying!</h1>';
});
</script></body></html>`;
};

const posts = [];
let refuse = false;
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/acme/jobs/96601a74-e7b6-469d-8c69-6fdfd1c83bc0/apply') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return response.end(page(refuse)); }
  if (request.method === 'POST' && url.pathname === '/submit') {
    let body = ''; request.on('data', c => { body += c; });
    return request.on('end', () => { posts.push(JSON.parse(body)); response.writeHead(200); response.end('{}'); });
  }
  response.writeHead(404); response.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const service = await atsService({ chrome, adapterId: 'rippling', names: ['sent'], siteUrl: origin, pdf: true });
const { apps, api, bank } = service;
const prepare = () => api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'rippling', formUrl: `${origin}/acme/jobs/96601a74-e7b6-469d-8c69-6fdfd1c83bc0/apply?step=application`,
  answers: { first_name: 'Ada', email: 'ada@example.test', phone_number: '4165550100' } });

try {
  const waiting = await prepare();
  assert.equal(waiting.body.code, 'unanswered_questions', JSON.stringify(waiting.body));
  const asked = Object.fromEntries(bank.list().map(q => [q.question, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Location (city only)', 'Phone number code', 'Please identify your race'],
    'questions keyed and titled from the page\'s stable test ids, not "Search" or "textbox"');
  assert.equal(asked['Location (city only)'].seenIn.field, 'location');
  assert.equal(asked['Please identify your race'].seenIn.field, 'eeoc.race');
  assert.doesNotMatch(waiting.body.detail, /Phone number code/, 'a widget the page already filled is not a required question');
  bank.answer(asked['Location (city only)'].id, 'Toronto, ON, Canada');
  bank.answer(asked['Please identify your race'].id, 'Decline to self identify');

  const draft = await prepare();
  assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
  assert.equal(draft.body.manifest.uploads[0].field, 'resume', 'the unnamed résumé input is found by its test id');

  await service.approve(draft.body, apps.sent);
  // The site's own "This field is required" after Apply: refused before sending, not an unknown outcome.
  refuse = true;
  const refused = await service.send(draft.body.attemptId);
  refuse = false;
  assert.equal(refused.body.blocked?.code, 'form_invalid', JSON.stringify(refused.body));
  assert.match(refused.body.blocked.detail, /This field is required/);
  assert.equal(refused.body.state, 'approved', 'nothing was sent, so the approval stands');
  assert.equal(posts.length, 0);
  const sent = await service.send(draft.body.attemptId); // a fresh load: every name has changed
  assert.equal(sent.body.outcome, 'submitted', JSON.stringify(sent.body));
  assert.equal(posts.length, 1);
  const post = posts[0];
  assert.deepEqual(post.answers, { first_name: 'Ada', email: 'ada@example.test', phone_number: '4165550100', location: 'Toronto, ON, Canada', 'eeoc.race': 'Decline to self identify' });
  assert.equal(post.phoneCode, '+1 US', 'the page\'s own phone country was left as it was');
  assert.equal(post.resume, service.resumeFile('sent').hash, 'the résumé PDF went up: the field takes only documents');
  assert.match(await service.receipt(sent.body.receiptHash), /Thank you for applying/);
  console.log('rippling acceptance: ALL PASS');
} finally {
  await service.close();
  server.close();
}
