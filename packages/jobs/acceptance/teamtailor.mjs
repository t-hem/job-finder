// Teamtailor acceptance: a real supervised browser prepares and sends a local form laid out the way
// Teamtailor lays out its hosted form: a Rails form posted natively, a cookie banner's switches
// outside it, questions in fieldsets and Stimulus input wrappers with an aria-hidden "*" and a
// screen-reader "Required", Yes/No radios valued true/false, a multi-select whose checkboxes sit
// in a closed menu (one language listed twice), a Dropzone CV input that uploads on change and
// replaces itself, and a consent label that starts "Required.". Nothing here contacts Teamtailor.
// Build first: npm run build && JOBS_BROWSER_EXECUTABLE=<chrome> node acceptance/teamtailor.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the Teamtailor acceptance'); process.exit(0); }
const { atsService, resumeText } = await import('./ats-support.mjs');

const A = n => `candidate[answers_attributes][${n}]`;
const required = '<sup data-asterisk="true" aria-hidden="true">*</sup><span class="sr-only">Required</span>';
const languages = ['Spanish', 'English', 'French', 'English'];
const form = `<!doctype html><html><head><style>.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}.hidden{display:none}</style></head><body>
<div id="cookie-banner"><label><input type="checkbox" id="analytics"> Analytics</label><label><input type="checkbox" id="marketing"> Marketing</label></div>
<form id="job-application-form" action="/applications" method="post" enctype="multipart/form-data">
  <div data-controller="forms--inputs--text"><label for="years">How many years of B2B SaaS experience do you have?${required}</label>
    <input type="number" name="${A(0)}[number]" id="years"></div>
  <fieldset id="q1"><legend><span>Are you authorized to work in the country listed?${required}</span></legend>
    <div data-controller="forms--inputs--boolean">
      <div><input id="b-true" type="radio" value="true" name="${A(1)}[boolean]"><label for="b-true"> Yes </label></div>
      <div><input id="b-false" type="radio" value="false" name="${A(1)}[boolean]"><label for="b-false"> No </label></div></div></fieldset>
  <fieldset id="q2"><legend><span>Please indicate the languages you speak fluently?</span></legend>
    <div data-controller="forms--inputs--choice"><button type="button" role="button">Select one or more options</button>
      <div class="hidden" role="menu">${languages.map((l, i) => `<div><input type="checkbox" value="${i + 1}" name="${A(2)}[choices][]" id="c${i + 1}"><label for="c${i + 1}">${l}</label></div>`).join('')}</div></div></fieldset>
  <div data-controller="forms--inputs--text"><label for="candidate_first_name">First name${required}</label><input type="text" name="candidate[first_name]" id="candidate_first_name"></div>
  <div data-controller="forms--inputs--text"><label for="candidate_email">Email${required}</label><input type="email" name="candidate[email]" id="candidate_email"></div>
  <div data-controller="forms--inputs--upload" style="position:relative;width:300px;height:80px">Drop your file or upload
    <input type="hidden" name="candidate[resume_remote_url]" id="remote">
    <input type="file" class="dz-hidden-input" id="candidate_resume_remote_url" aria-label="Drop your file or upload, Upload CV" required style="position:absolute;top:0;left:0;height:100%;width:100%;opacity:0"></div>
  <div data-controller="common--modal"><input name="candidate[consent_given]" type="hidden" value="0"><input type="checkbox" value="1" name="candidate[consent_given]" id="candidate_consent_given">
    <label for="candidate_consent_given"><span class="sr-only">Required.</span><p>I have read the Privacy Policy.</p><sup data-asterisk="true" aria-hidden="true">*</sup></label></div>
  <input type="submit" name="commit" value="Submit application">
</form>
<script>
// Dropzone: reads the file, uploads it, keeps the address, and puts a fresh empty input back.
function watch(input) {
  input.addEventListener('change', async () => {
    const file = input.files[0];
    const response = await fetch('/upload?name=' + encodeURIComponent(file.name), { method: 'POST', body: await file.arrayBuffer() });
    document.getElementById('remote').value = (await response.json()).url;
    const fresh = input.cloneNode(); input.replaceWith(fresh); watch(fresh);
  });
}
watch(document.getElementById('candidate_resume_remote_url'));
</script></body></html>`;
const thanks = '<!doctype html><html><body><h1>Thank you for your application!</h1></body></html>';

const posts = [], uploads = [];
const server = http.createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const html = body => { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(body); };
  if (url.pathname === '/jobs/123-engineer/applications/new') return html(form);
  if (url.pathname === '/jobs/123-engineer/applications/thanks') return html(thanks);
  const chunks = [];
  request.on('data', c => chunks.push(c));
  request.on('end', () => {
    const body = Buffer.concat(chunks);
    if (request.method === 'POST' && url.pathname === '/upload') {
      uploads.push({ name: url.searchParams.get('name'), sha256: createHash('sha256').update(body).digest('hex') });
      response.writeHead(200, { 'Content-Type': 'application/json' }); return response.end(JSON.stringify({ url: `https://files.example.test/${uploads.length}` }));
    }
    if (request.method === 'POST' && url.pathname === '/applications') {
      // multipart: keep each text part's name and value.
      const fields = [];
      for (const part of body.toString('latin1').split(/--[-\w]+\r\n/)) {
        const m = part.match(/name="([^"]+)"(?!; filename)\r\n\r\n([\s\S]*?)\r\n$/);
        if (m) fields.push([m[1], Buffer.from(m[2], 'latin1').toString('utf8')]);
      }
      posts.push(fields);
      response.writeHead(302, { Location: '/jobs/123-engineer/applications/thanks' }); return response.end();
    }
    response.writeHead(404); response.end();
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const service = await atsService({ chrome, adapterId: 'teamtailor', names: ['sent'], siteUrl: origin });
const { apps, api, bank } = service;
const prepare = () => api(`/api/applications/${apps.sent}/prepare`, { adapterId: 'teamtailor', formUrl: `${origin}/jobs/123-engineer`,
  answers: { 'candidate[first_name]': 'Ada', 'candidate[email]': 'ada@example.test' } });

try {
  const waiting = await prepare();
  assert.equal(waiting.body.code, 'unanswered_questions', JSON.stringify(waiting.body));
  const asked = Object.fromEntries(bank.list().map(q => [q.question, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Are you authorized to work in the country listed?', 'How many years of B2B SaaS experience do you have?',
    'I have read the Privacy Policy.', 'Please indicate the languages you speak fluently?'],
    'question text without "*" or "Required"; the cookie banner and the submit button are not questions');
  const authorized = asked['Are you authorized to work in the country listed?'];
  assert.deepEqual([authorized.answerType, authorized.options], ['radio', ['Yes', 'No']]);
  const langs = asked['Please indicate the languages you speak fluently?'];
  assert.deepEqual([langs.answerType, langs.options], ['checkboxes', ['Spanish', 'English', 'French']], 'a language listed twice is offered once');
  assert.match(waiting.body.detail, /I have read the Privacy Policy/, 'a label starting "Required." is required');
  assert.doesNotMatch(waiting.body.detail, /languages/, 'an unmarked question is optional');
  bank.answer(authorized.id, 'Yes');
  bank.answer(asked['How many years of B2B SaaS experience do you have?'].id, '6');
  bank.answer(langs.id, ['English', 'French']);
  bank.answer(asked['I have read the Privacy Policy.'].id, 'true');

  const draft = await prepare();
  assert.equal(draft.body.state, 'draft', JSON.stringify(draft.body));
  assert.equal(draft.body.manifest.uploads[0].field, 'candidate_resume_remote_url', 'the CV goes in the Dropzone input');
  assert.equal(uploads.length, 1, 'Dropzone uploaded the CV while preparing');

  await service.approve(draft.body, apps.sent);
  const sent = await service.send(draft.body.attemptId);
  assert.equal(sent.body.outcome, 'submitted', JSON.stringify(sent.body));
  assert.equal(posts.length, 1);
  const post = posts[0], value = name => post.filter(([n]) => n === name).map(([, v]) => v);
  assert.deepEqual(value(`${A(1)}[boolean]`), ['true'], 'the site gets its own value for "Yes"');
  assert.deepEqual(value(`${A(2)}[choices][]`), ['2', '3', '4'], 'English ticks both of its boxes, with French');
  assert.deepEqual(value(`${A(0)}[number]`), ['6']);
  assert.deepEqual(value('candidate[consent_given]'), ['0', '1'], 'consent ticked (Rails sends the hidden 0 first)');
  assert.deepEqual(value('candidate[first_name]'), ['Ada']);
  assert.match(value('candidate[resume_remote_url]')[0], /^https:\/\/files\.example\.test\/\d$/, 'the form carries the uploaded CV');
  assert.equal(uploads.at(-1).sha256, createHash('sha256').update(resumeText).digest('hex'));
  assert.equal(post.some(([n]) => /analytics|marketing/.test(n)), false);
  assert.match(await service.receipt(sent.body.receiptHash), /Thank you for your application/);
  console.log('teamtailor acceptance: ALL PASS');
} finally {
  await service.close();
  server.close();
}
