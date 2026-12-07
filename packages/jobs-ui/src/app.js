// Job finder client. Plain modules, no build step. Every server-supplied string is
// rendered as text (never as HTML), and the token lives only in this browser's storage.

const LAZY_REASON = 'Lazy pass: approved in bulk without individual review';
const STAGE_LABELS = {
  new: 'New', ready_to_tailor: 'Ready to tailor', tailoring: 'Tailoring', pick_resume: 'Pick résumé',
  ready_to_prepare: 'Ready to prepare', approve_application: 'Approve application', ready_to_send: 'Ready to send',
  needs_you: 'Needs you', submitted: 'Submitted', closed: 'Closed',
};

// ---------- tiny helpers ----------

/** Builds an element. Strings become text nodes; attributes starting with "on" are handlers. */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = value;
    else if (key in el && typeof value !== 'string') el[key] = value;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}
const $ = id => document.getElementById(id);
const when = value => value ? new Date(value).toLocaleString() : '—';
const short = id => String(id ?? '').slice(0, 8);
const pill = (text, kind = '') => h('span', { class: `pill ${kind}` }, text);
const json = value => h('pre', {}, JSON.stringify(value, null, 2));

let toastTimer;
function toast(text, error = false) {
  const el = $('toast');
  el.textContent = text; el.className = error ? 'error' : ''; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, error ? 9000 : 4000);
}

const token = () => localStorage.getItem('jobs.token') ?? '';
async function api(route, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(route, {
    method, headers: { Authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120000),
  });
  const value = response.status === 204 ? null : await response.json().catch(() => null);
  if (response.status === 401) { showConnect('The service token was refused.'); throw new Error('Not connected'); }
  if (!response.ok) {
    const fields = (value?.error?.fields ?? []).map(f => `${f.path}: ${f.message}`);
    throw new Error([value?.error?.message ?? `Request failed (${response.status})`, ...fields].join('\n'));
  }
  return value;
}
/** Runs an action, reports its outcome, and re-renders the current page. */
async function act(label, fn) {
  try { const result = await fn(); if (label) toast(label); await render(); return result; }
  catch (error) { if (error.message !== 'Not connected') toast(error.message, true); }
}
async function download(hash, name = hash) {
  const response = await fetch(`/api/artifacts/${hash}`, { headers: { Authorization: `Bearer ${token()}` } });
  if (!response.ok) return toast('Artifact unavailable.', true);
  const url = URL.createObjectURL(await response.blob());
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const copyButton = (text, label = 'Copy') => h('button', { onclick: async () => { await navigator.clipboard.writeText(text); toast('Copied.'); } }, label);
const table = (headers, rows) => rows.length
  ? h('table', {}, h('thead', {}, h('tr', {}, headers.map(text => h('th', { class: text === '' ? 'check' : '' }, text)))), h('tbody', {}, rows))
  : h('p', { class: 'empty' }, 'Nothing here.');

// ---------- connection ----------

function showConnect(note = '') {
  const input = h('input', { type: 'password', autocomplete: 'off', required: true, size: 40, value: token() });
  $('view').replaceChildren(h('h1', {}, 'Connect'),
    h('p', { class: 'muted' }, 'Enter the jobs token from your private service.json.'),
    note ? h('p', {}, note) : null,
    h('form', { onsubmit: event => { event.preventDefault(); localStorage.setItem('jobs.token', input.value); void render(); } },
      h('div', { class: 'row' }, input, h('button', { class: 'primary' }, 'Connect'))));
}

// ---------- router ----------

const routes = [
  [/^#?\/?$/, pipelinePage], [/^#\/review$/, reviewPage], [/^#\/app\/(.+)$/, applicationPage], [/^#\/run\/(.+)$/, runPage],
  [/^#\/sources$/, sourcesPage], [/^#\/library$/, libraryPage], [/^#\/activity$/, activityPage], [/^#\/settings$/, settingsPage],
];
let rendering = 0;
async function render() {
  if (!token()) return showConnect();
  const hash = location.hash || '#/';
  for (const link of $('nav').querySelectorAll('a')) link.classList.toggle('active', link.getAttribute('href') === hash || (hash.startsWith('#/app') && link.getAttribute('href') === '#/'));
  const ticket = ++rendering;
  for (const [pattern, page] of routes) {
    const match = hash.match(pattern);
    if (!match) continue;
    try {
      const content = await page(...match.slice(1).map(decodeURIComponent));
      if (ticket === rendering) $('view').replaceChildren(...[content].flat(Infinity).filter(node => node !== null && node !== undefined && node !== false));
    } catch (error) { if (error.message !== 'Not connected' && ticket === rendering) $('view').replaceChildren(h('h1', {}, 'Error'), h('pre', {}, error.message)); }
    void refreshHeader();
    return;
  }
  $('view').replaceChildren(h('h1', {}, 'Not found'));
}
async function refreshHeader() {
  try {
    const [status, pipeline, dashboard] = await Promise.all([api('/api/status'), api('/api/pipeline'), api('/api/dashboard')]);
    $('service-state').textContent = status.scheduler?.reason ?? '';
    const ids = new Set(pipeline.items.flatMap(item => item.reviews.map(review => String(review.id ?? review.attemptId))));
    const reviews = ids.size + dashboard.attention.filter(row => !ids.has(row.id)).length;
    $('review-count').textContent = String(reviews); $('review-count').hidden = reviews === 0;
  } catch { /* the page itself reports errors */ }
}
window.addEventListener('hashchange', () => void render());

// ---------- pipeline ----------

let pipelineStage = sessionStorage.getItem('jobs.stage') ?? 'ready_to_tailor';

async function pipelinePage() {
  const data = await api('/api/pipeline');
  const items = data.items.filter(item => item.stage === pipelineStage);
  const selected = new Set();
  const checkAll = h('input', { type: 'checkbox', onchange: () => {
    for (const box of document.querySelectorAll('input[data-app]')) { box.checked = checkAll.checked; box.dispatchEvent(new Event('change')); }
  } });
  const chosen = () => items.filter(item => selected.has(item.id));
  const bulk = (label, fn, opts = {}) => h('button', { class: opts.class, onclick: () => {
    const picked = chosen();
    if (!picked.length) return toast('Select at least one application.', true);
    if (opts.confirm && !confirm(opts.confirm(picked.length))) return;
    void act(null, () => runBulk(label, picked, fn));
  } }, label);

  const actions = {
    ready_to_tailor: [bulk('Tailor selected', item => tailor(item, data.defaults), { class: 'primary' })],
    new: [bulk('Tailor selected', item => tailor(item, data.defaults))],
    pick_resume: [bulk('Use latest résumé', item => api(`/api/applications/${item.id}/resume`, { resumeVersionId: item.latestResume.id }), { class: 'primary' })],
    approve_application: [
      bulk('Approve selected', item => approveAttempt(item, 'Approved from the pipeline'), { class: 'primary' }),
      bulk('Lazy pass', item => approveAttempt(item, LAZY_REASON), { class: 'lazy' }),
    ],
    ready_to_send: [bulk('Send selected', item => api(`/api/attempts/${item.attempt.id}/submit`, {}), {
      class: 'primary', confirm: n => `Send ${n} application(s) to the employer now? This is an external action.` })],
  }[pipelineStage] ?? [];
  const skip = ['closed', 'submitted'].includes(pipelineStage) ? null
    : bulk('Skip selected', item => api(`/api/jobs/${item.jobId}/skip`, { reason: 'Skipped from the pipeline' }));

  return [
    h('h1', {}, 'Pipeline'),
    h('div', { class: 'tabs' }, data.stages.map(stage => h('button', {
      class: stage === pipelineStage ? 'active' : '',
      onclick: () => { pipelineStage = stage; sessionStorage.setItem('jobs.stage', stage); void render(); },
    }, `${STAGE_LABELS[stage]} (${data.counts[stage]})`))),
    pipelineStage === 'ready_to_prepare' ? h('p', { class: 'muted' }, 'Preparing fills the employer form; open an application to prepare it.') : null,
    h('div', { class: 'row' }, h('label', { class: 'inline' }, checkAll, 'Select all'), actions, skip),
    table(['', 'Company', 'Role', 'Screening', 'Status', 'Updated'], items.map(item => {
      const box = h('input', { type: 'checkbox', 'data-app': item.id, onchange: () => box.checked ? selected.add(item.id) : selected.delete(item.id) });
      return h('tr', {},
        h('td', { class: 'check' }, box),
        h('td', {}, item.company),
        h('td', {}, h('a', { href: `#/app/${item.id}` }, item.title), item.location ? h('div', { class: 'muted' }, item.location) : null),
        h('td', {}, item.screening ? [pill(item.screening.decision, item.screening.decision === 'eligible' ? 'good' : item.screening.decision === 'excluded' ? 'bad' : 'warn'), ' ', item.screening.score] : '—'),
        h('td', {}, statusLine(item)),
        h('td', { class: 'muted' }, when(item.updatedAt)));
    })),
  ];
}
function statusLine(item) {
  if (item.blockReason) return h('span', { class: 'muted' }, item.blockReason);
  if (item.tailoring && ['queued', 'running', 'blocked', 'failed'].includes(item.tailoring.state)) return `${item.tailoring.kind.replace('resume:', '')}: ${item.tailoring.state}`;
  if (item.attempt) return `attempt ${item.attempt.state}`;
  return item.state;
}
/** Runs one action per item, carrying on past failures, and reports both. */
async function runBulk(label, items, fn) {
  const failures = [];
  for (const item of items) {
    try { await fn(item); } catch (error) { failures.push(`${item.company} — ${item.title}: ${error.message}`); }
  }
  toast(failures.length ? `${label}: ${items.length - failures.length} done, ${failures.length} failed\n${failures.join('\n')}` : `${label}: ${items.length} done`, failures.length > 0);
}
function tailor(item, defaults) {
  if (!item.snapshotId) throw new Error('No captured posting yet');
  if (!defaults.profile || !defaults.template) throw new Error('Add a profile and a template in the library first');
  return api('/api/tailoring', { applicationId: item.id, jobSnapshotId: item.snapshotId, profileRevisionId: defaults.profile, templateRevisionId: defaults.template });
}
function approveAttempt(item, reason) {
  if (!item.attempt?.manifestHash) throw new Error('No prepared attempt to approve');
  return api(`/api/attempts/${item.attempt.id}/approve`, { expectedManifestHash: item.attempt.manifestHash, reason });
}

// ---------- review queue ----------

async function reviewPage() {
  const [data, settings, dashboard] = await Promise.all([api('/api/pipeline'), api('/api/settings'), api('/api/dashboard')]);
  const fromPipeline = data.items.flatMap(item => item.reviews.map(review => ({ item, review, label: `${item.company} — ${item.title}` })));
  // Any other open review item still shows up, so nothing waits unseen.
  const covered = new Set(fromPipeline.map(entry => entry.review.id));
  const other = dashboard.attention.filter(row => !covered.has(row.id))
    .map(row => ({ item: null, review: { kind: 'other', id: row.id, version: row.version, title: row.title }, label: row.detail }));
  const queue = [...fromPipeline, ...other];
  const selected = new Set();
  const decide = async ({ item, review }, reason, decision = 'approve') => {
    if (review.kind === 'application') {
      if (decision !== 'approve') throw new Error('Skip the job instead of denying a prepared application');
      return approveAttempt(item, reason);
    }
    await api(`/api/reviews/${review.id}/decision`, { expectedVersion: review.version, expectedSettingsRevision: settings.revision, decision, reason });
    if (review.kind !== 'resume' || decision !== 'approve') return;
    // Approving a résumé also puts it to use when it is the newest version for this job. An
    // older one is used only if nothing is selected and the newest is not waiting for review.
    const newest = item.latestResume?.id;
    const newestPending = item.reviews.some(r => r.kind === 'resume' && r.resumeId === newest);
    if (review.resumeId === newest || (!item.selectedResumeId && !newestPending))
      await api(`/api/applications/${item.id}/resume`, { resumeVersionId: review.resumeId });
  };
  const named = entries => entries.map(e => ({ ...e, company: e.label, title: e.review.title }));
  const rows = queue.map((entry, index) => {
    const box = h('input', { type: 'checkbox', onchange: () => box.checked ? selected.add(index) : selected.delete(index) });
    return h('tr', {},
      h('td', { class: 'check' }, box),
      h('td', {}, pill({ resume: 'résumé', application: 'application', other: 'other' }[entry.review.kind])),
      h('td', {}, entry.item ? h('a', { href: `#/app/${entry.item.id}` }, entry.label) : entry.label),
      h('td', {}, entry.review.title),
      h('td', {}, h('div', { class: 'row' },
        h('button', { onclick: () => void act('Approved', () => decide(entry, 'Approved individually')) }, 'Approve'),
        entry.review.kind === 'application' ? null : h('button', { onclick: () => void act('Denied', () => decide(entry, 'Denied individually', 'deny')) }, 'Deny'))));
  });
  return [
    h('h1', {}, `Review queue (${queue.length})`),
    h('p', { class: 'muted' }, 'Approving a résumé also selects it for its application. A lazy pass is recorded as such in each application\'s history.'),
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => {
        const picked = [...selected].map(i => queue[i]);
        if (!picked.length) return toast('Select at least one item.', true);
        void act(null, () => runBulk('Approve', named(picked), e => decide(e, 'Approved in bulk after review')));
      } }, 'Approve selected'),
      h('button', { class: 'lazy', disabled: queue.length === 0, onclick: () => {
        if (!confirm(`Approve all ${queue.length} items without reviewing them? Each is recorded as a lazy pass.`)) return;
        void act(null, () => runBulk('Lazy pass', named(queue), e => decide(e, LAZY_REASON)));
      } }, `Lazy pass: approve all ${queue.length}`)),
    table(['', 'Type', 'Application', 'What', ''], rows),
  ];
}

// ---------- application ----------

async function applicationPage(id) {
  const [record, pkg, pipeline, adapters] = await Promise.all([
    api(`/api/applications/${id}/record`), api(`/api/applications/${id}/package`), api('/api/pipeline'), api('/api/application-adapters'),
  ]);
  const item = pipeline.items.find(entry => entry.id === id);
  const job = record.job;
  const selectedId = record.application.selected_resume_id;
  const attempt = pkg.attempt;

  const resumes = [...record.resumes].reverse().map(resume => h('details', { class: 'card', open: resume.id === selectedId || undefined },
    h('summary', {}, `${resume.phase === 'edit' ? 'Edited' : resume.phase === 'build' ? 'Assembled' : 'Rendered'} résumé · ${when(resume.created_at)} `,
      resume.id === selectedId ? pill('selected', 'good') : null),
    h('div', { class: 'row' },
      resume.id === selectedId ? null : h('button', { onclick: () => void act('Résumé selected', () => api(`/api/applications/${id}/resume`, { resumeVersionId: resume.id })) }, 'Use this résumé'),
      resume.agent_run_id ? h('a', { href: `#/run/${resume.agent_run_id}` }, 'Agent run') : null,
      h('button', { onclick: () => void download(resume.text_artifact_hash, `resume-${short(resume.id)}.txt`) }, 'Download')),
    h('pre', {}, resume.text)));

  const answers = h('textarea', { rows: 6, spellcheck: false }, JSON.stringify(attempt?.manifest?.answers ?? {}, null, 2));
  const adapter = h('select', {}, adapters.adapters.map(a => h('option', { value: a.id, selected: a.id === attempt?.adapter_id || undefined }, a.id)));
  const formUrl = h('input', { type: 'url', size: 60, value: attempt?.manifest?.formUrl ?? job?.canonical_url ?? '' });

  return [
    h('p', {}, h('a', { href: '#/' }, '← Pipeline')),
    h('h1', {}, `${job?.company} — ${job?.title}`),
    h('div', { class: 'row' }, item ? pill(STAGE_LABELS[item.stage]) : null, pill(record.application.state),
      job?.canonical_url ? h('a', { href: job.canonical_url, target: '_blank', rel: 'noopener noreferrer' }, 'Posting') : null,
      record.application.block_reason ? h('span', { class: 'muted' }, record.application.block_reason) : null),
    h('div', { class: 'row' },
      item?.snapshotId && !['closed', 'submitted'].includes(item.stage) ? h('button', { onclick: () => void act('Tailoring queued', () => tailor(item, pipeline.defaults)) }, 'Tailor résumé') : null,
      !['closed', 'submitted'].includes(item?.stage) ? h('button', { onclick: () => void act('Skipped', () => api(`/api/jobs/${record.job.id}/skip`, { reason: prompt('Reason for skipping?') || 'Skipped' })) }, 'Skip') : null),

    h('h2', {}, 'Résumés'), resumes.length ? resumes : h('p', { class: 'empty' }, 'No résumé yet.'),

    h('h2', {}, 'Application'),
    attempt ? h('div', { class: 'card' },
      h('div', { class: 'row' }, 'Latest attempt: ', pill(attempt.state, attempt.state === 'submitted' ? 'good' : attempt.state === 'unknown' ? 'bad' : ''), h('span', { class: 'muted' }, when(attempt.created_at))),
      pkg.changesSinceReview ? h('details', {}, h('summary', {}, 'Changes since last approval'), json(pkg.changesSinceReview)) : null,
      h('details', {}, h('summary', {}, 'Filled fields, uploads and answers'), json(attempt.manifest)),
      h('div', { class: 'row' },
        attempt.state === 'draft' ? [
          h('button', { class: 'primary', onclick: () => void act('Approved', () => approveAttempt(item, 'Approved individually')) }, 'Approve'),
          h('button', { class: 'lazy', onclick: () => void act('Approved (lazy pass)', () => approveAttempt(item, LAZY_REASON)) }, 'Lazy pass'),
        ] : null,
        attempt.state === 'approved' ? h('button', { class: 'primary', onclick: () => {
          if (confirm('Send this application to the employer now?')) void act('Sent', () => api(`/api/attempts/${attempt.id}/submit`, {}));
        } }, 'Send application') : null,
        attempt.state === 'unknown' ? reconcileControls(attempt.id) : null))
      : h('p', { class: 'empty' }, 'Not prepared yet.'),
    pkg.handoff ? h('div', { class: 'card' }, h('h3', {}, 'Needs your input'), json(pkg.handoff),
      h('button', { onclick: () => void act('Resolved', () => api(`/api/applications/${id}/resolve`, { note: prompt('What did you do?') || 'Resolved', answers: parseAnswers(answers.value) })) }, 'Mark resolved and continue')) : null,
    selectedId && !['submitted', 'closed'].includes(item?.stage) ? h('details', { class: 'card', open: item?.stage === 'ready_to_prepare' || undefined },
      h('summary', {}, attempt ? 'Prepare again' : 'Prepare application'),
      h('p', { class: 'muted' }, 'Fills the employer form with the selected résumé and these answers, then stops. Nothing is sent.'),
      h('label', {}, 'Form adapter ', adapter), h('label', {}, 'Application form URL ', formUrl),
      h('label', {}, 'Answers (JSON: field name → value)', answers),
      h('button', { class: 'primary', onclick: () => void act('Prepared', () => api(`/api/applications/${id}/prepare`, {
        adapterId: adapter.value, ...(formUrl.value ? { formUrl: formUrl.value } : {}), answers: parseAnswers(answers.value) })) }, 'Prepare')) : null,
    !['submitted', 'closed'].includes(item?.stage) ? h('details', {}, h('summary', {}, 'I applied by hand'), manualCompletion(id)) : null,

    h('h2', {}, 'Posting'),
    record.snapshots?.length ? h('details', {}, h('summary', {}, `Captured ${when(record.snapshots.at(-1).captured_at)} (${record.snapshots.at(-1).completeness})`),
      record.snapshots.at(-1).screenshot_hash ? h('button', { onclick: () => void download(record.snapshots.at(-1).screenshot_hash, 'posting.png') }, 'Download screenshot') : null,
      h('pre', {}, record.snapshots.at(-1).description_text)) : h('p', { class: 'empty' }, 'Not captured.'),

    h('h2', {}, 'History'), timeline(record),
    h('details', {}, h('summary', {}, 'Full record (JSON)'), json(record)),
  ];
}
function parseAnswers(text) {
  try { const value = JSON.parse(text || '{}'); if (value && typeof value === 'object' && !Array.isArray(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)])); }
  catch { /* fall through */ }
  throw new Error('Answers must be a JSON object of field name → value');
}
function reconcileControls(attemptId) {
  const detail = h('input', { size: 40, placeholder: 'What you found (e.g. confirmation email)' });
  const go = outcome => void act('Recorded', () => api(`/api/attempts/${attemptId}/reconcile`, { outcome, detail: detail.value || outcome }));
  return [h('span', {}, 'The send outcome is unknown. '), detail, h('button', { onclick: () => go('submitted') }, 'It was submitted'), h('button', { onclick: () => go('rejected') }, 'It was not')];
}
function manualCompletion(id) {
  const detail = h('input', { size: 50, placeholder: 'Where and how you applied' });
  const receipt = h('textarea', { rows: 3, placeholder: 'Confirmation text (optional)' });
  return h('div', {}, detail, receipt, h('button', { onclick: () => void act('Recorded', () => api(`/api/applications/${id}/manual-completion`, { detail: detail.value || 'Applied manually', ...(receipt.value ? { receiptText: receipt.value } : {}) })) }, 'Record manual application'));
}
/** One chronological list of everything that happened to this application. */
function timeline(record) {
  const entries = [
    ...(record.screening ?? []).map(row => [row.created_at, `Screened: ${row.decision} (score ${row.score}, by ${row.actor})`]),
    ...(record.snapshots ?? []).map(row => [row.captured_at, `Posting captured (${row.completeness})`]),
    ...(record.tasks ?? []).map(row => [row.created_at, `Task ${row.kind} created; now ${row.state}`]),
    ...(record.agentRuns ?? []).map(row => [row.created_at, h('span', {}, `Agent run (${row.agent}, ${row.model}) — ${row.state} `, h('a', { href: `#/run/${row.id}` }, 'details'))]),
    ...(record.resumes ?? []).map(row => [row.created_at, `Résumé version saved (${row.phase})`]),
    ...(record.attempts ?? []).map(row => [row.created_at, `Application prepared; attempt now ${row.state}`]),
    ...(record.decisions ?? []).map(row => [row.created_at, h('span', {}, `Decision: ${row.decision} on ${row.subject_type} — `, row.reason === LAZY_REASON ? pill('lazy pass', 'lazy') : row.reason)]),
    ...(record.events ?? []).map(row => [row.occurred_at, `Event: ${row.kind}`]),
  ].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return h('ul', { class: 'timeline' }, entries.map(([at, text]) => h('li', {}, h('span', { class: 'muted' }, when(at)), ' — ', text)));
}

// ---------- agent run ----------

async function runPage(id) {
  const data = await api(`/api/runs/${id}`);
  const run = data.run;
  const open = ['prepared', 'starting', 'running'].includes(run.state) && run.result_json === null;
  const handoff = open ? await api(`/api/runs/${id}/handoff`).catch(() => null) : null;
  return [
    h('h1', {}, `Agent run ${short(id)}`),
    h('div', { class: 'row' }, pill(run.state, run.state === 'exited' ? 'good' : ['lost', 'cancelled'].includes(run.state) ? 'bad' : 'warn'),
      `${run.agent} · ${run.model} · via ${run.spawner_provider}`, h('span', { class: 'muted' }, `started ${when(run.created_at)}, deadline ${when(run.deadline_at)}`)),
    data.resumes.length ? h('p', {}, 'Produced: ', data.resumes.map(r => `${r.phase} résumé ${short(r.id)}`).join(', ')) : null,
    handoff ? h('div', { class: 'card' },
      h('h3', {}, 'Run this by hand'),
      h('p', { class: 'muted' }, 'Paste into any agent with MCP support. The run finishes when the agent submits.'),
      h('div', { class: 'row' }, 'Prompt', copyButton(handoff.prompt)), h('pre', {}, handoff.prompt),
      h('div', { class: 'row' }, 'Claude Code setup', copyButton(handoff.setup.claudeCode)), h('pre', {}, handoff.setup.claudeCode),
      h('div', { class: 'row' }, 'MCP config', copyButton(JSON.stringify({ mcpServers: { 'job-finder-run': { type: 'http', url: handoff.mcp.url, headers: handoff.mcp.headers } } }, null, 2))),
    ) : null,
    h('h2', {}, `Tool calls (${data.tools.length})`),
    table(['#', 'Tool', 'State', 'Request', 'Result', 'When'], data.tools.map(t => h('tr', {},
      h('td', {}, t.sequence), h('td', {}, t.tool_id), h('td', {}, pill(t.state, t.state === 'succeeded' ? 'good' : 'bad')),
      h('td', {}, h('details', {}, h('summary', {}, 'show'), h('pre', {}, t.request_json))),
      h('td', {}, h('details', {}, h('summary', {}, 'show'), h('pre', {}, t.result_json))), h('td', { class: 'muted' }, when(t.occurred_at))))),
    h('h2', {}, `Spawner requests (${data.exchanges.length})`), exchangesTable(data.exchanges),
    h('details', {}, h('summary', {}, 'Full instructions sent'), h('pre', {}, run.prompt_text)),
    run.outcome_json ? h('details', {}, h('summary', {}, 'Outcome'), h('pre', {}, run.outcome_json)) : null,
  ];
}
function exchangesTable(rows) {
  return table(['When', 'Request', 'Status', 'Body sent', 'Response'], rows.map(x => h('tr', {},
    h('td', { class: 'muted' }, when(x.started_at)), h('td', {}, `${x.method} ${x.url}`),
    h('td', {}, x.error ? pill(x.error, 'bad') : pill(String(x.status), x.status < 400 ? 'good' : 'bad'), ` ${x.duration_ms} ms`),
    h('td', {}, x.request_json ? h('details', {}, h('summary', {}, 'show'), h('pre', {}, x.request_json)) : '—'),
    h('td', {}, x.response_text ? h('details', {}, h('summary', {}, 'show'), h('pre', {}, x.response_text)) : '—'))));
}

// ---------- sources ----------

async function sourcesPage() {
  const [sources, dashboard, policies, status] = await Promise.all([api('/api/sources'), api('/api/dashboard'), api('/api/policies'), api('/api/status')]);
  const field = (label, attrs = {}) => { const input = h('input', { required: true, ...attrs }); return [h('label', {}, label, ' ', input), input]; };
  const [idLabel, idInput] = field('Source id', { pattern: '[a-z0-9][a-z0-9._-]*', placeholder: 'acme-greenhouse' });
  const [keyLabel, keyInput] = field('Source key');
  const [companyLabel, companyInput] = field('Company');
  const [boardLabel, boardInput] = field('Board / company identifier');
  const adapter = h('select', {}, sources.adapters.map(a => h('option', { value: a.id }, a.id)));
  const enabled = h('input', { type: 'checkbox' });

  const [urlLabel, urlInput] = field('Posting URL', { type: 'url', size: 60 });
  const [importCompanyLabel, importCompany] = field('Company');
  const manualText = h('textarea', { rows: 6, placeholder: 'Paste the posting text (if not capturing the page)' });
  const capture = status.capabilities?.capture;

  return [
    h('h1', {}, 'Sources'),
    table(['Source', 'Adapter', 'Enabled', ''], (sources.sources ?? []).map(source => h('tr', {},
      h('td', {}, source.id, h('div', { class: 'muted' }, source.sourceKey)), h('td', {}, source.adapterId),
      h('td', {}, source.enabled ? pill('on', 'good') : pill('off')),
      h('td', {}, h('div', { class: 'row' },
        h('button', { onclick: () => void act(source.enabled ? 'Disabled' : 'Enabled', () => api(`/api/sources/${encodeURIComponent(source.id)}`, { adapterId: source.adapterId, sourceKey: source.sourceKey, config: source.config, enabled: !source.enabled }, 'PUT')) }, source.enabled ? 'Disable' : 'Enable'),
        h('button', { disabled: !source.enabled, onclick: () => void act('Discovery finished', () => api(`/api/sources/${encodeURIComponent(source.id)}/discover`, {})) }, 'Discover now')))))),
    h('details', { class: 'card' }, h('summary', {}, 'Add a source'),
      h('form', { onsubmit: event => { event.preventDefault(); void act('Source saved', () => api(`/api/sources/${encodeURIComponent(idInput.value)}`, {
        adapterId: adapter.value, sourceKey: keyInput.value, enabled: enabled.checked,
        config: { sourceKey: keyInput.value, companyName: companyInput.value, boardId: boardInput.value } }, 'PUT')); } },
        idLabel, h('label', {}, 'Adapter ', adapter), keyLabel, companyLabel, boardLabel, h('label', { class: 'inline' }, enabled, 'Enabled'),
        h('div', { class: 'row' }, h('button', { class: 'primary' }, 'Save source')))),
    h('h2', {}, 'Add a posting by hand'),
    h('div', { class: 'card' }, urlLabel, importCompanyLabel, manualText,
      h('div', { class: 'row' },
        h('button', { disabled: !capture, title: capture ? '' : 'No browser configured', onclick: () => void act('Posting captured', () => api('/api/import/url', { url: urlInput.value, company: importCompany.value })) }, 'Capture page'),
        h('button', { onclick: () => void act('Posting recorded', () => api('/api/import/manual', { url: urlInput.value, company: importCompany.value, descriptionText: manualText.value })) }, 'Save pasted text'))),
    h('h2', {}, 'Recent discovery runs'),
    table(['Source', 'State', 'Started', 'Finished'], dashboard.searchRuns.map(r => h('tr', {},
      h('td', {}, r.source_key), h('td', {}, r.error_json ? pill(r.state, 'bad') : r.state), h('td', { class: 'muted' }, when(r.created_at)), h('td', { class: 'muted' }, when(r.finished_at))))),
    h('h2', {}, 'Site policies'),
    h('p', { class: 'muted' }, 'Whether the app may submit on a site. Sends are refused unless the site policy permits them.'),
    table(['Site', 'Adapter', 'Submit allowed', 'Revision'], (policies.policies ?? []).map(p => h('tr', {},
      h('td', {}, p.siteUrl ?? p.site_url), h('td', {}, p.adapterId ?? p.adapter_id),
      h('td', {}, (p.capabilities?.submit ?? JSON.parse(p.capabilities_json ?? '{}').submit) ? pill('yes', 'good') : pill('no')), h('td', {}, p.revision)))),
  ];
}

// ---------- library ----------

async function libraryPage() {
  const data = await api('/api/library');
  const profile = data.profiles.at(-1), template = data.templates.at(-1);
  const editor = (value, rows = 12) => h('textarea', { rows, spellcheck: false }, JSON.stringify(value, null, 2));
  const profileEditor = editor(profile?.data ?? { contact: { name: '', email: '' }, summary: '', facts: [], suggestions: [] });
  const bulletsEditor = editor(data.bullets.map(b => ({ bulletId: b.bulletId, prose: b.prose, tags: b.tags })), 16);
  const templateEditor = editor(template?.data ?? { name: 'Base', sections: [] });
  const parse = editorEl => { try { return JSON.parse(editorEl.value); } catch { throw new Error('That is not valid JSON'); } };
  return [
    h('h1', {}, 'Library'),
    h('p', { class: 'muted' }, `${data.profiles.length} profile revision(s), ${data.bullets.length} bullet(s), ${data.templates.length} template revision(s). Every save is a new revision; tailoring uses the latest.`),
    h('h2', {}, 'Profile'), profileEditor,
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => void act('Profile saved', () => api('/api/library/profile', { profileId: profile?.profileId ?? 'primary', data: parse(profileEditor), carryBullets: true }, 'PUT')) }, 'Save profile')),
    h('h2', {}, 'Bullets'), bulletsEditor,
    h('div', { class: 'row' }, h('button', { class: 'primary', disabled: !profile, onclick: () => void act('Bullets saved', () => api('/api/library/bullets', { profileRevisionId: data.profiles.at(-1).id, bullets: parse(bulletsEditor) }, 'PUT')) }, 'Save bullets')),
    h('h2', {}, 'Template'), templateEditor,
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => void act('Template saved', () => api('/api/library/template', { templateId: template?.templateId ?? 'base', data: parse(templateEditor) }, 'PUT')) }, 'Save template')),
    h('h2', {}, 'Backup'),
    h('div', { class: 'row' },
      h('button', { onclick: async () => { const value = await api('/api/library/export'); const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' })); h('a', { href: url, download: 'library.json' }).click(); } }, 'Export library'),
      h('label', { class: 'inline' }, 'Import ', h('input', { type: 'file', accept: 'application/json', onchange: event => {
        const file = event.target.files[0]; if (!file) return;
        void act('Library imported', async () => api('/api/library/import', JSON.parse(await file.text())));
      } }))),
  ];
}

// ---------- activity ----------

async function activityPage() {
  const [dashboard, exchanges] = await Promise.all([api('/api/dashboard'), api('/api/spawner/exchanges?limit=50')]);
  return [
    h('h1', {}, 'Activity'),
    h('h2', {}, 'Decisions'),
    table(['When', 'Decision', 'On', 'Reason'], dashboard.decisions.map(d => h('tr', {},
      h('td', { class: 'muted' }, when(d.created_at)), h('td', {}, pill(d.decision, d.decision === 'approve' ? 'good' : 'bad')),
      h('td', {}, d.subject_type), h('td', {}, d.reason === LAZY_REASON ? pill('lazy pass', 'lazy') : d.reason)))),
    h('h2', {}, 'Agent runs'),
    table(['Started', 'State', 'Harness / model', 'Via'], dashboard.agents.map(r => h('tr', {},
      h('td', {}, h('a', { href: `#/run/${r.id}` }, when(r.created_at))), h('td', {}, r.state), h('td', {}, `${r.agent} · ${r.model}`), h('td', {}, r.spawner_provider)))),
    h('h2', {}, 'Tasks'),
    table(['Updated', 'Kind', 'State', 'Attempt'], dashboard.tasks.map(t => h('tr', {},
      h('td', { class: 'muted' }, when(t.updated_at)), h('td', {}, t.kind), h('td', {}, t.state), h('td', {}, `${t.attempt}/${t.max_attempts}`)))),
    h('h2', {}, 'Spawner requests'), exchangesTable(exchanges.exchanges),
  ];
}

// ---------- settings ----------

async function settingsPage() {
  const [saved, status, personas] = await Promise.all([api('/api/settings'), api('/api/status'), api('/api/personas')]);
  const value = structuredClone(saved.value);
  const check = (obj, key, label) => h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: Boolean(obj[key]), onchange: e => { obj[key] = e.target.checked; } }), label);
  const text = (obj, key, label, attrs = {}) => h('label', {}, label, ' ', h('input', { size: 50, value: obj[key] ?? '', ...attrs, onchange: e => {
    const v = e.target.value.trim(); if (v === '') delete obj[key]; else obj[key] = attrs.type === 'number' ? Number(v) : v; } }));
  const raw = h('textarea', { rows: 18, spellcheck: false }, JSON.stringify(saved.value, null, 2));
  const save = body => act('Settings saved', () => api('/api/settings', { expectedRevision: saved.revision, value: body }, 'PUT'));
  return [
    h('h1', {}, 'Settings'),
    h('p', { class: 'muted' }, `Revision ${saved.revision}. ${status.scheduler?.reason ?? ''}`),
    h('h2', {}, 'Running'),
    h('div', { class: 'row' }, check(value, 'enabled', 'Enabled'), check(value, 'paused', 'Paused')),
    h('label', {}, 'Mode ', h('select', { onchange: e => { value.mode = e.target.value; } }, ['draft', 'review', 'automatic'].map(m => h('option', { value: m, selected: value.mode === m || undefined }, m)))),
    h('h2', {}, 'Review gates'),
    h('p', { class: 'muted' }, 'Only the submission gate is enforced today; the others are recorded but do not pause work yet.'),
    h('div', { class: 'row' }, Object.keys(value.reviewGates).map(key => check(value.reviewGates, key, key))),
    h('h2', {}, 'Agent runs'),
    h('label', {}, 'Provider ', h('select', { onchange: e => { value.spawner.provider = e.target.value; } },
      ['switchboard', 'manual'].concat(value.spawner.provider && !['switchboard', 'manual'].includes(value.spawner.provider) ? [value.spawner.provider] : [])
        .map(p => h('option', { value: p, selected: value.spawner.provider === p || undefined }, p)))),
    text(value.spawner, 'baseUrl', 'Spawner URL', { type: 'url' }),
    text(value.spawner, 'bridgeUrl', 'MCP address agents use (blank = this service)', { type: 'url', placeholder: 'http://127.0.0.1:7780/mcp' }),
    text(value.spawner, 'agentCwd', 'Agent working directory (blank = run directory)'),
    text(value.spawner, 'timeoutMinutes', 'Run timeout, minutes (blank = default)', { type: 'number', min: 1 }),
    text(value, 'personaDirectory', 'Persona directory'),
    h('p', { class: 'muted' }, `Personas: ${personas.personas.map(p => `${p.id} (${p.harness} · ${p.model})`).join(', ') || 'none'}${personas.errors?.length ? ` · ${personas.errors.length} with errors` : ''}`),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => void save(value) }, 'Save settings')),
    h('details', {}, h('summary', {}, 'Edit raw JSON'), raw,
      h('button', { onclick: () => { let body; try { body = JSON.parse(raw.value); } catch { return toast('That is not valid JSON', true); } void save(body); } }, 'Save JSON')),
    h('details', {}, h('summary', {}, 'Service details'), json({ dataDirectory: status.dataDirectory, bootstrap: status.bootstrap, capabilities: status.capabilities })),
    h('div', { class: 'row' }, h('button', { onclick: () => { localStorage.removeItem('jobs.token'); showConnect('Token forgotten.'); } }, 'Forget token')),
  ];
}

void render();
