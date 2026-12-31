// Job finder client. Plain modules, no build step. Every server-supplied string is
// rendered as text (never as HTML). There is no login: the service answers only on this
// machine and through tailscale serve.

localStorage.removeItem('jobs.token'); // left by versions that had a login

const LAZY_REASON = 'Lazy pass: approved in bulk without individual review';
// Stages are free strings written by the server; this only prettifies them.
const stageName = stage => String(stage ?? '—').replaceAll('_', ' ');
const duration = ms => ms === null || ms === undefined ? '—' : ms < 60000 ? `${Math.round(ms / 1000)}s` : ms < 3600000 ? `${Math.round(ms / 60000)}m` : ms < 86400000 ? `${(ms / 3600000).toFixed(1)}h` : `${(ms / 86400000).toFixed(1)}d`;
const outcomeKind = outcome => ({ done: 'good', approved: 'good', denied: 'bad', failed: 'bad', cancelled: 'bad' })[outcome] ?? '';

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

async function api(route, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(route, {
    method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120000),
  });
  const value = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const fields = (value?.error?.fields ?? []).map(f => `${f.path}: ${f.message}`);
    throw new Error([value?.error?.message ?? `Request failed (${response.status})`, ...fields].join('\n'));
  }
  return value;
}
/** Runs an action, reports its outcome, and re-renders the current page. */
async function act(label, fn) {
  try { const result = await fn(); if (label) toast(label); await render(); return result; }
  catch (error) { toast(error.message, true); }
}
/** Every stored file comes from its own database table. */
const fileRoute = (hash, kind) => ({ screenshot: `/api/screenshots/${hash}`, receipt: `/api/receipts/${hash}`, resume: `/api/resume-texts/${hash}` })[kind];
async function download(hash, name, kind) {
  const response = await fetch(fileRoute(hash, kind));
  if (!response.ok) return toast('Artifact unavailable.', true);
  const url = URL.createObjectURL(await response.blob());
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const copyButton = (text, label = 'Copy') => h('button', { onclick: async () => { await navigator.clipboard.writeText(text); toast('Copied.'); } }, label);
const table = (headers, rows) => rows.length
  ? h('table', {}, h('thead', {}, h('tr', {}, headers.map(text => h('th', { class: text === '' ? 'check' : '' }, text)))), h('tbody', {}, rows))
  : h('p', { class: 'empty' }, 'Nothing here.');

// ---------- router ----------

const routes = [
  [/^#?\/?$/, () => workPage('active')], [/^#\/history$/, () => workPage('history')], [/^#\/held$/, () => workPage('held')], [/^#\/submitted$/, () => workPage('submitted')], [/^#\/app\/(.+)$/, applicationPage],
  [/^#\/stage\/(.+)$/, stagePage], [/^#\/stats$/, statsPage], [/^#\/sources$/, sourcesPage], [/^#\/library$/, libraryPage],
  [/^#\/activity$/, activityPage], [/^#\/answers$/, answersPage], [/^#\/settings$/, settingsPage],
];
let rendering = 0;
let renderedHash = null;
async function render() {
  const hash = location.hash || '#/';
  for (const link of $('nav').querySelectorAll('a')) link.classList.toggle('active', link.getAttribute('href') === hash || (/^#\/(app|stage)\//.test(hash) && link.getAttribute('href') === '#/'));
  const ticket = ++rendering;
  for (const [pattern, page] of routes) {
    const match = hash.match(pattern);
    if (!match) continue;
    try {
      const content = await page(...match.slice(1).map(decodeURIComponent));
      if (ticket === rendering) {
        // Only on the same page: a draft belongs to the page it was typed on.
        const kept = hash === renderedHash ? keepDrafts($('view')) : new Map();
        $('view').replaceChildren(...[content].flat(Infinity).filter(node => node !== null && node !== undefined && node !== false));
        restoreDrafts($('view'), kept);
        renderedHash = hash;
      }
    } catch (error) { if (ticket === rendering) $('view').replaceChildren(h('h1', {}, 'Error'), h('pre', {}, error.message)); }
    // Only the newest redraw releases: a newer one still being built may already hold pictures.
    if (ticket === rendering) releaseBlobs();
    void refreshHeader();
    return;
  }
  $('view').replaceChildren(h('h1', {}, 'Not found'));
  if (ticket === rendering) releaseBlobs();
}
async function refreshHeader() {
  try {
    const [status, work, answers, live] = await Promise.all([api('/api/status'), api('/api/work?view=active'), api('/api/questions'), api('/api/challenges')]);
    $('service-state').textContent = status.scheduler?.reason ?? '';
    $('review-count').textContent = String(work.needsYou); $('review-count').hidden = work.needsYou === 0;
    $('answer-count').textContent = String(answers.unanswered); $('answer-count').hidden = answers.unanswered === 0;
    showChallenges(live.challenges);
    showCodes(live.codes ?? []);
  } catch { /* the page itself reports errors */ }
}

// A send waiting for a person to solve a CAPTCHA puzzle in the browser window. It is live: the
// send carries on by itself once the puzzle is solved, so this is checked every few seconds.
// Redrawn only when the sends change, so a reason being typed is never wiped by the refresh.
const alerted = new Set();
let challengesShown = '';
function showChallenges(challenges) {
  const banner = $('challenge-banner');
  const key = JSON.stringify([challenges.map(c => c.attemptId), 'Notification' in window && Notification.permission]);
  if (key === challengesShown) return;
  challengesShown = key;
  banner.hidden = challenges.length === 0;
  if (!challenges.length) { banner.replaceChildren(); return; }
  const time = iso => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  // When the site will not take it (flagged as spam, an error after solving), say so: the send
  // ends now instead of at the end of the wait, and you apply to that one on the site yourself.
  const notSent = c => {
    const why = h('input', { type: 'text', placeholder: 'Why (e.g. flagged as spam)', size: 24 });
    const button = h('button', { type: 'submit', title: 'Ends this send now. Nothing is sent, and the application waits for you to apply on the site yourself.' }, 'Not sent: I\'ll apply myself');
    return h('form', { class: 'row', onsubmit: event => {
      event.preventDefault();
      button.disabled = true; button.textContent = 'Stopping…';
      void api(`/api/applications/${c.applicationId}/not-sent`, { reason: why.value || 'the site did not take it' })
        .then(() => toast('Stopped: nothing was sent. Apply on the site yourself, then record it on the case.'), error => {
          toast(error.message, true); button.disabled = false; button.textContent = 'Not sent: I\'ll apply myself';
        });
    } }, h('a', { href: `#/app/${c.applicationId}` }, `${c.company} — ${c.title}`), ` (waiting until ${time(c.until)}) `, why, button);
  };
  banner.replaceChildren(
    h('strong', {}, 'Solve a CAPTCHA puzzle in the job-finder browser window. '),
    'The application sends itself once it is solved; if it is not, nothing is sent.',
    ...challenges.map(notSent),
    'Notification' in window && Notification.permission === 'default'
      ? h('button', { onclick: () => void Notification.requestPermission().then(() => showChallenges(challenges)) }, 'Alert me on this computer') : null);
  for (const c of challenges) {
    if (alerted.has(c.attemptId)) continue;
    alerted.add(c.attemptId);
    if ('Notification' in window && Notification.permission === 'granted') new Notification('Job finder: solve a CAPTCHA', { body: `${c.company} — ${c.title}: solve it in the job-finder browser window.` });
  }
}
// A send waiting for the code a site emailed you (Greenhouse's email verification): enter it
// here and the send types it in and presses submit again. Redrawn only when what it shows
// changes, so a code being typed is never wiped by the refresh.
let codesShown = '';
function showCodes(codes) {
  const banner = $('code-banner');
  const key = JSON.stringify(codes.map(c => [c.attemptId, c.error, c.inbox?.reading, c.inbox?.error]));
  if (key === codesShown) return;
  codesShown = key;
  banner.hidden = codes.length === 0;
  if (!codes.length) { banner.replaceChildren(); return; }
  const time = iso => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  banner.replaceChildren(...codes.map(c => {
    const input = h('input', { type: 'text', autocomplete: 'one-time-code', inputmode: 'text', placeholder: 'Code from the email', size: 14, spellcheck: false });
    const send = h('button', { class: 'primary', type: 'submit' }, 'Send code');
    return h('form', { class: 'row', onsubmit: event => {
      event.preventDefault();
      if (!input.value.trim()) return toast('Enter the code from the email first.', true);
      send.disabled = true; send.textContent = 'Sending…';
      void api(`/api/applications/${c.applicationId}/email-code`, { code: input.value }).then(() => toast('Code entered: the application is being sent'), error => {
        toast(error.message, true); send.disabled = false; send.textContent = 'Send code';
      });
    } },
      h('strong', {}, 'Enter the code the site emailed you: '),
      h('a', { href: `#/app/${c.applicationId}` }, `${c.company} — ${c.title}`), ' ',
      c.error ? h('span', { class: 'bad-text' }, `The site said: ${c.error} `) : null,
      input, send, h('span', { class: 'muted' }, ` waiting until ${time(c.until)}; without it nothing is sent.`),
      c.inbox?.reading ? h('span', { class: 'muted' }, c.inbox.error ? ` The code inbox could not be read: ${c.inbox.error}` : ' Also watching the code inbox: it is entered by itself if the email arrives there.') : null);
  }));
  banner.querySelector('input')?.focus();
  for (const c of codes) {
    const id = `code:${c.attemptId}:${c.error ?? ''}`;
    if (alerted.has(id)) continue;
    alerted.add(id);
    if ('Notification' in window && Notification.permission === 'granted') new Notification('Job finder: enter the emailed code', { body: `${c.company} — ${c.title}: enter the code the site emailed you.` });
  }
}
setInterval(() => { if (!document.hidden) void refreshHeader(); }, 8000);
window.addEventListener('hashchange', () => void render());

// ---------- work items ----------

let onlyNeedsYou = sessionStorage.getItem('jobs.needsYou') === '1';

/** Runs one action per item, carrying on past failures, and reports both. */
async function runBulk(label, items, fn) {
  const failures = [];
  let done = 0;
  for (const item of items) {
    try { if (await fn(item) !== false) done++; } catch (error) { failures.push(`${item.company} — ${item.title}: ${error.message}`); }
  }
  toast(failures.length ? `${label}: ${done} done, ${failures.length} failed\n${failures.join('\n')}` : `${label}: ${done} done${done < items.length ? `, ${items.length - done} had nothing to do` : ''}`, failures.length > 0);
}
/** Approves whatever this item is waiting on you to approve. Returns false if nothing was. */
async function approveWaiting(item, reason, settingsRevision) {
  let any = false;
  for (const entry of item.waiting) {
    if (entry.reviewId) {
      await api(`/api/reviews/${entry.reviewId}/decision`, { expectedVersion: entry.version, expectedSettingsRevision: settingsRevision, decision: 'approve', reason });
      any = true;
    } else if (entry.kind === 'application-approval') {
      await api(`/api/attempts/${entry.attemptId}/approve`, { expectedManifestHash: entry.manifestHash, reason });
      any = true;
    }
  }
  return any;
}
/** A send the site accepted after its attempt was already closed (as unknown, say): its outcome was not recorded. */
const sentButNotRecorded = result => `the send finished as submitted, but the attempt was already closed as ${result.state}, so it was not recorded: confirm the outcome on the case`;
/**
 * Moves an application one step on: approves what waits on your approval, or, when it is
 * approved and ready, sends it. Returns false when it had neither. A send the service refused
 * (draft mode, a site that stops sending…) is reported as a failure, never counted as sent.
 */
async function advance(item, reason, settingsRevision) {
  if (await approveWaiting(item, reason, settingsRevision)) return true;
  const send = item.waiting.find(entry => entry.kind === 'send');
  if (!send) return false;
  // Queued for the background send job, which sends them one at a time (closing this page stops nothing).
  await api(`/api/attempts/${send.attemptId}/queue-send`, { reason });
  return true;
}
const stepCounts = list => ({ approve: list.filter(item => item.waiting.some(entry => entry.reviewId || entry.kind === 'application-approval')).length,
  send: list.filter(item => !item.waiting.some(entry => entry.reviewId || entry.kind === 'application-approval') && item.waiting.some(entry => entry.kind === 'send')).length });
const stepQuestion = (list, how) => { const { approve, send } = stepCounts(list);
  if (!approve && !send) return `Nothing${how.replace(/^ for/, ' among')} is waiting on an approval or a send. Continue anyway?`;
  return `${[approve ? `Approve ${approve}` : null, send ? `SEND ${send} to the employer${send === 1 ? '' : 's'} (the background send job sends them one at a time)` : null].filter(Boolean).join(' and ')}${how}?${send ? ' A sent application cannot be taken back.' : ''}`; };
const cancelItem = (item, reason) => api(`/api/work/${item.id}/cancel`, { reason });
/** Asks for the reason, then cancels. Returns null if you changed your mind. */
const askCancelReason = (what = 'this application') => {
  const reason = prompt(`Why cancel ${what}? (kept with the case)`);
  return reason === null ? null : reason.trim() || 'No reason given';
};
/** Sent, or a send whose outcome is in doubt: never cancelled or added back. */
const SENT = ['submitted', 'submitting'];
const STARTABLE = ['discovered', 'captured', 'screened', 'held'];
/** Into the queue: anything cancelled, excluded or held that was never sent, unless its posting is gone. */
const addToQueueButton = item => SENT.includes(item.state) ? h('span', { class: 'muted' }, 'sent')
  : item.stateCode === 'posting_closed' ? h('span', { class: 'muted', title: 'The job posting is no longer available' }, 'posting gone')
  : h('button', { title: 'Add it to the queue; it starts again from tailoring and stays in the queue past its company\'s limit',
    onclick: () => void act('Added to the queue', () => api(`/api/work/${item.id}/add-to-queue`, {})) }, 'Add to queue');
/** How a case ended, in words. */
const ENDED_AS = { posting_closed: 'Cancelled: posting no longer available', by_you: 'Cancelled by you', duplicate: 'Cancelled: same job', board_off: 'Board switched off', excluded: 'Excluded by screening' };
const endedKey = item => item.state === 'excluded' ? 'excluded' : item.state === 'board_off' ? 'board_off' : item.stateCode ?? 'by_you';
/** What a case that needs nothing from you is doing: an agent at work, or waiting in the queue for the background job. */
const QUEUED = '__queued', WORKING = '__working', OTHER = '__other';
const idleKind = item => item.waiting.length ? null : item.agent ? WORKING : STARTABLE.includes(item.state) ? QUEUED : OTHER;
const IDLE_LABELS = { [WORKING]: 'An agent is working on it', [QUEUED]: 'In the queue: the background job starts it', [OTHER]: 'Something else (not waiting on me)' };
/** What a decision was about, in words: an application attempt is the filled form (answers and résumé) approved for sending. */
const decisionSubject = type => ({ resume: 'Résumé', 'application-attempt': 'Filled application', application: 'Application' })[type] ?? type;
const policyLabel = item => `résumé ${item.policies.resume} · application ${item.policies.application}`;

function waitingLine(item) {
  const todo = item.adapterTodo ? h('div', {}, pill('adapter todo', item.adapterTodo.unique ? 'warn' : ''), ' ', item.adapterTodo.note) : null;
  if (todo && !item.waiting.length) return todo;
  if (item.waiting.length) return item.waiting.map(entry => h('div', {}, pill(entry.kind.replace('-', ' '), entry.kind.startsWith('agent') ? 'bad' : 'warn'), ' ', entry.detail,
    entry.kind === 'questions' ? [' ', h('a', { href: '#/answers' }, 'Answer them')] : null,
    entry.kind === 'choose-kind' ? [' ', h('a', { href: `#/app/${item.id}` }, 'Choose one and press Start')] : null));
  // A send in progress (it may be waiting on an emailed code): nothing to do but wait.
  if (item.sending) return h('span', {}, pill('sending', 'good'), ' Sending to the employer…');
  if (item.stage?.stage === 'waiting_on_send') return h('span', {}, pill('queued', 'good'), ' ', item.stage.detail ?? 'Waiting on the background send job');
  if (item.agent) return h('span', { class: 'muted' }, `An agent is working on it: ${item.agent.state}${item.agent.sessions ? ` · session ${item.agent.sessions}` : ''} · ${item.agent.toolCalls} tool calls`);
  if (STARTABLE.includes(item.state)) return h('span', { class: 'muted' }, 'In the queue: the background job starts it (or press Start)');
  if (item.blockReason) return h('span', { class: 'muted' }, item.blockReason);
  return h('span', { class: 'muted' }, item.state);
}

// The pipeline's stages, furthest along first: the list's default order.
const STAGE_ORDER = ['apply_yourself', 'waiting_on_send', 'ready_to_send', 'approve', 'needs_input', 'answer', 'resume_review', 'edit', 'assemble', 'ready_to_prepare', 'screened', 'captured', 'new'];
const stageRank = item => { const at = STAGE_ORDER.indexOf(item.stage?.stage); return at < 0 ? STAGE_ORDER.length : at; };
// What an application can be waiting on you for, in full: an error first, then nearest to sending.
const WAITING_LABELS = { error: 'Error (needs a look)', 'apply-yourself': 'Apply on the site yourself', send: 'Approved and ready to send', 'application-approval': 'Approve the filled application', resume: 'Review résumé',
  questions: 'Answer questions', screening: 'Screening could not decide', 'choose-kind': 'Choose the kind of résumé', 'start-failed': 'Start failed', 'agent-failed': 'Agent could not be sent',
  'agent-idle': 'Agent gone quiet', 'possible-duplicate': 'Possible duplicate' };
const WAITING_ORDER = Object.keys(WAITING_LABELS);
const waitingLabel = entry => WAITING_LABELS[entry.kind] ?? entry.detail ?? entry.kind;
const waitingRank = item => item.waiting.length
  ? Math.min(...item.waiting.map(entry => { const at = WAITING_ORDER.indexOf(entry.kind); return at < 0 ? WAITING_ORDER.length : at; })) : WAITING_ORDER.length + 1;
const timeOf = value => typeof value === 'number' ? value : Date.parse(value) || 0;
const SORTS = { company: item => item.company.toLowerCase(), role: item => item.title.toLowerCase(), stage: stageRank, waiting: waitingRank, updated: item => -timeOf(item.updatedAt),
  interview: item => item.interviewScheduled ? 0 : 1, stages: item => -Number(item.stages ?? 0), ended: item => ENDED_AS[endedKey(item)] ?? '' };
const order = (a, b) => typeof a === 'string' ? a.localeCompare(b) : a - b;
/** Filters and sort order on each list, kept for this browser tab. */
const LIST_DEFAULTS = { company: '', role: '', id: '', stage: '', waiting: '', duplicate: false, interview: '', ended: '', excluded: false, sort: null };
const listStates = {};
const listStateFor = view => listStates[view] ??= Object.assign({ ...LIST_DEFAULTS }, JSON.parse(sessionStorage.getItem(`jobs.list.${view}`) ?? (view === 'active' ? sessionStorage.getItem('jobs.list') : null) ?? '{}'),
  // "Nothing" was split into what is happening instead.
  view === 'active' && /"waiting":"__none"/.test(sessionStorage.getItem(`jobs.list.${view}`) ?? sessionStorage.getItem('jobs.list') ?? '') ? { waiting: '' } : {});
const saveListState = view => sessionStorage.setItem(`jobs.list.${view}`, JSON.stringify(listStates[view]));
const idMatches = (item, needle) => [item.id, item.jobId, ...(item.postingIds ?? [])].some(value => String(value ?? '').toLowerCase().includes(needle));
const VIEW_TITLES = { active: 'Applications', held: 'Held', submitted: 'Submitted', history: 'History' };
let workFetch = 0;

async function workPage(view) {
  const state = listStateFor(view);
  const save = () => saveListState(view);
  // Long lists (Held, and History with its thousands of excluded jobs) are narrowed on the server
  // as well, so a search finds jobs past the first page; the rest are filtered in the browser.
  const serverSide = () => view === 'held' || (view === 'history' && state.excluded);
  const query = () => {
    const params = new URLSearchParams({ view });
    if (view === 'history' && state.excluded) params.set('excluded', '1');
    if (serverSide()) for (const key of ['company', 'role', 'id', 'ended']) if (state[key].trim()) params.set(key, state[key].trim());
    return `/api/work?${params}`;
  };
  const [first, settings] = await Promise.all([api(query()), api('/api/settings')]);
  let data = first;
  const title = h('h1', {}, `${VIEW_TITLES[view]} (${data.counts[view]})`);
  const itemsOf = () => view === 'active' && onlyNeedsYou ? data.items.filter(item => item.needsYou) : data.items;
  let items = itemsOf();
  const selected = new Set();
  let visible = [];
  const shown = () => {
    const company = state.company.trim().toLowerCase(), role = state.role.trim().toLowerCase(), id = state.id.trim().toLowerCase();
    const kept = items.filter(item => (!company || item.company.toLowerCase().includes(company))
      && (!role || item.title.toLowerCase().includes(role))
      && (!id || idMatches(item, id))
      && (view !== 'active' || !state.stage || item.stage?.stage === state.stage)
      && (view !== 'active' || !state.waiting || (IDLE_LABELS[state.waiting] ? idleKind(item) === state.waiting : item.waiting.some(entry => entry.kind === state.waiting)))
      && (view !== 'active' || !state.duplicate || item.waiting.some(entry => entry.kind === 'possible-duplicate'))
      && (view !== 'submitted' || !state.interview || (state.interview === 'yes') === item.interviewScheduled)
      && (view !== 'history' || !state.ended || endedKey(item) === state.ended));
    const { key, dir } = state.sort ?? {};
    const position = new Map(data.items.map((item, index) => [item.id, index]));
    // Unsorted: the main list furthest along first, Held best first, the others most recently updated.
    // A chosen column breaks ties by most recently updated.
    const compare = key && SORTS[key] ? (a, b) => dir * order(SORTS[key](a), SORTS[key](b)) || order(SORTS.updated(a), SORTS.updated(b))
      : view === 'active' ? (a, b) => order(stageRank(a), stageRank(b)) || order(SORTS.updated(a), SORTS.updated(b))
      : view === 'held' ? (a, b) => position.get(a.id) - position.get(b.id)
      : (a, b) => order(SORTS.updated(a), SORTS.updated(b));
    return kept.sort(compare);
  };
  const checkAll = h('input', { type: 'checkbox', onchange: () => {
    if (checkAll.checked) for (const item of visible) selected.add(item.id); else selected.clear();
    refresh();
  } });
  const chosen = () => visible.filter(item => selected.has(item.id));
  const nextSteps = () => visible.filter(item => item.waiting.some(entry => entry.reviewId || entry.kind === 'application-approval' || entry.kind === 'send'));
  const bulk = (label, fn, opts = {}) => h('button', { class: opts.class, onclick: () => {
    const picked = opts.all ? visible : chosen();
    if (!picked.length) return toast(opts.all ? 'Nothing to do.' : 'Select at least one application.', true);
    if (opts.confirm && !confirm(opts.confirm(picked.length))) return;
    const extra = opts.ask ? opts.ask(picked.length) : undefined;
    if (opts.ask && extra === null) return;
    void act(null, () => runBulk(label, picked, item => fn(item, extra)));
  } }, label);
  // Both move applications one step on: an approval is given, an approved one is sent.
  const lazy = bulk('Lazy pass', item => advance(item, LAZY_REASON, settings.revision), {
    class: 'lazy', all: true, confirm: () => nextSteps().length ? stepQuestion(nextSteps(), ` for every application${visible.length < items.length ? ' shown' : ''}, without reviewing them (recorded as a lazy pass)`) : 'Nothing is waiting on an approval or a send.' });

  // ----- filters -----
  const set = (field, value) => { state[field] = value; save(); refresh(); };
  let reloadTimer;
  // A long list is fetched again as the text filters change.
  const reload = () => { clearTimeout(reloadTimer); reloadTimer = setTimeout(async () => {
    const mine = ++workFetch;
    const next = await api(query()).catch(error => { toast(error.message, true); return null; });
    if (!next || mine !== workFetch) return;
    data = next; items = itemsOf(); refresh();
  }, 300); };
  const text = (field, placeholder) => h('input', { type: 'text', placeholder, value: state[field], oninput: e => {
    state[field] = e.target.value; save(); refresh();
    if (serverSide()) reload();
  } });
  const countBy = (list, keyOf) => list.reduce((counts, item) => { for (const key of keyOf(item)) counts.set(key, (counts.get(key) ?? 0) + 1); return counts; }, new Map());
  const option = (value, label, current) => h('option', { value, selected: value === current || undefined }, label);
  const extras = [];
  if (view === 'active') {
    const stages = countBy(items, item => [item.stage?.stage ?? '']);
    const waitingKinds = countBy(items, item => item.waiting.length ? [...new Set(item.waiting.map(entry => entry.kind))].filter(kind => kind !== 'possible-duplicate') : [idleKind(item)]);
    const kindLabels = new Map(items.flatMap(item => item.waiting.map(entry => [entry.kind, waitingLabel(entry)])));
    const rank = kind => IDLE_LABELS[kind] ? 90 + Object.keys(IDLE_LABELS).indexOf(kind) : WAITING_ORDER.indexOf(kind) >>> 0;
    extras.push(h('select', { onchange: e => set('stage', e.target.value) }, option('', 'Any stage', state.stage),
        [...stages.keys()].sort((a, b) => order(stageRank({ stage: { stage: a } }), stageRank({ stage: { stage: b } }))).map(stage => option(stage, `${stageName(stage || null)} (${stages.get(stage)})`, state.stage))),
      h('select', { onchange: e => set('waiting', e.target.value) }, option('', 'Waiting on anything', state.waiting),
        [...waitingKinds.keys()].sort((a, b) => order(rank(a), rank(b)))
          .map(kind => option(kind, `${IDLE_LABELS[kind] ?? kindLabels.get(kind)} (${waitingKinds.get(kind)})`, state.waiting))),
      h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: state.duplicate, onchange: e => set('duplicate', e.target.checked) }),
        `Possible duplicate (${items.filter(item => item.waiting.some(entry => entry.kind === 'possible-duplicate')).length})`));
  }
  if (view === 'submitted') extras.push(h('select', { onchange: e => set('interview', e.target.value) }, option('', 'Interview: any', state.interview),
    option('yes', `Interview scheduled (${items.filter(item => item.interviewScheduled).length})`, state.interview),
    option('no', `No interview (${items.filter(item => !item.interviewScheduled).length})`, state.interview)));
  if (view === 'history') {
    const ended = countBy(items, item => [endedKey(item)]);
    // Counts only when the whole list is here (with excluded jobs it comes a page at a time).
    extras.push(h('select', { onchange: e => { set('ended', e.target.value); if (serverSide()) reload(); } }, option('', 'Resolved as: any', state.ended),
        Object.entries(ENDED_AS).filter(([key]) => key !== 'excluded' || state.excluded).map(([key, label]) => option(key, `${label}${!serverSide() && ended.has(key) ? ` (${ended.get(key)})` : ''}`, state.ended))),
      h('label', { class: 'inline', title: 'Jobs screening excluded: kept only so they are not screened again' },
        h('input', { type: 'checkbox', checked: state.excluded, onchange: e => { state.excluded = e.target.checked; if (!state.excluded && state.ended === 'excluded') state.ended = ''; save(); void render(); } }),
        `Show excluded (${data.counts.excluded})`));
  }
  const showing = h('span', { class: 'muted' });
  const filterFields = ['company', 'role', 'id', 'stage', 'waiting', 'duplicate', 'interview', 'ended'];
  const clear = h('button', { onclick: () => { for (const field of filterFields) state[field] = LIST_DEFAULTS[field]; save(); void render(); } }, 'Clear filters');
  const filters = h('div', { class: 'row filters' }, text('company', 'Company'), text('role', 'Role'), text('id', 'Job id'), extras, clear, showing);

  // ----- the table -----
  const holder = h('div', {});
  const heading = (label, key) => {
    const current = state.sort?.key === key;
    return h('th', { class: 'sortable', title: 'Sort by this column; again to reverse', onclick: () => {
      state.sort = current ? { key, dir: -state.sort.dir } : { key, dir: 1 }; save(); refresh();
    } }, label, current ? (state.sort.dir > 0 ? ' ▲' : ' ▼') : '');
  };
  const updated = item => h('td', { class: 'muted' }, when(item.updatedAt));
  // Built on every redraw, so each heading knows the current sort (its arrow, and whether a click reverses it).
  const columns = () => ({
    active: [h('th', { class: 'check' }), heading('Company', 'company'), heading('Role', 'role'), heading('Stage', 'stage'), heading('Waiting on', 'waiting'), heading('Updated', 'updated')],
    held: [heading('Company', 'company'), heading('Role', 'role'), heading('Updated', 'updated'), h('th', {})],
    submitted: [heading('Company', 'company'), heading('Role', 'role'), heading('Interview scheduled', 'interview'), heading('Updated', 'updated')],
    history: [heading('Company', 'company'), heading('Role', 'role'), heading('Resolved as', 'ended'), heading('Stages', 'stages'), heading('Updated', 'updated'), h('th', {})],
  })[view];
  const row = item => {
    if (view === 'held') return h('tr', {}, h('td', {}, item.company), roleCell(item), updated(item), h('td', {}, addToQueueButton(item)));
    if (view === 'submitted') return h('tr', {}, h('td', {}, item.company), roleCell(item), h('td', { class: 'check-mark' }, item.interviewScheduled ? '✓' : ''), updated(item));
    if (view === 'history') return h('tr', {}, h('td', {}, item.company), roleCell(item),
      h('td', {}, pill(ENDED_AS[endedKey(item)] ?? item.state, endedKey(item) === 'posting_closed' ? 'bad' : ''), item.stateReason && item.stateCode !== 'posting_closed' ? h('div', { class: 'muted' }, item.stateReason) : null),
      h('td', {}, item.stages), updated(item), h('td', {}, addToQueueButton(item)));
    const box = h('input', { type: 'checkbox', checked: selected.has(item.id) || undefined, onchange: () => {
      if (box.checked) selected.add(item.id); else selected.delete(item.id);
      checkAll.checked = visible.every(one => selected.has(one.id));
    } });
    return h('tr', { class: item.needsYou ? 'needs-you' : '' }, h('td', { class: 'check' }, box), h('td', {}, item.company), roleCell(item), stageCell(item), h('td', {}, waitingLine(item)), updated(item));
  };
  function refresh() {
    visible = shown();
    for (const id of [...selected]) if (!visible.some(item => item.id === id)) selected.delete(id);
    checkAll.checked = visible.length > 0 && visible.every(item => selected.has(item.id));
    const filtered = visible.length < items.length;
    { const { approve, send } = stepCounts(visible);
      lazy.textContent = `Lazy pass: ${[approve ? `approve ${approve}` : null, send ? `send ${send}` : null].filter(Boolean).join(', ') || 'nothing waiting'}${filtered ? ' shown' : ''}`; }
    const more = data.total > data.items.length ? ` (the first ${data.items.length} of ${data.total}: narrow it down to see the rest)` : '';
    showing.textContent = filtered ? `Showing ${visible.length} of ${items.length}${more}` : more.trim();
    clear.hidden = !filterFields.some(field => state[field] !== LIST_DEFAULTS[field]);
    holder.replaceChildren(!visible.length ? h('p', { class: 'empty' }, 'Nothing here.')
      : h('table', {}, h('thead', {}, h('tr', {}, columns())), h('tbody', {}, visible.map(row))));
  }
  refresh();

  return [title,
    view === 'held' ? h('p', { class: 'muted' }, `Eligible jobs past the per-company limit (${settings.value.perCompany ?? 3}; ${settings.value.perStaffingFirm ?? 25} for staffing firms), best first. Each moves into Applications when one ahead of it at the same company is cancelled, or now with Add to queue. A posting that is taken down is cancelled (checked daily at 4am). Change the limit in Settings.`) : null,
    view === 'history' ? h('p', { class: 'muted' }, 'Cancelled cases, each with its reason, and jobs parked because their board is switched off (screened again when it is switched back on). Jobs screening excluded are kept only so they are never screened again: show them with the box below.') : null,
    view === 'submitted' ? h('p', { class: 'muted' }, 'Sent applications. Add interview rounds on each one\'s page.') : null,
    view === 'active' && data.counts.held ? h('p', { class: 'muted' }, `${data.counts.held} more `, h('a', { href: '#/held' }, 'held'), ' behind the per-company limit.') : null,
    view === 'active' ? h('div', { class: 'row' },
      h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: onlyNeedsYou, onchange: e => { onlyNeedsYou = e.target.checked; sessionStorage.setItem('jobs.needsYou', onlyNeedsYou ? '1' : '0'); void render(); } }),
        `Only what needs me (${data.needsYou})`),
      h('span', { class: 'muted' }, `Default reviews: résumé ${settings.value.reviews.resume}, application ${settings.value.reviews.application}. Furthest along first, then most recently updated; click a column heading to sort by it.`)) : null,
    view === 'active' ? h('div', { class: 'row' },
      h('label', { class: 'inline' }, checkAll, 'Select all'),
      bulk('Start', item => api(`/api/work/${item.id}/start`, {}), { class: 'primary' }),
      bulk('Approve', item => advance(item, 'Approved from the list', settings.revision), { confirm: () => stepQuestion(chosen(), ' for the selected applications') }),
      bulk('Cancel', (item, reason) => cancelItem(item, reason), { ask: n => askCancelReason(`${n} application(s)`) }),
      lazy) : null,
    filters,
    holder,
  ];
}
function roleCell(item) {
  return h('td', {}, h('a', { href: `#/app/${item.id}` }, item.title), item.location ? h('div', { class: 'muted' }, item.location) : null,
    item.priority ? h('div', { class: 'muted' }, item.priority.focus === 'pega' ? pill('Pega', 'good') : null, ' ',
      item.priority.employment ? h('span', { title: item.priority.employment.reason }, pill(item.priority.employment.kind === 'contract-to-hire' ? 'contract-to-hire' : 'contract/temporary', 'warn')) : null, ' ',
      item.priority.reasons.join(' · ')) : null);
}
const stageCell = item => h('td', {}, pill(stageName(item.stage?.stage), item.needsYou ? 'warn' : ''));

// ---------- one application ----------

/**
 * A résumé under review: its kind, and each rewrite beside the original wording with the checks'
 * findings. Each row chooses "Use rewrite" (the default) or "Keep original wording"; nothing
 * changes until Approve, which applies the choices. `keep` collects the bullets to keep as they
 * were; `onChange` runs after each choice.
 */
function resumeReviewDetail(resume, keep, onChange) {
  const choice = edit => {
    const name = `choice-${resume.resumeVersionId}-${edit.bulletId}`;
    const option = (value, label) => h('label', { class: 'inline' }, h('input', { type: 'radio', name, value, checked: (value === 'keep') === keep.has(edit.bulletId) || undefined,
      onchange: () => { if (value === 'keep') keep.add(edit.bulletId); else keep.delete(edit.bulletId); onChange(); } }), ` ${label}`);
    return [option('rewrite', 'Use rewrite'), h('br', {}), option('keep', 'Keep original wording')];
  };
  return h('div', { class: 'card' },
    h('p', {}, resume.target ? pill(`${resume.target} résumé`) : null, ' ', resume.detail),
    resume.targetReason ? h('p', { class: 'muted' }, resume.targetReason) : null,
    resume.edits.length ? table(['Original wording', 'Rewrite', 'Choice'], resume.edits.map(edit => h('tr', {},
      h('td', {}, edit.before, edit.evidence ? h('div', { class: 'muted' }, `Evidence: ${edit.evidence}`) : null),
      h('td', {}, edit.after, edit.reason ? h('div', { class: 'muted' }, `Why: ${edit.reason}`) : null,
        edit.flagged.map(finding => h('div', {}, pill('check', 'warn'), ' ', finding))),
      h('td', { class: 'nowrap' }, choice(edit)))))
      : h('p', { class: 'muted' }, 'No rewrites: original wording only.'));
}

/**
 * Approves a résumé review with the rows marked "Keep original wording" put back first (that
 * makes a new version of the edited résumé, and its review replaces this one).
 */
async function approveResume(entry, keep, reason, settingsRevision) {
  let review = { id: entry.reviewId, version: entry.version };
  if (keep.size) {
    const reverted = await api(`/api/resumes/${entry.resume.resumeVersionId}/revert`, { bulletIds: [...keep] });
    if (!reverted.review) throw new Error('This résumé is no longer waiting for review; refresh the page');
    review = reverted.review;
  }
  return api(`/api/reviews/${review.id}/decision`, { expectedVersion: review.version, expectedSettingsRevision: settingsRevision, decision: 'approve', reason });
}

/** "agent pi/openrouter/deepseek/deepseek-v4.1-flash (session 1)" → "agent · deepseek-v4.1-flash". */
const producer = by => { const agent = /^agent \S*?([^/\s]+)(?: \(session \d+\))?$/.exec(by ?? ''); return agent ? `agent · ${agent[1]}` : by === 'lazy pass' ? by : by ?? '—'; };

/**
 * An application's stage history, readable after many repeats: rows are grouped into rounds
 * (finding and screening the job, then one round per tailoring, which starts with assembling a
 * résumé); a round replaced by a later tailoring is folded away; identical repeated rows show
 * once with a count; "left" reads as "moved on" (or "replaced" when tailoring again ended it).
 */
function historyView(rows) {
  const rounds = [[]];
  for (const row of rows) {
    if (row.stage === 'assemble' && rounds.at(-1).length) rounds.push([]);
    const last = rounds.at(-1).at(-1);
    if (last && last.stage === row.stage && last.detail === row.detail && last.outcome === row.outcome && last.result === row.result) { last.repeats = (last.repeats ?? 1) + 1; last.finishedAt = row.finishedAt; continue; }
    rounds.at(-1).push({ ...row });
  }
  if (!rounds[0].length) rounds.shift();
  const outcome = (row, replaced) => row.finishedAt === null || row.finishedAt === undefined ? pill('in progress', 'warn')
    : row.outcome === 'left' ? pill(replaced && /^Moved on to assemble/.test(row.result ?? '') ? 'replaced' : 'moved on')
    : row.outcome ? pill(row.outcome, outcomeKind(row.outcome)) : '—';
  const body = (round, replaced) => table(['Stage', 'Started', 'Took', 'Outcome', 'By', 'Result', 'Files'], round.map(row => h('tr', { class: row.finishedAt ? '' : 'current' },
    h('td', {}, row.stageRunId ? h('a', { href: `#/stage/${row.stageRunId}` }, stageName(row.stage)) : stageName(row.stage), row.repeats ? h('span', { class: 'muted' }, ` ×${row.repeats}`) : null,
      row.detail ? h('div', { class: 'muted' }, row.detail) : null,
      (row.resends ?? []).map(resend => h('div', { class: 'warn-text' }, `Agent sent again ${resend.by === 'automatic' ? 'automatically' : 'by you'} ${when(resend.at)}`,
        h('span', { class: 'muted' }, resend.previousLastActivity ? ` · the one before was last heard from ${when(resend.previousLastActivity)}` : ' · the one before was never heard from'),
        resend.why ? h('div', { class: 'muted' }, resend.why) : null))),
    h('td', { class: 'muted' }, when(row.enteredAt), row.enteredBy ? h('div', {}, `by ${producer(row.enteredBy)}`) : null),
    h('td', {}, duration(row.durationMs ?? (Date.now() - Date.parse(row.enteredAt)))),
    h('td', {}, outcome(row, replaced)),
    h('td', {}, row.producedBy === 'lazy pass' ? pill('lazy pass', 'lazy') : producer(row.producedBy)),
    h('td', {}, row.result ?? '', row.resultData ? h('details', {}, h('summary', {}, 'data'), json(row.resultData)) : null),
    h('td', {}, (row.artifacts ?? []).map(a => h('div', {}, h('a', { href: '#', onclick: e => { e.preventDefault(); void download(a.hash, `${a.kind}-${short(a.hash)}${a.kind === 'screenshot' ? '.webp' : '.txt'}`, a.kind); } }, a.kind)))))));
  let tailoring = 0;
  return rounds.map((round, index) => {
    const latest = index === rounds.length - 1;
    const isTailoring = round[0].stage === 'assemble';
    if (isTailoring) tailoring++;
    const title = isTailoring ? `Résumé round ${tailoring} · started ${when(round[0].enteredAt)} by ${producer(round[0].enteredBy)}` : `Found and screened · ${when(round[0].enteredAt)}`;
    const replaced = !latest && isTailoring;
    return h('details', { class: 'card', open: latest || undefined }, h('summary', {}, title, replaced ? h('span', { class: 'muted' }, ' · replaced by a later tailoring') : null), body(round, replaced));
  });
}

/**
 * Every time the form was filled, newest first: each with when, what became of it (waiting for
 * approval above, approved, sent, replaced by a later fill, or stopped because an answer
 * revealed a new question) and the filled page and answers as they were then. The fill waiting
 * for your approval is shown in full under Waiting on you, so here it is only named.
 */
const usd = value => value == null ? '—' : `$${Math.round(value).toLocaleString('en-US')}`;
// A period the posting does not state is read from the size of the figures, and says so.
const payText = pay => `${usd(pay.low)}${pay.high !== pay.low ? `–${usd(pay.high)}` : ''}${pay.period === 'hour' ? '/hr' : ' a year'}${pay.periodInferred ? ` (no period stated: read as ${pay.period === 'hour' ? 'hourly' : 'yearly'})` : ''}`;
/** Where a pre-filled salary came from: this posting's stated pay, or comparable postings. */
function salaryEstimate(estimate) {
  const level = `${estimate.level} level (${estimate.levelWhy})`;
  if (estimate.stated) return h('div', { class: 'estimate' }, h('strong', {}, `Pre-filled ${usd(estimate.suggestion)}`), ` — the middle of this posting's own stated pay, ${payText(estimate.stated)}.`);
  if (!estimate.count) return h('div', { class: 'estimate' }, `No estimate: no ${level} postings with stated pay yet.`);
  return h('div', { class: 'estimate' },
    h('div', {}, h('strong', {}, `Pre-filled ${usd(estimate.suggestion)}`), ` — the median of ${estimate.count} ${estimate.basis} that state pay; the middle half is ${usd(estimate.p25)}–${usd(estimate.p75)} a year. This job reads as ${level}${estimate.kind ? `, a ${estimate.kind} role` : ''}.`),
    estimate.widened ? h('div', { class: 'warn-text' }, 'Few postings of this kind at this level, so other engineering roles at the same level are included. Check it.') : null,
    h('details', {}, h('summary', {}, `The closest ${estimate.examples.length} of them`),
      table(['Company', 'Role', 'Location', 'Stated pay'], estimate.examples.map(example => h('tr', {},
        h('td', {}, example.company), h('td', {}, example.applicationId ? h('a', { href: `#/app/${example.applicationId}` }, example.title) : example.title),
        h('td', { class: 'muted' }, example.location ?? ''), h('td', { class: 'nowrap' }, payText(example)))))),
    h('div', { class: 'muted' }, `Hourly pay counts as 2,080 hours a year.${estimate.inferredPeriods ? ` ${estimate.inferredPeriods} of these state no period, so it was read from the size of the figures (yearly from $20,000 up, hourly up to $500).` : ''} Change the amount before saving if it is not what you want.`));
}

/** Close calls on the résumé kind put to Jev: the outcome, then the request and reply as exchanged. */
function kindDecisions(record) {
  const rows = record.modelDecisions ?? [];
  if (!rows.length) return null;
  const parse = text => { try { return JSON.parse(text); } catch { return text; } };
  return [h('h2', {}, 'Résumé kind: Jev'),
    h('p', { class: 'muted' }, 'A close call on the kind of résumé goes to Jev, a decision model. Its choice is taken at or above the Jev threshold in Settings (80% by default); below that, or "uncertain", the choice is yours.'),
    rows.map(row => h('details', { open: row === rows.at(-1) || undefined },
      h('summary', {}, when(row.created_at), ' ', pill(row.outcome, row.outcome === 'chosen' ? 'good' : 'warn'), ' ', row.detail),
      h('div', { class: 'row' }, h('strong', {}, 'Request'), ` ${row.model}`), json(parse(row.request_json)),
      h('div', { class: 'row' }, h('strong', {}, 'Response'), row.http_status ? ` HTTP ${row.http_status}` : ' none'), row.response_json ? json(parse(row.response_json)) : h('p', { class: 'muted' }, 'No reply was received.')))];
}

function formFills(record, latest, reconcileControls) {
  const decided = id => (record.decisions ?? []).filter(decision => decision.subject_id === id && decision.decision === 'approve').at(-1);
  const fills = [
    ...(record.attempts ?? []).map(attempt => ({ at: attempt.created_at, attempt, manifest: attempt.manifest })),
    ...(record.attention ?? []).flatMap(item => {
      let context; try { context = JSON.parse(item.context_json); } catch { return []; }
      const found = context?.foundWhileFilling;
      return found ? [{ at: found.at, stopped: found, manifest: { formUrl: context.formUrl, preparedAt: found.at, fields: found.fields, filled: found.filled,
        answerSources: found.answerSources, formScreenshots: found.formScreenshots, uploads: found.uploads ?? [] } }] : [];
    }),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (!fills.length) return h('p', { class: 'empty' }, 'Not prepared yet.');
  return fills.map(fill => {
    const attempt = fill.attempt, current = attempt && latest && attempt.id === latest.id;
    const approval = attempt ? decided(attempt.id) : null;
    const status = fill.stopped ? [pill('stopped: new question', 'warn'), ` An answer revealed ${fill.stopped.questions.join('; ')}; it was filled again once answered.`]
      : attempt.state === 'draft' ? (current ? [pill('waiting for your approval', 'warn'), ' Shown above, under Waiting on you.'] : [pill('draft')])
      : attempt.state === 'approved' ? [pill('approved', 'good'), approval ? ` ${when(approval.created_at)}${approval.reason ? ` · ${approval.reason}` : ''}` : '', ' · ready to send']
      : attempt.state === 'submitted' ? [pill('sent', 'good'), approval ? ` · approved ${when(approval.created_at)}` : '']
      : attempt.state === 'cancelled' ? [pill('replaced'), ' A later fill (or a new résumé) took its place.', approval ? ` It had been approved ${when(approval.created_at)}.` : '']
      : [pill(attempt.state, attempt.state === 'unknown' ? 'bad' : '')];
    const showDetail = !(current && attempt.state === 'draft');
    return h('details', { class: 'card', open: (current && attempt.state !== 'draft') || undefined },
      h('summary', {}, `Form filled ${when(fill.at)} `, ...status),
      showDetail && fill.manifest ? filledApplication(fill.manifest, attempt?.resume_id ?? fill.manifest.resumeVersionId) : null,
      attempt?.state === 'unknown' ? h('div', { class: 'row' }, reconcileControls(attempt.id)) : null);
  });
}

async function applicationPage(id) {
  const [item, record, pkg, adapters, settings, advice] = await Promise.all([
    api(`/api/work/${id}`), api(`/api/applications/${id}/record`), api(`/api/applications/${id}/package`), api('/api/application-adapters'), api('/api/settings'),
    api(`/api/work/${id}/targets`).catch(() => ({ options: [], recommended: null, ambiguous: true, reason: '' })),
  ]);
  const own = (await api(`/api/applications/${id}/questions`).catch(() => ({ questions: [] }))).questions;
  const ownWaiting = own.filter(question => waitsOnYou(question.entry));
  // A pay amount asked of you: pre-filled with an estimate, shown with where it came from.
  const isAmount = question => MONEY.test(question.question) && !question.options.length;
  const estimate = ownWaiting.some(isAmount) ? await api(`/api/applications/${id}/salary-estimate`).catch(() => null) : null;
  // Which kind of résumé to build: the recommendation is preselected, the choice is yours.
  const targetSelect = h('select', {}, advice.options.map(option => h('option', { value: option.target, selected: option.target === advice.recommended || undefined },
    `${option.target}${option.target === advice.recommended ? ' (recommended)' : ''} — ${option.matching}/${option.eligible} bullets match`)));
  const attempt = pkg.attempt;
  const open = !item.closed;
  const captured = (record.snapshots ?? []).some(snapshot => snapshot.completeness === 'complete');

  // Review policies for this application: inherit the default, or set it here.
  const policySelect = kind => h('select', { onchange: e => void act('Review setting saved', () => api(`/api/work/${id}/policy`, { [kind]: e.target.value === 'default' ? null : e.target.value })) },
    h('option', { value: 'default', selected: item.policies.overrides[kind] === undefined || undefined }, `default (${item.policies.global[kind]})`),
    ['required', 'auto'].map(value => h('option', { value, selected: item.policies.overrides[kind] === value || undefined }, value)));

  const history = historyView(item.history);

  const agent = item.agent;
  const resumes = record.resumes.slice().reverse().map(resume => h('details', { class: 'card', open: resume.id === item.selectedResumeId || undefined },
    h('summary', {}, `${resume.phase === 'edit' ? 'Edited' : resume.phase === 'build' ? 'Assembled' : 'Rendered'} résumé · ${when(resume.created_at)} `,
      resume.id === item.selectedResumeId ? pill('selected', 'good') : null),
    h('div', { class: 'row' },
      resume.id === item.selectedResumeId || !open ? null : h('button', { onclick: () => void act('Résumé selected', () => api(`/api/applications/${id}/resume`, { resumeVersionId: resume.id })) }, 'Use this résumé'),
      resume.stage_run_id ? h('a', { href: `#/stage/${resume.stage_run_id}` }, 'Stage') : null,
      h('a', { href: `/api/resumes/${resume.id}/pdf`, target: '_blank', rel: 'noopener' }, 'View PDF'),
      h('button', { onclick: () => void download(resume.text_hash, `resume-${short(resume.id)}.txt`, 'resume') }, 'Download text')),
    // With résumé review on auto, an edit stage's rewrites are set aside: say so where it shows.
    resume.phase === 'build' && resume.id === item.selectedResumeId && record.resumes.some(other => other.phase === 'edit' && other.parent_resume_id === resume.id)
      ? h('p', { class: 'muted' }, 'Selected because résumé review is on auto: the agent\'s rewrites (the edited résumé) are set aside and your original wording is used. Open the edited one and choose "Use this résumé" to send its rewrites instead.') : null,
    h('pre', {}, resume.text)));

  const answers = h('textarea', { rows: 6, spellcheck: false }, JSON.stringify(attempt?.manifest?.answers ?? {}, null, 2));
  const adapter = h('select', {}, adapters.adapters.map(a => h('option', { value: a.id, selected: a.id === attempt?.adapter_id || undefined }, a.id)));
  const formUrl = h('input', { type: 'url', size: 60, value: attempt?.manifest?.formUrl ?? item.url ?? '' });
  const snapshot = record.snapshots?.at(-1);

  return [
    h('p', {}, item.state === 'submitted' ? h('a', { href: '#/submitted' }, '← Submitted') : item.state === 'held' ? h('a', { href: '#/held' }, '← Held')
      : item.closed || item.state === 'board_off' ? h('a', { href: '#/history' }, '← History') : h('a', { href: '#/' }, '← Applications')),
    h('h1', {}, `${item.company} — ${item.title}`),
    h('div', { class: 'row' }, pill(stageName(item.stage?.stage), item.needsYou ? 'warn' : ''), pill(item.state, item.state === 'error' ? 'bad' : ''),
      item.url ? h('a', { href: item.url, target: '_blank', rel: 'noopener noreferrer' }, 'Posting') : null,
      item.sending ? h('span', {}, pill('sending', 'good'), ' Sending to the employer…') : item.blockReason ? h('span', { class: 'muted' }, item.blockReason) : null,
      caseIds(item)),
    (item.closed || item.state === 'board_off') && item.stateReason ? h('div', { class: 'row' }, pill(ENDED_AS[endedKey(item)] ?? item.state, item.stateCode === 'posting_closed' ? 'bad' : ''), h('span', { class: 'muted' }, item.stateReason)) : null,
    item.adapterTodo ? h('div', { class: 'row' }, pill('adapter todo', item.adapterTodo.unique ? 'warn' : ''), item.adapterTodo.note) : null,
    h('div', { class: 'row' },
      h('label', { class: 'inline' }, 'Résumé review ', policySelect('resume')),
      h('label', { class: 'inline' }, 'Application review ', policySelect('application')),
      // Before the posting is captured the kinds cannot be compared: Start captures it and picks the recommended kind.
      open && !agent && captured && advice.options.length ? h('label', { class: 'inline', title: advice.reason }, 'Résumé kind ', targetSelect) : null,
      open && !agent && !captured && STARTABLE.includes(item.state) ? h('button', { class: 'primary', title: 'Capture the posting, then tailor a résumé of the recommended kind (a close call waits for you to choose)',
        onclick: () => void act(null, async () => { toast('Capturing the posting…'); const result = await api(`/api/work/${id}/start`, {}); toast(result.state === 'tailoring' ? `Started: tailoring a ${result.target} résumé` : result.detail, result.state !== 'tailoring'); return result; }) }, 'Start') : null,
      open && !agent && captured ? h('button', { class: item.selectedResumeId ? '' : 'primary', disabled: !advice.options.length || undefined, title: advice.options.length ? advice.reason : 'Import a career library with targeted templates first',
        onclick: () => void act(null, async () => {
          const result = item.selectedResumeId ? await api(`/api/work/${id}/tailor`, { target: targetSelect.value }) : await api(`/api/work/${id}/start`, { target: targetSelect.value });
          toast(result.cancelled || result.state === 'cancelled' ? result.detail : result.state === 'needs_kind' ? result.detail : 'Tailoring started', Boolean(result.cancelled || result.state === 'cancelled'));
          return result;
        }) },
        item.selectedResumeId ? 'Tailor again' : 'Start') : null,
      open && !SENT.includes(item.state) && item.attempt?.state !== 'unknown' ? h('button', { title: 'Don\'t apply: stops any work, cancels an unsent filled form and moves it to History with your reason (Add to queue undoes it)',
        onclick: () => { const reason = askCancelReason(); if (reason !== null) void act('Cancelled', () => cancelItem(item, reason)); } }, 'Cancel') : null,
      (item.closed && item.state !== 'submitted') || ['held', 'board_off'].includes(item.state) ? addToQueueButton(item) : null),

    item.waiting.length ? h('div', { class: 'card attention' }, h('h3', {}, 'Waiting on you'),
      item.waiting.map(entry => h('div', { class: 'row' }, pill(entry.kind.replace('-', ' '), 'warn'), entry.detail,
        entry.kind === 'questions' && ownWaiting.length ? h('div', { class: 'card' },
          h('p', {}, 'For this application (it carries on by itself once they are in):'),
          ownWaiting.map(question => {
            // The estimate is a base salary: a bonus or equity-only question gets the estimate to look at, not a pre-filled amount.
            const base = !/\bbonus|\bequity\b/i.test(question.question) || /\b(base|total|salary)\b/i.test(question.question);
            const amount = isAmount(question) && base && estimate?.suggestion ? estimate.suggestion : null;
            const filled = amount === null ? null : /\bcurrenc/i.test(question.question) && question.answerType !== 'number' ? `${amount} USD` : String(amount);
            const editor = answerEditor({ ...question, id: `own-${question.id}`, answer: filled });
            const kind = question.options.length ? `${question.answerType} · choose from ${question.options.length} (${question.options.slice(0, 3).join(', ')}${question.options.length > 3 ? ', …' : ''})` : question.answerType;
            return h('div', { class: 'scoped unanswered' }, h('div', {}, h('strong', {}, question.question), ' ', h('span', { class: 'muted' }, `· ${kind}`)),
              h('div', { class: 'muted' }, `Agent: ${question.entry.declined}`),
              isAmount(question) && estimate ? salaryEstimate(estimate) : null, editor.el,
              h('button', { class: 'primary', onclick: () => void act('Answer saved', () => api(`/api/questions/${question.id}/answer`, { answer: editor.read(), scopeKey: id }, 'PUT')) }, 'Save'));
          })) : null,
        entry.kind === 'questions' ? h('a', { href: '#/answers' }, ownWaiting.length ? 'Any others (for every application or this company) are on the Answers page' : 'Answer them (it carries on by itself once they are in)') : null,
        entry.kind === 'questions' && entry.found ? h('div', { class: 'card' },
          h('p', {}, pill('new question found', 'warn'), ` While filling the form (${when(entry.found.at)}), an answer revealed: `, h('strong', {}, entry.found.questions.join('; ')),
            '. Once it is answered the form is filled again, with new screenshots.'),
          entry.found.formScreenshots.length ? h('details', {}, h('summary', {}, `What the page showed when it stopped (${entry.found.formScreenshots.length} screenshot(s))`),
            entry.found.formScreenshots.map((hash, index) => formImage(hash, `Part ${index + 1} of ${entry.found.formScreenshots.length}`))) : null) : null,
        entry.kind === 'possible-duplicate' ? [
          h('a', { href: `#/app/${entry.otherApplicationId}` }, 'Open the other'),
          h('button', { onclick: () => { if (confirm('Same job: skip this application in favour of the other one?')) void act('Skipped as the same job', () => api(`/api/work/${id}/duplicates/${entry.matchId}`, { same: true })); } }, 'Same job'),
          h('button', { onclick: () => void act('Kept as a different job', () => api(`/api/work/${id}/duplicates/${entry.matchId}`, { same: false })) }, 'Different jobs'),
        ] : entry.reviewId ? [
          (() => {
            // Lazy pass takes the rewrites (flagged or not) unless you chose to keep a bullet's original wording.
            const keep = new Set();
            const lazy = h('button', { class: 'lazy', title: 'Approve without a close read, with the rewrites; recorded as a lazy pass',
              onclick: () => void act('Approved (lazy pass)', () => approveResume(entry, keep, LAZY_REASON, settings.revision)) }, 'Lazy pass');
            return [
              entry.resume ? resumeReviewDetail(entry.resume, keep, () => {}) : null,
              h('button', { class: 'primary', title: 'Use this résumé, with the choices above', onclick: () => void act('Approved', () => approveResume(entry, keep, 'Approved individually', settings.revision)) }, 'Approve'),
              lazy,
              h('button', { title: 'Turn this résumé down. Nothing else happens: use "Tailor again" for a new one', onclick: () => void act('Denied', () => api(`/api/reviews/${entry.reviewId}/decision`, { expectedVersion: entry.version, expectedSettingsRevision: settings.revision, decision: 'deny', reason: prompt('Why?') || 'Denied' })) }, 'Deny'),
            ];
          })(),
        ] : entry.kind === 'application-approval' ? [
          // The decision first; what was filled in (salary warning at its top) right below it.
          h('div', { class: 'row' },
            h('button', { class: 'primary', onclick: () => void act('Approved', () => api(`/api/attempts/${entry.attemptId}/approve`, { expectedManifestHash: entry.manifestHash, reason: 'Approved individually' })) }, 'Approve'),
            h('button', { class: 'lazy', onclick: () => void act('Approved (lazy pass)', () => api(`/api/attempts/${entry.attemptId}/approve`, { expectedManifestHash: entry.manifestHash, reason: LAZY_REASON })) }, 'Lazy pass'),
            attempt?.id === entry.attemptId && attempt.manifest && moneyFilled(attempt.manifest).length
              ? h('span', { class: 'money-hint' }, `⚠ ${moneyFilled(attempt.manifest).length} salary / pay answer(s) filled in for you: check them below first`) : null),
          attempt?.id === entry.attemptId && attempt.manifest ? filledApplication(attempt.manifest, attempt.resume_id ?? attempt.manifest.resumeVersionId) : null,
          pkg.changesSinceReview ? h('details', {}, h('summary', {}, 'Changes since the last approval'), json(pkg.changesSinceReview)) : null,
        ] : entry.kind === 'apply-yourself' ? h('span', { class: 'muted' }, 'Apply on the site yourself, then "I applied by hand" under Application below')
        : entry.kind === 'handoff' ? h('span', { class: 'muted' }, 'Do it, then "Mark resolved and continue" under Application below')
        : entry.kind === 'confirm-outcome' ? (item.attempt?.state === 'unknown' ? reconcileControls(item.attempt.id) : null)
        : entry.kind === 'error' ? [
          item.attempt?.state === 'unknown' ? reconcileControls(item.attempt.id)
            : h('button', { class: 'primary', title: 'Fill the form again with the selected résumé, for you to approve and send', onclick: () => void act('Filling the form again', () => api(`/api/work/${id}/retry`, {})) }, 'Fill and send again'),
        ] : entry.kind === 'send' ? h('button', { class: 'primary', onclick: () => {
          // A refused send (draft mode, site policy…) comes back as a result, not an error: say why, never "Sent".
          if (confirm('Send this application to the employer now?')) void act(null, async () => {
            const result = await api(`/api/attempts/${entry.attemptId}/submit`, {});
            if (result.cancelled) { toast(`Not sent: ${result.cancelled}. The case was cancelled.`); return result; }
            if (result.requeued) { toast(`Not sent. ${result.why}, for you to approve.`); return result; }
            if (result.blocked) throw new Error(`Not sent: ${result.blocked.detail}`);
            // "Sent" only when it was recorded as sent: a send the site took after its attempt was closed is not.
            if (result.outcome === 'submitted' && result.state !== 'submitted') toast(`Not recorded: ${sentButNotRecorded(result)}.`, true);
            else toast(result.state === 'submitted' ? 'Sent' : `Send finished: ${result.outcome ?? result.state}`, result.state !== 'submitted');
            return result;
          });
        } }, 'Send application') : entry.stageRunId ? h('a', { href: `#/stage/${entry.stageRunId}` }, 'Open stage') : null))) : null,

    item.state === 'submitted' ? confirmationCard(record) : null,
    item.state === 'submitted' ? interviewsCard(item) : null,

    agent ? h('div', { class: 'card' }, h('h3', {}, `Agent: ${agent.label}`),
      h('p', {}, pill(agent.state, agent.idle ? 'bad' : 'warn'), ` session ${agent.sessions || '—'} · ${agent.toolCalls} tool calls · last activity ${when(agent.lastActivityAt)}`,
        agent.nextAttemptAt && agent.dispatchFailures ? ` · next try ${when(agent.nextAttemptAt)}` : ''),
      agent.lastError ? h('p', { class: 'muted' }, agent.lastError) : null,
      agent.notStarted ? h('p', { class: 'muted' }, `Not started yet: ${agent.notStarted.reason}. Trying again ${when(agent.notStarted.retryAt)}.`) : null,
      stageControls(agent)) : null,

    h('h2', {}, 'Stage history'), history,

    h('h2', {}, 'Résumés'), resumes.length ? resumes : h('p', { class: 'empty' }, 'No résumé yet.'),

    h('h2', {}, 'Application'),
    kindDecisions(record),
    formFills(record, attempt, reconcileControls),
    pkg.handoff ? h('div', { class: 'card' }, h('h3', {}, 'Needs your input'), json(pkg.handoff),
      h('button', { onclick: () => void act('Resolved', () => api(`/api/applications/${id}/resolve`, { note: prompt('What did you do?') || 'Resolved', answers: parseAnswers(answers.value) })) }, 'Mark resolved and continue')) : null,
    item.selectedResumeId && open ? h('details', { class: 'card', open: item.stage?.stage === 'ready_to_prepare' || undefined },
      h('summary', {}, attempt ? 'Prepare again' : 'Prepare application'),
      h('p', { class: 'muted' }, 'Fills the employer form with the selected résumé and these answers, then stops. Nothing is sent.'),
      h('label', {}, 'Form adapter ', adapter), h('label', {}, 'Application form URL ', formUrl),
      h('label', {}, 'Answers for this application only (JSON: field name → value). Everything else comes from the Answers page.', answers),
      h('button', { class: 'primary', onclick: () => void act(null, async () => {
        const result = await api(`/api/applications/${id}/prepare`, { adapterId: adapter.value, ...(formUrl.value ? { formUrl: formUrl.value } : {}), answers: parseAnswers(answers.value) });
        // A stale capture is taken again first; a posting that is gone cancels the case.
        toast(result.state === 'cancelled' ? `Cancelled: ${result.detail}` : 'Prepared');
        return result;
      }) }, 'Prepare')) : null,
    open ? h('details', {}, h('summary', {}, 'I applied by hand'), manualCompletion(id)) : null,

    h('h2', {}, 'Posting'),
    snapshot ? h('details', {}, h('summary', {}, `Captured ${when(snapshot.captured_at)} (${snapshot.completeness})`),
      snapshot.screenshot_hash ? screenshotView(snapshot.screenshot_hash, 'posting.webp') : null,
      h('pre', {}, snapshot.description_text)) : h('p', { class: 'empty' }, 'Not captured.'),

    h('h2', {}, 'Agent stages'),
    table(['Stage', 'State', 'Sessions', 'Tool calls', 'Started', 'Finished'], item.stageRuns.map(run => h('tr', {},
      h('td', {}, h('a', { href: `#/stage/${run.id}` }, run.label)), h('td', {}, pill(run.state, run.state === 'done' ? 'good' : ['failed', 'cancelled'].includes(run.state) ? 'bad' : 'warn')),
      h('td', {}, run.sessions), h('td', {}, run.toolCalls), h('td', { class: 'muted' }, when(run.createdAt)), h('td', { class: 'muted' }, when(run.finishedAt))))),
    h('h2', {}, 'Decisions'),
    table(['When', 'On', 'Decision', 'By', 'Reason'], item.decisions.map(d => h('tr', {},
      h('td', { class: 'muted' }, when(d.created_at)), h('td', {}, decisionSubject(d.subject_type)), h('td', {}, pill(d.decision, d.decision === 'approve' ? 'good' : 'bad')),
      h('td', {}, d.by === 'lazy' ? pill('lazy pass', 'lazy') : d.by), h('td', {}, d.reason)))),
    h('details', {}, h('summary', {}, `Event log (${item.events.length})`),
      table(['When', 'Event', 'Detail'], item.events.map(e => h('tr', {}, h('td', { class: 'muted' }, when(e.at)), h('td', {}, e.kind), h('td', {}, h('details', {}, h('summary', {}, 'show'), json(e.payload))))))),
    // The case as JSON, to hand to an LLM for a second look: the summary is what a review needs, the full record is everything.
    jsonSection('Summary record for review (JSON)', reviewSummary(record, item), `${`${item.company}-${item.title}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'case'}-${short(id)}-summary.json`),
    jsonSection('Full record (JSON)', record, `${`${item.company}-${item.title}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) || 'case'}-${short(id)}.json`),
  ];
}
/** What the site showed when the application was sent: its screenshot and the receipt text. */
function confirmationCard(record) {
  const sent = (record.attempts ?? []).filter(a => a.state === 'submitted').at(-1);
  if (!sent || (!sent.receipt_screenshot_hash && !sent.receiptText)) return null;
  return h('details', { class: 'card' }, h('summary', {}, `Confirmation from the site (sent ${when(sent.finished_at)})`),
    sent.receipt_screenshot_hash ? screenshotView(sent.receipt_screenshot_hash, `confirmation-${short(sent.id)}.webp`, 'Confirmation page') : null,
    sent.receiptText ? h('pre', {}, sent.receiptText) : null);
}
/**
 * Screenshots are shown through blob URLs; each page's are released when the next page replaces
 * it, so a long session does not keep every screenshot it ever drew.
 */
const shownBlobs = new Map();
let boardFinderPoll = 0;
/** A blob URL shown in holder; released once holder is no longer on the page. */
const pageBlob = (blob, holder) => { const url = URL.createObjectURL(blob); shownBlobs.set(url, holder); return url; };
/** Releases the blob URLs of pictures no longer on the page: run after every redraw, however it ends. */
function releaseBlobs() {
  for (const [url, holder] of shownBlobs) if (!holder.isConnected) { URL.revokeObjectURL(url); shownBlobs.delete(url); }
}
/** Shows a stored screenshot, with a download button. */
function screenshotView(hash, name, alt = 'Captured posting') {
  const holder = h('div', { class: 'screenshot' });
  void (async () => {
    const response = await fetch(`/api/screenshots/${hash}`);
    if (!response.ok) { holder.textContent = 'Screenshot unavailable.'; return; }
    holder.replaceChildren(h('img', { src: pageBlob(await response.blob(), holder), alt }));
  })();
  return [h('button', { onclick: () => void download(hash, name, 'screenshot') }, 'Download screenshot'), holder];
}
/** A stored screenshot shown full width (the filled form), loaded through a blob URL. */
function formImage(hash, label) {
  const holder = h('div', { class: 'form-shot' }, h('span', { class: 'muted' }, `Loading ${label}…`));
  void (async () => {
    const response = await fetch(`/api/screenshots/${hash}`);
    if (!response.ok) { holder.textContent = `${label} unavailable.`; return; }
    const src = pageBlob(await response.blob(), holder);
    holder.replaceChildren(h('a', { href: src, target: '_blank', rel: 'noopener', title: 'Open full size' }, h('img', { src, alt: label })));
  })();
  return holder;
}

/** Who gave an answer, in words. */
function answerSource(source) {
  if (!source) return '';
  if (source.kind === 'given') return 'given for this application';
  const scope = { everywhere: 'answer bank', company: 'answer bank, this company', application: 'answer bank, this application' }[source.scope] ?? 'answer bank';
  return source.answeredBy && source.answeredBy !== 'you' && source.scope !== 'everywhere' ? `${scope} (by ${source.answeredBy})` : scope;
}

/** Anything about money expected or offered: salary, pay, rate, compensation, however the form words it. */
const MONEY = /salar|compensat|remunerat|\bwages?\b|\bpay\b|\bpaid\b|pay ?rate|(hourly|daily|day|bill|billing|desired|expected|target) rate|\bOTE\b|on.target earn|earnings?|\bincome\b|\bstipend|\bbonus|\bequity\b|\$|\busd\b|per (hour|year|annum)|\bannual (base|pay|amount)|expectations? .*(money|financial)/i;
/** An answer you gave yourself (in the answer bank); anything else was filled in for you. */
const yours = source => source?.kind === 'bank' && (source.scope === 'everywhere' || source.answeredBy === 'you');

/** Money answers you did not give yourself. */
function moneyFilled(manifest) {
  const values = new Map((manifest.filled ?? []).map(entry => [entry.field, entry.value]));
  return (manifest.fields ?? []).filter(field => field.type !== 'file' && MONEY.test(`${field.label ?? ''} ${field.name}`)
    && (values.get(field.name) ?? '') !== '' && !yours(manifest.answerSources?.[field.name]));
}

/**
 * The filled application as you approve it: the page as the browser left it (top to bottom),
 * every question with the answer put in and where it came from, and the file uploaded.
 */
function filledApplication(manifest, resumeId) {
  const values = new Map((manifest.filled ?? []).map(entry => [entry.field, entry.value]));
  const uploads = manifest.uploads ?? [];
  // Money answers you did not give yourself: called out in red above everything else.
  const money = moneyFilled(manifest);
  const rows = (manifest.fields ?? []).map(field => {
    // A file field shows only what was uploaded to it.
    const value = field.type === 'file' ? (uploads.find(upload => upload.field === field.name)?.filename ?? '') : (values.get(field.name) ?? '');
    const empty = value === '';
    const flagged = money.includes(field);
    return h('tr', { class: flagged ? 'money-flag' : empty && field.required ? 'needs-you' : '' },
      h('td', {}, field.label || field.name, field.required ? h('span', { class: 'required', title: 'Required' }, ' *') : null),
      h('td', {}, empty ? h('span', { class: 'muted' }, field.required ? 'not filled' : '—') : value,
        field.type === 'file' && resumeId && !empty ? [' ', h('a', { href: `/api/resumes/${resumeId}/pdf`, target: '_blank', rel: 'noopener' }, 'View PDF')] : null),
      h('td', { class: 'muted' }, field.type === 'file' ? (empty ? '' : 'your selected résumé') : answerSource(manifest.answerSources?.[field.name])));
  });
  const shots = manifest.formScreenshots ?? [];
  return h('div', { class: 'card' },
    money.length ? h('div', { class: 'money-warning' }, h('strong', {}, `⚠ Salary / pay filled in automatically (${money.length}) — check before approving`),
      h('ul', {}, money.map(field => h('li', {}, h('strong', {}, field.label || field.name), ': ', values.get(field.name),
        h('span', {}, ` (${answerSource(manifest.answerSources?.[field.name]) || 'no source recorded'})`))))) : null,
    h('p', {}, h('a', { href: manifest.finalUrl || manifest.formUrl, target: '_blank', rel: 'noopener noreferrer' }, 'The form'), h('span', { class: 'muted' }, ` · filled ${when(manifest.preparedAt)} · ${rows.length} question(s)`)),
    // One full-page screenshot; forms filled before 2026-12-20 kept it in slices.
    shots.length ? h('details', { open: true }, h('summary', {}, shots.length === 1 ? 'The filled page' : `The filled page (${shots.length} slices, top to bottom)`),
      shots.map((hash, index) => formImage(hash, shots.length === 1 ? 'The filled page' : `Part ${index + 1} of ${shots.length}`)))
      : h('p', { class: 'muted' }, 'No screenshot: this form was filled before screenshots were kept. Prepare again to get them.'),
    table(['Question', 'Answer', 'From'], rows),
    h('details', {}, h('summary', {}, 'Raw record'), json(manifest)));
}

function parseAnswers(text) {
  try { const value = JSON.parse(text || '{}'); if (value && typeof value === 'object' && !Array.isArray(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, String(v)])); }
  catch { /* fall through */ }
  throw new Error('Answers must be a JSON object of field name → value');
}
/** The case's own id and the job board's posting id, at the top right, each with a copy button. */
function caseIds(item) {
  const id = (label, value, title) => h('span', { class: 'case-id', title }, h('span', { class: 'muted' }, `${label} `), h('code', {}, value), copyIcon(value));
  return h('span', { class: 'case-ids' }, id('Case', item.id, 'This application\'s id'),
    (item.postingIds ?? []).map(value => id('Posting', value, 'The job board\'s id for the posting')));
}
/** A collapsible JSON block with copy and download icons on its heading line. */
function jsonSection(title, data, filename) {
  const text = () => JSON.stringify(data, null, 2);
  const icon = (svg, label, action) => {
    // A click on an icon does its job without opening or closing the section.
    const button = h('button', { class: 'icon', title: label, 'aria-label': label, onclick: event => { event.preventDefault(); event.stopPropagation(); action(); } });
    button.innerHTML = svg;
    return button;
  };
  return h('details', { class: 'json-section' }, h('summary', {}, title,
    h('span', { class: 'summary-actions' },
      icon(COPY_ICON, 'Copy to clipboard', () => void copyText(text())),
      icon(DOWNLOAD_ICON, 'Download', () => {
        const url = URL.createObjectURL(new Blob([text()], { type: 'application/json' }));
        h('a', { href: url, download: filename }).click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }))), json(data));
}

/** What a reviewer needs to judge a case: the posting, the résumé sent and how it was tailored, the filled form, and how it got here. No agent logs. */
function reviewSummary(record, item) {
  const parse = value => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return value; } };
  const app = record.application ?? {}, job = record.job ?? {};
  const snapshot = (record.snapshots ?? []).at(-1);
  const resumes = record.resumes ?? [];
  const selected = resumes.find(resume => resume.id === app.selected_resume_id) ?? resumes.at(-1);
  const attempt = (record.attempts ?? []).at(-1);
  const manifest = attempt?.manifest ?? parse(attempt?.manifest_json);
  const values = new Map((manifest?.filled ?? []).map(entry => [entry.field, entry.value]));
  return {
    case: { id: app.id, company: job.company, title: job.title, location: job.location, state: app.state, stage: app.current_stage,
      reason: app.state_reason ?? undefined, postingUrl: job.canonical_url, postingIds: item.postingIds },
    posting: snapshot ? { url: snapshot.final_url ?? snapshot.fetched_url, capturedAt: snapshot.captured_at, completeness: snapshot.completeness, text: snapshot.description_text } : null,
    candidateProfile: parse((record.profileRevisions ?? []).at(-1)?.data_json),
    selectedResume: selected ? { id: selected.id, createdAt: selected.created_at, text: selected.text,
      tailoringEdits: parse(selected.edits_json)?.edits ?? parse(selected.edits_json) ?? [] } : null,
    otherResumes: resumes.filter(resume => resume !== selected).map(resume => ({ id: resume.id, phase: resume.phase, createdAt: resume.created_at })),
    filledApplication: manifest ? { attemptState: attempt.state, formUrl: manifest.finalUrl ?? manifest.formUrl, preparedAt: manifest.preparedAt,
      uploads: (manifest.uploads ?? []).map(upload => ({ field: upload.field, filename: upload.filename })),
      answers: (manifest.fields ?? []).filter(field => field.type !== 'file').map(field => ({ question: field.label || field.name, required: field.required || undefined,
        answer: values.get(field.name) ?? '', from: answerSource(manifest.answerSources?.[field.name]) || undefined })) } : null,
    screening: (record.screening ?? []).map(entry => ({ decision: entry.decision, score: entry.score, by: entry.actor, at: entry.created_at, reasons: parse(entry.reasons_json) })),
    reviewDecisions: (record.decisions ?? []).map(entry => ({ on: entry.subject_type, decision: entry.decision, reason: entry.reason, at: entry.created_at })),
    questionsForYou: (record.attention ?? []).map(entry => ({ title: entry.title, detail: entry.detail, state: entry.state, at: entry.created_at })),
    stageHistory: (record.stageHistory ?? []).map(entry => ({ stage: entry.stage, at: entry.entered_at, by: entry.entered_by, detail: entry.detail ?? undefined, outcome: entry.outcome ?? undefined })),
  };
}

function copyIcon(value) {
  const button = h('button', { class: 'icon', title: 'Copy', onclick: () => void copyText(value) });
  button.innerHTML = COPY_ICON;
  return button;
}

const INTERVIEW_TYPES = ['HR Screening', 'Hiring Manager Interview', 'Technical Interview', 'Team Interview'];
/** Interview rounds on a submitted case: a time and a type each, notes if you like. Saved one row at a time. */
function interviewsCard(item) {
  const body = h('tbody', {});
  const toLocal = value => { const date = new Date(value); return Number.isNaN(date.getTime()) ? '' : new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
  const addRow = (round = null) => {
    let saved = round;
    const at = h('input', { type: 'datetime-local', value: round ? toLocal(round.scheduledAt) : '' });
    const type = h('select', {}, h('option', { value: '' }, 'Choose…'), INTERVIEW_TYPES.map(name => h('option', { value: name, selected: round?.type === name || undefined }, name)));
    const notes = h('textarea', { rows: 2 }, round?.notes ?? '');
    const problem = h('div', { class: 'error-text' });
    const tr = h('tr', {}, h('td', {}, at), h('td', {}, type), h('td', { class: 'notes' }, notes), h('td', {},
      h('button', { class: 'primary', onclick: async () => {
        const missing = [!at.value && 'the date and time', !type.value && 'the interview type'].filter(Boolean);
        problem.textContent = missing.length ? `Fill in ${missing.join(' and ')} (notes are optional).` : '';
        if (missing.length) return;
        const payload = { scheduledAt: new Date(at.value).toISOString(), type: type.value, notes: notes.value };
        try {
          if (saved) await api(`/api/interviews/${saved.id}`, payload, 'PUT');
          else saved = { id: (await api(`/api/work/${item.id}/interviews`, payload)).id };
          toast('Interview saved.');
        } catch (error) { problem.textContent = error.message; }
      } }, 'Save'),
      h('button', { onclick: async () => {
        if (saved && !confirm('Delete this interview round?')) return;
        try { if (saved) await api(`/api/interviews/${saved.id}`, undefined, 'DELETE'); tr.remove(); } catch (error) { toast(error.message, true); }
      } }, 'Delete'), problem));
    body.append(tr);
  };
  for (const round of item.interviews ?? []) addRow(round);
  return h('div', { class: 'card' }, h('h3', {}, 'Interviews'),
    h('table', { class: 'interviews' }, h('thead', {}, h('tr', {}, h('th', {}, 'Scheduled'), h('th', {}, 'Type'), h('th', {}, 'Notes'), h('th', {}))), body),
    h('button', { onclick: () => addRow() }, 'Add a round'));
}

function reconcileControls(attemptId) {
  const detail = h('input', { size: 40, placeholder: 'What you found (e.g. confirmation email)' });
  const go = outcome => void act('Recorded', () => api(`/api/attempts/${attemptId}/reconcile`, { outcome, detail: detail.value || outcome }));
  return [h('span', {}, 'The send outcome is unknown. '), detail, h('button', { onclick: () => go('submitted') }, 'It was submitted'), h('button', { title: 'It never reached the employer: the form is filled again for another send', onclick: () => go('rejected') }, 'It was not sent (fill it again)')];
}
function manualCompletion(id) {
  const detail = h('input', { size: 50, placeholder: 'Where and how you applied' });
  const receipt = h('textarea', { rows: 3, placeholder: 'Confirmation text (optional)' });
  return h('div', {}, detail, receipt, h('button', { onclick: () => void act('Recorded', () => api(`/api/applications/${id}/manual-completion`, { detail: detail.value || 'Applied manually', ...(receipt.value ? { receiptText: receipt.value } : {}) })) }, 'Record manual application'));
}

// ---------- one agent stage ----------

/** Controls for a stage that is still to be done: start a new session, hand it off, retry, cancel. */
function stageControls(stage) {
  if (!['pending', 'dispatched'].includes(stage.state)) return null;
  const handoff = h('div', {});
  return [h('div', { class: 'row' },
    h('button', { onclick: () => void act('New session started', () => api(`/api/stages/${stage.id}/resume`, {})) }, stage.sessions ? 'Resume in a new session' : 'Start now'),
    h('button', { onclick: async () => {
      try {
        const data = await api(`/api/stages/${stage.id}/handoff`, {});
        const config = JSON.stringify({ mcpServers: { [data.mcp.name]: { type: 'http', url: data.mcp.url, headers: data.mcp.headers } } }, null, 2);
        handoff.replaceChildren(h('div', { class: 'card' },
          h('p', { class: 'muted' }, 'Paste into any agent with MCP support. This replaces any running session; the stage finishes when the agent submits. The token is shown only now.'),
          h('div', { class: 'row' }, 'Prompt', copyButton(data.prompt)), h('pre', {}, data.prompt),
          h('div', { class: 'row' }, 'Claude Code setup', copyButton(data.setup.claudeCode)), h('pre', {}, data.setup.claudeCode),
          h('div', { class: 'row' }, 'MCP config', copyButton(config))));
      } catch (error) { toast(error.message, true); }
    } }, 'Hand off (paste into an agent)'),
    stage.state === 'pending' && stage.dispatchFailures ? h('button', { onclick: () => void act('Queued', () => api(`/api/stages/${stage.id}/retry`, {})) }, 'Retry now') : null,
    h('button', { onclick: () => { if (confirm('Cancel this stage?')) void act('Cancelled', () => api(`/api/stages/${stage.id}/cancel`, {})); } }, 'Cancel')), handoff];
}

async function stagePage(id) {
  const data = await api(`/api/stages/${id}`);
  const stage = data.stage;
  const application = await api(`/api/work/${data.applicationId}`).catch(() => null);
  return [
    h('h1', {}, `${stage.label} stage ${short(id)}`),
    application ? h('p', {}, h('a', { href: `#/app/${application.id}` }, `← ${application.company} — ${application.title}`)) : null,
    h('div', { class: 'row' }, pill(stage.state, stage.state === 'done' ? 'good' : ['failed', 'cancelled'].includes(stage.state) ? 'bad' : 'warn'),
      `prompt ${data.prompt.id} · ${data.prompt.harness} · ${data.prompt.model}`, h('span', { class: 'muted' }, `created ${when(stage.createdAt)}, last activity ${when(stage.lastActivityAt)}`)),
    stageControls(stage),
    h('h2', {}, `Sessions (${data.sessions.length})`),
    table(['#', 'State', 'Why', 'Via', 'External id', 'Started', 'Closed', 'Error'], data.sessions.map(s => h('tr', {},
      h('td', {}, s.sequence), h('td', {}, pill(s.state, s.state === 'closed' ? 'good' : ['failed'].includes(s.state) ? 'bad' : '')), h('td', {}, s.reason),
      h('td', {}, s.provider), h('td', {}, s.external_id ?? '—'), h('td', { class: 'muted' }, when(s.created_at)), h('td', { class: 'muted' }, when(s.closed_at)), h('td', {}, s.error ?? '')))),
    h('h2', {}, `Tool calls (${data.tools.length})`),
    table(['#', 'Tool', 'State', 'Request', 'Result', 'When'], data.tools.map(t => h('tr', {},
      h('td', {}, t.sequence), h('td', {}, t.tool_id), h('td', {}, pill(t.state, t.state === 'succeeded' ? 'good' : 'bad')),
      h('td', {}, h('details', {}, h('summary', {}, 'show'), h('pre', {}, t.request_json))),
      h('td', {}, h('details', {}, h('summary', {}, 'show'), h('pre', {}, t.result_json))), h('td', { class: 'muted' }, when(t.occurred_at))))),
    h('h2', {}, `Spawner requests (${data.exchanges.length})`), exchangesTable(data.exchanges),
    h('details', {}, h('summary', {}, 'Instructions sent'), h('pre', {}, data.instructions)),
    data.result ? h('details', {}, h('summary', {}, 'Submitted result'), json(data.result)) : null,
  ];
}
function exchangesTable(rows) {
  return table(['When', 'Request', 'Status', 'Body sent', 'Response'], rows.map(x => h('tr', {},
    h('td', { class: 'muted' }, when(x.started_at)), h('td', {}, `${x.method} ${x.url}`),
    h('td', {}, x.error ? pill(x.error, 'bad') : x.status === null || x.status === undefined ? '—' : pill(String(x.status), x.status < 400 ? 'good' : 'bad'), ` ${x.duration_ms} ms`),
    h('td', {}, x.request_json ? h('details', {}, h('summary', {}, 'show'), h('pre', {}, x.request_json)) : '—'),
    h('td', {}, x.response_text ? h('details', {}, h('summary', {}, 'show'), h('pre', {}, x.response_text)) : '—'))));
}


// ---------- stats ----------

async function statsPage() {
  const data = await api('/api/stats');
  const first = data.stages[0]?.entered ?? 0;
  return [
    h('h1', {}, 'Stats'),
    h('p', { class: 'muted' }, 'Straight from the stage history: how many applications reached each stage, how many are there now, and how long a stage usually takes.'),
    table(['Stage', 'Entered', 'Of first stage', 'In it now', 'Median time', 'Outcomes'], data.stages.map(row => h('tr', {},
      h('td', {}, stageName(row.stage)), h('td', {}, row.entered), h('td', {}, first ? `${Math.round(100 * row.entered / first)}%` : '—'), h('td', {}, row.current),
      h('td', {}, duration(row.medianMs)), h('td', {}, Object.entries(row.outcomes).map(([outcome, n]) => [pill(`${outcome} ${n}`, outcomeKind(outcome)), ' '])))))
  ];
}

// ---------- sources ----------

/** A source's filters, schedule and limits as JSON; saving can re-screen what it already found. */
function sourceConfigEditor(source) {
  const area = h('textarea', { rows: 14, spellcheck: false }, JSON.stringify(source.config, null, 2));
  const id = encodeURIComponent(source.id);
  const save = () => { let config; try { config = JSON.parse(area.value); } catch { throw new Error('That is not valid JSON'); }
    return api(`/api/sources/${id}`, { adapterId: source.adapterId, sourceKey: source.sourceKey, config }, 'PUT'); };
  return h('details', {}, h('summary', {}, 'Filters and schedule'),
    h('p', { class: 'muted' }, 'titleKeywords: one must be in the title. excludeTitleKeywords: any in the title excludes it. keywords: one must be in the title or description. locations and remote: where.'),
    area,
    h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: () => void act('Saved', save) }, 'Save'),
      h('button', { onclick: () => void act('Saved and re-screened', async () => { await save(); const r = await api(`/api/sources/${id}/rescreen`, {});
        toast(`${r.screened} re-screened: ${r.eligible} eligible, ${r.excluded} excluded, ${r.needsReview} to review`); }) }, 'Save and re-screen')));
}

/**
 * The board finder: company boards linked from HN Who's Hiring or seen by Common Crawl, checked
 * with their own adapter. Adding makes a source (switched on, or off if you ask) with a template source's filters.
 */
function boardFinderSection(finder, sources) {
  const viaName = { hn: "HN Who's Hiring", commoncrawl: 'Common Crawl' };
  const enabledSources = sources.filter(s => s.enabled);
  const template = h('select', {}, h('option', { value: '' }, 'Newest enabled source of the same site'),
    enabledSources.map(s => h('option', { value: s.id }, s.id)));
  const checked = finder.candidates;
  const boxes = new Map(checked.map(c => [c.id, h('input', { type: 'checkbox' })]));
  const picked = () => [...boxes].filter(([, box]) => box.checked).map(([id]) => id);
  const all = h('input', { type: 'checkbox', onchange: event => { for (const box of boxes.values()) box.checked = event.target.checked; } });
  // A search can take minutes (Common Crawl is slow): its button says so and stays disabled until it ends.
  const running = new Set(finder.running ?? []);
  const status = h('p', { class: 'muted' }, running.size ? `Searching ${[...running].map(v => viaName[v] ?? v).join(' and ')}… this can take a few minutes; the page updates when it is done.` : '');
  const searchButton = (via, label) => h('button', { disabled: running.has(via), onclick: event => {
    const button = event.currentTarget;
    button.disabled = true; button.textContent = 'Searching…';
    status.textContent = `Searching ${viaName[via] ?? via}… this can take a few minutes; the page updates when it is done.`;
    // The search runs on the server; this page checks back and shows the result when it ends.
    void act('', () => api('/api/board-finder/harvest', { via }));
  } }, running.has(via) ? 'Searching…' : label);
  // Opened while a search runs (started before a reload, say): check back until it ends, then redraw once.
  if (running.size) {
    // Only the newest page's check runs: each redraw while a search runs would otherwise add a chain.
    const mine = ++boardFinderPoll;
    const poll = async () => {
      if (location.hash !== '#/sources' || mine !== boardFinderPoll) return;
      const now = await api('/api/board-finder?state=checked&limit=1').catch(() => null);
      if (now && !(now.running ?? []).length) {
        // The result of each search that just ended, from its run.
        for (const via of running) {
          const run = now.runs.find(r => r.via === via);
          if (!run) continue;
          if (run.error) toast(`${viaName[via] ?? via}: ${run.error.message}`, true);
          else if (run.counts) toast(`${viaName[via] ?? via}: ${run.counts.boards} boards in ${run.counts.urls} links, ${run.counts.created} new, ${run.counts.alreadySources} already sources${run.state === 'partial' ? ' (more to read next run)' : ''}`);
        }
        return void render();
      }
      setTimeout(poll, 5000);
    };
    setTimeout(poll, 5000);
  }
  // Added boards are switched on (read every discovery run) unless you pick "Add switched off".
  const addButton = (enabled, label, cls = '') => h('button', { class: cls, onclick: () => { const ids = picked(); if (!ids.length) return toast('Pick some boards first.', true);
    void act('', async () => { const r = await api('/api/board-finder/add', { ids, enabled, ...(template.value ? { templateSourceId: template.value } : {}) });
      toast(`${r.added.length} added as ${enabled ? 'sources, switched on' : 'switched-off sources'}${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}`); }); } }, label);
  const c = finder.counts;
  return [
    h('h2', {}, 'Board finder'),
    h('p', { class: 'muted' }, 'Finds company boards on the sites this app already reads, checks each one with its adapter, and lets you add the ones you want as sources. Added sources are switched on unless you add them switched off; dismissed boards are never proposed again.'),
    h('p', {}, `${c.found} to check, ${c.checked} checked, ${c.invalid} unreadable, ${c.added} added, ${c.dismissed} dismissed.`),
    h('div', { class: 'row' },
      searchButton('hn', "Find in HN Who's Hiring"),
      searchButton('commoncrawl', 'Find in Common Crawl'),
      h('button', { disabled: !c.found, onclick: event => { event.currentTarget.disabled = true; event.currentTarget.textContent = 'Checking…';
        status.textContent = 'Checking boards one at a time… this can take a minute or two.'; void act('', async () => {
        const r = await api('/api/board-finder/check', { limit: 20 });
        toast(`${r.checked} checked, ${r.invalid} unreadable, ${r.failed} to retry`);
      }); } }, `Check ${Math.min(c.found, 20)} boards`)),
    status,
    table(['', 'Board', 'Site', 'Postings', 'Your filters keep', 'Sample titles', 'Found in'], checked.map(cand => h('tr', {},
      h('td', { class: 'check' }, boxes.get(cand.id)),
      h('td', {}, cand.companyName ?? cand.boardId, h('div', { class: 'muted' }, h('a', { href: cand.exampleUrl, target: '_blank', rel: 'noopener noreferrer' }, cand.boardId))),
      h('td', {}, cand.adapterId, cand.formAdapter ? '' : h('div', { class: 'muted' }, 'no form adapter: manual handoff')),
      h('td', {}, cand.check?.postings ?? '—', cand.check && !cand.check.complete ? '+' : ''),
      h('td', {}, cand.check ? pill(String(cand.check.wanted), cand.check.wanted ? 'good' : '') : '—'),
      h('td', { class: 'muted' }, (cand.check?.titles ?? []).join(' · ')),
      h('td', { class: 'muted' }, [...new Set(cand.foundVia.map(f => viaName[f.via] ?? f.via))].join(', '))))),
    checked.length ? h('div', { class: 'row' },
      h('label', { class: 'inline' }, all, 'All'),
      h('label', {}, 'Filters from ', template),
      addButton(true, 'Add as sources', 'primary'), addButton(false, 'Add switched off'),
      h('button', { onclick: () => { const ids = picked(); if (!ids.length) return toast('Pick some boards first.', true);
        void act('Dismissed', () => api('/api/board-finder/dismiss', { ids })); } }, 'Dismiss')) : null,
    finder.runs.length ? h('details', {}, h('summary', {}, 'Recent finder runs'),
      table(['Source', 'State', 'Result', 'Started'], finder.runs.map(r => h('tr', {},
        h('td', {}, viaName[r.via] ?? r.via), h('td', {}, r.error ? pill(r.state, 'bad') : r.state),
        h('td', { class: 'muted' }, r.error ? r.error.message : r.counts ? `${r.counts.boards} boards, ${r.counts.created} new${r.counts.note ? `; ${r.counts.note}` : ''}` : '—'),
        h('td', { class: 'muted' }, when(r.createdAt)))))) : null,
  ];
}

async function sourcesPage() {
  const [sources, dashboard, policies, status, finder] = await Promise.all([api('/api/sources'), api('/api/dashboard'), api('/api/policies'), api('/api/status'), api('/api/board-finder?state=checked')]);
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
    ...(status.adapterTodo ?? []).map(t => h('p', { class: 'muted' }, `${t.site}: the form adapter is todo. ${t.applications} open application${t.applications === 1 ? '' : 's'} there, `
      + `${t.unique} listed nowhere else${t.unique ? ' (cases for building it)' : ''}.`)),
    table(['Source', 'Adapter', 'Enabled', ''], (sources.sources ?? []).map(source => h('tr', {},
      h('td', {}, source.id, h('div', { class: 'muted' }, source.sourceKey)), h('td', {}, source.adapterId),
      h('td', {}, source.enabled ? pill('on', 'good') : pill('off')),
      h('td', {}, h('div', { class: 'row' },
        h('button', { onclick: () => void act(source.enabled ? 'Disabled' : 'Enabled', () => api(`/api/sources/${encodeURIComponent(source.id)}`, { adapterId: source.adapterId, sourceKey: source.sourceKey, config: source.config, enabled: !source.enabled }, 'PUT')) }, source.enabled ? 'Disable' : 'Enable'),
        h('button', { disabled: !source.enabled, onclick: () => void act('Discovery finished', () => api(`/api/sources/${encodeURIComponent(source.id)}/discover`, {})) }, 'Discover now')),
        sourceConfigEditor(source))))),
    h('details', { class: 'card' }, h('summary', {}, 'Add a source'),
      h('form', { onsubmit: event => { event.preventDefault(); void act('Source saved', () => api(`/api/sources/${encodeURIComponent(idInput.value)}`, {
        adapterId: adapter.value, sourceKey: keyInput.value, enabled: enabled.checked,
        config: { sourceKey: keyInput.value, companyName: companyInput.value, boardId: boardInput.value } }, 'PUT')); } },
        idLabel, h('label', {}, 'Adapter ', adapter), keyLabel, companyLabel, boardLabel, h('label', { class: 'inline' }, enabled, 'Enabled'),
        h('div', { class: 'row' }, h('button', { class: 'primary' }, 'Save source')))),
    ...boardFinderSection(finder, sources.sources ?? []),
    h('h2', {}, 'Add a posting by hand'),
    h('div', { class: 'card' }, urlLabel, importCompanyLabel, manualText,
      h('div', { class: 'row' },
        h('button', { disabled: !capture, title: capture ? '' : 'No browser configured', onclick: () => void act('Posting captured', () => api('/api/import/url', { url: urlInput.value, company: importCompany.value })) }, 'Capture page'),
        h('button', { onclick: () => void act('Posting recorded', () => api('/api/import/manual', { url: urlInput.value, company: importCompany.value, descriptionText: manualText.value })) }, 'Save pasted text'))),
    h('h2', {}, 'Recent discovery runs'),
    table(['Source', 'State', 'Started', 'Finished'], dashboard.searchRuns.map(r => h('tr', {},
      h('td', {}, r.source_key), h('td', {}, r.error_json ? pill(r.state, 'bad') : r.state), h('td', { class: 'muted' }, when(r.created_at)), h('td', { class: 'muted' }, when(r.finished_at))))),
    h('h2', {}, 'Site policies'),
    h('p', { class: 'muted' }, 'Whether the app may send applications on a site. A send there is refused, in every mode, until you allow it. Each change is kept as a new revision.'),
    // The latest revision of each site's policy.
    table(['Site', 'Adapter', 'Sending', 'Revision', ''], (policies.policies ?? []).filter((p, index, all) => all.findIndex(other => other.scopeKey === p.scopeKey) === index).map(p => h('tr', {},
      h('td', {}, p.siteUrl), h('td', {}, p.adapterId),
      h('td', {}, p.capabilities.submit ? pill('allowed', 'good') : pill('not allowed')), h('td', {}, p.revision),
      h('td', {}, h('button', { class: p.capabilities.submit ? '' : 'primary', onclick: () => {
        const allow = !p.capabilities.submit;
        if (!confirm(allow ? `Allow sending applications on ${p.siteUrl}? Each send still needs your approval and the Send button.` : `Stop sending applications on ${p.siteUrl}?`)) return;
        const { autoSubmit, maxPerDay, notes } = p.restrictions ?? {};
        void act(allow ? 'Sending allowed' : 'Sending stopped', () => api('/api/policies', { adapterId: p.adapterId, siteUrl: p.siteUrl,
          capabilities: { ...p.capabilities, submit: allow }, restrictions: { ...(allow && autoSubmit !== undefined ? { autoSubmit } : {}), ...(maxPerDay !== undefined ? { maxPerDay } : {}), ...(notes ? { notes } : {}) },
          ...(p.termsUrl ? { termsUrl: p.termsUrl } : {}) }, 'PUT'));
      } }, p.capabilities.submit ? 'Stop sending' : 'Allow sending'))))),
  ];
}

// ---------- library ----------

async function libraryPage() {
  const data = await api('/api/library');
  const profile = data.profiles.at(-1);
  const targets = data.summary.targets.filter(entry => entry.target).map(entry => entry.target);
  const counts = data.summary.eligibility.find(entry => entry.profileId === profile?.profileId)?.byTarget ?? [];
  const editor = (value, rows = 12) => h('textarea', { rows, spellcheck: false }, JSON.stringify(value, null, 2));
  const parse = editorEl => { try { return JSON.parse(editorEl.value); } catch { throw new Error('That is not valid JSON'); } };
  const profileEditor = editor(profile?.data ?? { contact: { name: '', email: '' }, summary: '', facts: [], suggestions: [] });
  // The whole bullet, metadata and evidence included: saving never drops what makes it usable.
  const bulletsEditor = editor(data.bullets.map(b => ({ bulletId: b.bulletId, prose: b.prose, tags: b.tags, filters: b.filters, evidence: b.evidence })), 16);
  let editing = data.templates[0] ?? null;
  const templateEditor = editor(editing?.data ?? { name: 'Base', target: 'software', sections: [] });
  const templatePicker = h('select', { onchange: () => { editing = data.templates.find(t => t.templateId === templatePicker.value); templateEditor.value = JSON.stringify(editing.data, null, 2); } },
    data.templates.map(t => h('option', { value: t.templateId }, `${t.data.name} (${t.templateId})`)));
  const lastImport = JSON.parse(sessionStorage.getItem('jobs.lastImport') ?? 'null');
  const setEligibility = (bullet, change) => act('Eligibility saved as a new revision', () =>
    api('/api/library/bullets/eligibility', { profileRevisionId: profile.id, bulletId: bullet.bulletId, ...change }));

  const bulletRow = bullet => {
    const readiness = h('select', { onchange: () => void setEligibility(bullet, { interviewReadiness: readiness.value }) },
      (bullet.filters.interviewReadiness && !data.readiness.includes(bullet.filters.interviewReadiness) ? [bullet.filters.interviewReadiness] : []).concat(bullet.filters.interviewReadiness ? [] : ['']).concat(data.readiness)
        .map(value => h('option', { value, selected: (bullet.filters.interviewReadiness ?? '') === value }, value || '— not classified —')));
    const chosen = Array.isArray(bullet.filters.targets) ? bullet.filters.targets : [];
    const boxes = targets.map(target => {
      const box = h('input', { type: 'checkbox', checked: chosen.includes(target), onchange: () => {
        const next = targets.filter((t, i) => (t === target ? box.checked : chosen.includes(t)));
        if (!next.length) { box.checked = true; return toast('A bullet needs at least one target; set it to excluded instead', true); }
        void setEligibility(bullet, { targets: next });
      } });
      const reason = bullet.eligibility[target];
      return h('label', { class: 'inline', title: reason ?? 'usable' }, box, target, reason ? '' : ' ✓');
    });
    const evidence = bullet.evidence?.details ? `Evidence: ${bullet.evidence.details}${bullet.evidence.approximateMetrics ? ' (figures approximate)' : ''}` : '';
    return h('tr', {},
      h('td', {}, bullet.bulletId, h('div', { class: 'muted' }, bullet.source ? `${bullet.source.name}${bullet.source.role ? ` — ${bullet.source.role}` : ''}` : 'no source')),
      h('td', { title: evidence }, bullet.prose, evidence ? h('div', { class: 'muted' }, evidence) : null),
      h('td', {}, readiness), h('td', { class: 'nowrap' }, boxes));
  };

  // Skills: like bullets, usable only when approved, ready and ticked for the kind of résumé.
  const reviewSkill = (skill, change, message = 'Skill saved as a new profile revision') => act(message, () =>
    api('/api/library/skills/review', { profileId: profile.profileId, skillId: skill.skillId, ...change }));
  const skillRow = skill => {
    const readiness = h('select', { onchange: () => void reviewSkill(skill, { interviewReadiness: readiness.value }) },
      (skill.interviewReadiness ? [] : ['']).concat(data.readiness).map(value => h('option', { value, selected: (skill.interviewReadiness ?? '') === value }, value || '— not classified —')));
    const boxes = targets.map(target => {
      const box = h('input', { type: 'checkbox', checked: skill.targets.includes(target), onchange: () =>
        void reviewSkill(skill, { targets: targets.filter(t => (t === target ? box.checked : skill.targets.includes(t))) }) });
      const reason = skill.eligibility[target];
      return h('label', { class: 'inline', title: reason ?? 'usable' }, box, target, reason ? '' : ' ✓');
    });
    return h('tr', { class: skill.status === 'suggested' ? 'needs-you' : '' },
      h('td', {}, skill.name, h('div', { class: 'muted' }, skill.skillId), skill.aliases.length ? h('div', { class: 'muted' }, `also: ${skill.aliases.join(', ')}`) : null),
      h('td', {}, skill.category),
      h('td', {}, skill.status === 'suggested' ? [pill('suggestion', 'warn'), ' ', h('button', { onclick: () => void reviewSkill(skill, { status: 'approved' }, 'Skill approved') }, 'Approve')] : pill('approved', 'good'),
        skill.evidence ? h('div', { class: 'muted' }, skill.evidence) : null),
      h('td', {}, readiness), h('td', { class: 'nowrap' }, boxes));
  };
  const suggestSkill = (name, from = '') => {
    const category = prompt(`Category for ${name}? (${data.skillCategories.join(', ')})`, data.skillCategories[0]);
    if (!category) return;
    void act(`${name} added as a suggestion to review`, () => api('/api/library/skills/review', { profileId: profile.profileId, suggest: { name, category, ...(from ? { evidence: from } : {}) } }));
  };

  return [
    h('h1', {}, 'Library'),
    h('p', { class: 'muted' }, `${data.profiles.length} profile(s), ${data.bullets.length} bullet(s), ${data.templates.length} template(s). Every change is a new revision; résumés already made keep the revisions they used.`),
    lastImport ? h('div', { class: 'card' }, h('h3', {}, 'Last import'),
      h('p', {}, `${lastImport.profiles} profile(s), ${lastImport.bullets} bullet(s), ${lastImport.templates} template(s) imported.`),
      lastImport.warnings.length ? h('ul', {}, lastImport.warnings.map(w => h('li', {}, w))) : h('p', { class: 'muted' }, 'No warnings.'),
      h('button', { onclick: () => { sessionStorage.removeItem('jobs.lastImport'); void render(); } }, 'Dismiss')) : null,
    h('h2', {}, 'Résumé kinds'),
    table(['Template', 'Target', 'Usable bullets', 'Held back'], data.summary.targets.map(entry => {
      const count = counts.find(c => c.target === entry.target);
      return h('tr', {}, h('td', {}, entry.name, h('div', { class: 'muted' }, entry.templateId)), h('td', {}, entry.target ?? pill('no target', 'bad')),
        h('td', {}, count ? String(count.eligible) : '—'), h('td', {}, count ? String(count.withheld) : '—'));
    })),
    data.summary.warnings.length ? h('ul', {}, data.summary.warnings.map(w => h('li', { class: 'muted' }, w))) : null,
    data.file ? h('div', {},
      h('p', {}, 'Edit the library in ', h('code', {}, data.file.path), ' ',
        data.file.state === 'error' ? pill('not applied', 'bad') : pill('in sync', 'good'),
        ' — saved changes are picked up within a few seconds, and edits made here are written back to it.'),
      data.file.error ? h('p', { class: 'muted' }, `The file has an error, so the library is unchanged: ${data.file.error}`) : null,
      data.file.lastApplied ? h('p', { class: 'muted' }, `Last change from the file: ${data.file.lastApplied.bullets} bullet(s), ${data.file.lastApplied.profiles} profile revision(s), ${data.file.lastApplied.templates} template(s) · ${when(data.file.lastApplied.at)}`) : null,
      data.file.warnings.length ? h('ul', {}, data.file.warnings.map(w => h('li', { class: 'muted' }, w))) : null) : null,
    h('h2', {}, 'Bullets'),
    h('p', { class: 'muted' }, 'Only "ready" bullets are used, and only in the kinds of résumé ticked. Changing either makes a new revision of the bullet; a résumé that used a bullet you withdraw can no longer be approved or sent.'),
    table(['Bullet', 'Text', 'Readiness', 'Usable in'], data.bullets.map(bulletRow)),
    h('h2', {}, 'Skills'),
    h('p', { class: 'muted' }, 'Each résumé prints the skills chosen for its posting, one line per category. Only approved, "ready" skills ticked for that kind of résumé can be chosen; a kind with none keeps printing its fixed skills fact. Edit names, categories and aliases in the library file (the top-level "skills" list), like bullets.'),
    (data.skills ?? []).length ? table(['Skill', 'Category', 'Status', 'Readiness', 'Usable in'], data.skills.map(skillRow)) : h('p', { class: 'empty' }, 'No skills yet: add them to the library file\'s "skills" list.'),
    profile && (data.skillHints ?? []).length ? h('details', {}, h('summary', {}, `Possible skills (${data.skillHints.length}): bullet tags and project technologies no skill names yet`),
      h('p', { class: 'muted' }, 'Hints only: nothing here is printed. Add one as a suggestion, then approve it, set it ready and tick where it may be used.'),
      table(['Term', 'Seen in', ''], data.skillHints.map(hint => h('tr', {}, h('td', {}, hint.term), h('td', { class: 'muted' }, hint.from.join(', ')),
        h('td', {}, h('button', { onclick: () => suggestSkill(hint.term, `Seen in ${hint.from.join(', ')}`) }, 'Suggest')))))) : null,
    h('h2', {}, 'Profile'), profileEditor,
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => void act('Profile saved', () => api('/api/library/profile', { profileId: profile?.profileId ?? 'primary', data: parse(profileEditor), carryBullets: true }, 'PUT')) }, 'Save profile')),
    h('h2', {}, 'Bullets (raw)'), bulletsEditor,
    h('div', { class: 'row' }, h('button', { class: 'primary', disabled: !profile, onclick: () => void act('Bullets saved', () => api('/api/library/bullets', { profileRevisionId: profile.id, bullets: parse(bulletsEditor) }, 'PUT')) }, 'Save bullets')),
    h('h2', {}, 'Templates'), h('div', { class: 'row' }, templatePicker), templateEditor,
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => void act('Template saved', () => api('/api/library/template', { templateId: editing?.templateId ?? 'base', data: parse(templateEditor) }, 'PUT')) }, 'Save template')),
    h('h2', {}, 'Backup'),
    h('div', { class: 'row' },
      h('button', { onclick: async () => { const value = await api('/api/library/export'); const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' })); h('a', { href: url, download: 'library.json' }).click(); } }, 'Export library'),
      h('label', { class: 'inline' }, 'Import ', h('input', { type: 'file', accept: 'application/json', onchange: event => {
        const file = event.target.files[0]; if (!file) return;
        void act('Library imported', async () => {
          const summary = await api('/api/library/import', { payload: JSON.parse(await file.text()) });
          sessionStorage.setItem('jobs.lastImport', JSON.stringify(summary));
          return summary;
        });
      } }))),
  ];
}

// ---------- answers ----------

let answersView = sessionStorage.getItem('jobs.answersView') ?? 'needed';
const ANSWER_TYPES = ['text', 'textarea', 'select', 'radio', 'checkbox', 'checkboxes', 'email', 'tel', 'url'];

/** An editor for one answer, by its type. `read()` returns the answer to save (or null for none). */
/**
 * Answers typed and not yet saved survive a re-render: an editor you changed is marked, and
 * render() puts what you typed back into the editor with the same key on the new page. Saving
 * one answer, or changing a question's scope, then never wipes what is typed in the others.
 */
const drafts = new WeakMap();
function draftable(key, editor) {
  editor.el.dataset.draft = key;
  const mark = () => { editor.el.dataset.dirty = '1'; };
  editor.el.addEventListener('input', mark);
  editor.el.addEventListener('change', mark);
  drafts.set(editor.el, editor);
  return editor;
}
function keepDrafts(view) {
  const kept = new Map();
  for (const el of view.querySelectorAll('[data-draft][data-dirty]')) { const editor = drafts.get(el); if (editor) kept.set(el.dataset.draft, editor.read()); }
  return kept;
}
function restoreDrafts(view, kept) {
  for (const el of view.querySelectorAll('[data-draft]')) {
    const editor = drafts.get(el);
    if (editor && kept.has(el.dataset.draft)) { editor.write(kept.get(el.dataset.draft)); el.dataset.dirty = '1'; }
  }
}
function answerEditor(question) {
  return draftable(`q${question.id}`, plainEditor(question));
}
function plainEditor(question) {
  const { answerType: type, options, answer } = question;
  if (type === 'select' || (type === 'radio' && options.length > 6)) {
    const select = h('select', {}, h('option', { value: '' }, '— no answer —'), options.map(option => h('option', { value: option, selected: answer === option }, option)));
    return { el: select, read: () => select.value || null, write: value => { select.value = value ?? ''; } };
  }
  if (type === 'radio') {
    const name = `q${question.id}`;
    const inputs = options.map(option => h('input', { type: 'radio', name, value: option, checked: answer === option }));
    return { el: h('div', { class: 'options' }, options.map((option, i) => h('label', { class: 'inline' }, inputs[i], option))),
      read: () => inputs.find(input => input.checked)?.value ?? null, write: value => { for (const input of inputs) input.checked = input.value === value; } };
  }
  if (type === 'checkboxes') {
    const chosen = Array.isArray(answer) ? answer : [];
    const inputs = options.map(option => h('input', { type: 'checkbox', value: option, checked: chosen.includes(option) }));
    return { el: h('div', { class: 'options' }, options.map((option, i) => h('label', { class: 'inline' }, inputs[i], option))),
      read: () => inputs.filter(input => input.checked).map(input => input.value), write: value => { for (const input of inputs) input.checked = (value ?? []).includes(input.value); } };
  }
  if (type === 'checkbox') {
    const select = h('select', {}, h('option', { value: '' }, '— no answer —'), h('option', { value: 'true', selected: answer === 'true' }, 'Yes (checked)'), h('option', { value: 'false', selected: answer === 'false' }, 'No (unchecked)'));
    return { el: select, read: () => select.value || null, write: value => { select.value = value ?? ''; } };
  }
  if (type === 'textarea') {
    const area = h('textarea', { rows: 4, spellcheck: true }, typeof answer === 'string' ? answer : '');
    return { el: area, read: () => area.value === '' ? null : area.value, write: value => { area.value = value ?? ''; } };
  }
  const input = h('input', { type: 'text', value: typeof answer === 'string' ? answer : '' });
  return { el: input, read: () => input.value === '' ? null : input.value, write: value => { input.value = value ?? ''; } };
}

/**
 * What the server stores as no answer: nothing typed or chosen in a text, choice or yes/no box.
 * A checkbox list with nothing ticked is an answer ("none of these"), as the server keeps it.
 */
const isEmptyAnswer = answer => answer === null;

const SCOPES = [['everywhere', 'Everywhere'], ['company', 'Per company'], ['application', 'Per application']];
/** A scoped answer waits on you once the agent declined it (or could not be asked). */
const waitsOnYou = entry => entry.answer === null && entry.declined !== null;
const needsYou = question => question.scope === 'everywhere' ? question.answer === null : question.scoped.some(waitsOnYou);

/** Two overlapping pages: the usual "copy" icon. */
const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 20h14"/></svg>';
const COPY_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
async function copyText(value) {
  try { await navigator.clipboard.writeText(value); }
  catch {
    // Without a secure context (an http address other than localhost) the clipboard API is missing.
    const area = h('textarea', {}, value); document.body.append(area); area.select();
    const ok = document.execCommand('copy'); area.remove();
    if (!ok) return toast('Could not copy; select the text instead', true);
  }
  toast('Copied');
}
/** Settings → Quick copy: what you paste into forms often, each with a copy button. */
function quickCopy(items) {
  if (!items.length) return null;
  return h('div', { class: 'quick-copy' }, items.map(item => {
    const button = h('button', { class: 'icon', title: `Copy ${item.label}`, 'aria-label': `Copy ${item.label}`, onclick: () => void copyText(item.value) });
    button.innerHTML = COPY_ICON;
    return h('div', { class: 'row' }, h('span', { class: 'muted' }, item.label), /^https?:\/\//.test(item.value) ? h('a', { href: item.value, target: '_blank', rel: 'noopener' }, item.value) : h('span', {}, item.value), button);
  }));
}

async function answersPage() {
  const [{ questions, unanswered }, settings] = await Promise.all([api('/api/questions'), api('/api/settings')]);
  // The model's suggestions first: filled in, waiting for you to save them.
  const listed = answersView === 'needed' ? questions.filter(needsYou) : questions;
  const waiting = q => q.suggestion && q.answer === null && q.scope === 'everywhere';
  const shown = [...listed.filter(waiting), ...listed.filter(q => !waiting(q))];
  const suggestions = shown.filter(waiting).length;
  const setView = view => { answersView = view; sessionStorage.setItem('jobs.answersView', view); void render(); };
  // Saving or removing changes only that row: answers typed in other boxes stay where they are.
  // New questions or answers from elsewhere show on the next visit or refresh.
  let needed = unanswered, total = questions.length;
  const neededTab = h('button', { class: answersView === 'needed' ? 'active' : '', onclick: () => setView('needed') }, `Needs an answer (${needed})`);
  const allTab = h('button', { class: answersView === 'all' ? 'active' : '', onclick: () => setView('all') }, `All (${total})`);
  const counts = () => { neededTab.textContent = `Needs an answer (${needed})`; allTab.textContent = `All (${total})`; };
  const inPlace = async (label, fn, done) => {
    try { await fn(); toast(label); done(); }
    catch (error) { toast(error.message, true); }
  };
  /** A question that no longer waits on you leaves the "needs an answer" list and its count. */
  const answered = (tr, wasNeeded) => {
    if (wasNeeded) { needed--; tr.classList.remove('unanswered'); }
    if (answersView === 'needed') tr.remove();
    counts();
  };
  const rows = shown.map(question => {
    let tr;
    const wasNeeded = needsYou(question);
    const where = question.seenIn ? `${question.seenIn.host || question.seenIn.adapterId} · field ${question.seenIn.field}` : 'added by you';
    const scope = h('select', { title: 'Whether one answer holds everywhere, for one company, or for one application',
      onchange: () => void act('Scope changed', () => api(`/api/questions/${question.id}/scope`, { scope: scope.value }, 'PUT')) },
      SCOPES.map(([value, label]) => h('option', { value, selected: question.scope === value }, label)));
    const remove = h('button', { onclick: () => { if (confirm(`Remove "${question.question}" from the bank, with every answer it has? If a form asks it again it comes back unanswered.`))
      void inPlace('Removed', () => api(`/api/questions/${question.id}`, undefined, 'DELETE'), () => { if (tr.classList.contains('unanswered')) needed--; total--; tr.remove(); counts(); }); } }, 'Remove');
    let answerCell, actions;
    if (question.scope === 'everywhere') {
      const suggested = question.answer === null && question.suggestion;
      const editor = answerEditor(suggested ? { ...question, answer: question.suggestion.answer } : question);
      const from = ids => ids.map(id => `#${id}`).join(', ');
      const lazy = question.answerSource?.by === 'llm' && question.answerSource.savedBy === 'lazy';
      const origin = question.answerSource?.by === 'match' ? `Filled from the same question asked elsewhere (${from(question.answerSource.from)})`
        : lazy ? null
        : question.answerSource?.by === 'llm' ? `The model's suggestion (from ${from(question.answerSource.from)}), saved by you` : null;
      let badge = null;
      if (suggested) {
        const clear = h('button', { onclick: () => void inPlace('Suggestion cleared', () => api(`/api/questions/${question.id}/suggestion`, undefined, 'DELETE'), () => { badge.remove(); }) }, 'Clear');
        badge = h('div', { class: 'suggested' }, h('strong', {}, 'Auto-filled by the model'), ` from ${from(question.suggestion.from)}`,
          question.suggestion.note ? h('span', { class: 'muted' }, ` · ${question.suggestion.note}`) : null, ' — check it and Save. ', clear);
      }
      // Lazy approved: used to fill forms, never to answer other questions, until you Save it as yours.
      if (lazy) badge = h('div', { class: 'suggested' }, h('strong', {}, 'Lazy approved'), ` · the model's suggestion from ${from(question.answerSource.from)}, not checked.`,
        h('span', { class: 'muted' }, ' It fills forms but is not used to answer other questions. Save it to make it yours.'));
      answerCell = [badge, editor.el, origin ? h('div', { class: 'muted' }, origin) : null];
      actions = [h('button', { class: 'primary', onclick: () => { const answer = editor.read();
        void inPlace('Answer saved', () => api(`/api/questions/${question.id}/answer`, { answer }, 'PUT'),
          // An empty answer is stored as none: the question still waits on you and stays listed.
          () => { if (!isEmptyAnswer(answer)) answered(tr, tr.classList.contains('unanswered')); }); } }, 'Save'), remove];
    } else {
      const entries = answersView === 'needed' ? question.scoped.filter(waitsOnYou) : question.scoped;
      answerCell = entries.length ? entries.map(entry => {
        if (question.scope === 'application' && waitsOnYou(entry)) return h('div', { class: 'scoped unanswered' },
          h('div', {}, h('strong', {}, entry.label || entry.scopeKey), ' ', h('span', { class: 'muted' }, `waiting on you: ${entry.declined}`)),
          h('a', { href: `#/app/${entry.scopeKey}` }, 'Answer it on the application\'s page'));
        // Keyed by the company or application, not its place in the list: the list differs between
        // tabs and as entries stop waiting, and an unsaved draft must come back in its own box.
        const editor = answerEditor({ ...question, id: `${question.id}-${entry.scopeKey}`, answer: entry.answer });
        const status = entry.answer !== null ? `answered by ${entry.answeredBy === 'agent' ? 'the agent' : entry.answeredBy}`
          : entry.declined !== null ? `waiting on you: ${entry.declined}` : 'waiting on the answering agent';
        const box = h('div', { class: `scoped${waitsOnYou(entry) ? ' unanswered' : ''}` },
          h('div', {}, h('strong', {}, entry.label || entry.scopeKey), ' ', h('span', { class: 'muted' }, status)),
          editor.el,
          h('button', { onclick: () => { const answer = editor.read(); void inPlace('Answer saved', () => api(`/api/questions/${question.id}/answer`, { answer, scopeKey: entry.scopeKey }, 'PUT'), () => {
            if (isEmptyAnswer(answer)) return;
            box.classList.remove('unanswered');
            if (answersView === 'needed') box.remove();
            // The question stops needing you once none of its entries wait on you.
            if (tr.classList.contains('unanswered') && !tr.querySelector('.scoped.unanswered')) answered(tr, true);
          }); } }, `Save for ${question.scope === 'company' ? 'this company' : 'this application'}`));
        return box;
      }) : h('p', { class: 'muted' }, `Answered per ${question.scope}; no form has needed it yet.`);
      actions = [remove];
    }
    return tr = h('tr', { class: wasNeeded ? 'unanswered' : '' },
      h('td', {}, h('div', {}, question.question), h('div', { class: 'muted' }, `${question.answerType}${question.options.length ? ` · ${question.options.length} options` : ''} · ${where}`),
        // The application whose form first asked it: open the case from here.
        question.askedBy ? h('div', { class: 'muted' }, 'First asked by ', h('a', { href: `#/app/${question.askedBy.applicationId}` }, `${question.askedBy.company} — ${question.askedBy.title}`)) : null,
        scope),
      h('td', { class: 'answer' }, answerCell),
      h('td', {}, h('div', { class: 'row' }, actions)));
  });
  const newQuestion = h('input', { type: 'text', size: 50, placeholder: 'Question, as forms ask it' });
  const newType = h('select', {}, ANSWER_TYPES.map(type => h('option', { value: type }, type)));
  const newOptions = h('textarea', { rows: 3, placeholder: 'Options, one per line (for select, radio, checkboxes)' });
  return [
    h('h1', {}, 'Answers'),
    h('p', { class: 'muted' }, 'Every question an application form has asked. Forms are filled from here. A question a form asks that is not here yet is added unanswered, and an application that needs it waits, then carries on by itself once it is answered (while jobs are enabled and not paused). The same question shown differently on another site (a dropdown instead of buttons, say) is a separate entry.'),
    h('p', { class: 'muted' }, 'Each question has a scope. One that holds everywhere (your notice period) is answered once. One per company ("Why do you want to work here?") or per application (a question about the posting itself) is answered by the answering agent first, for that company or application; what it declines waits for you, here for a company and on the application\'s own page for an application. A new question gets its scope from its wording; change it if it is wrong.'),
    quickCopy(settings.value.quickCopy ?? []),
    h('div', { class: 'row' }, h('div', { class: 'tabs' }, neededTab, allTab),
      h('button', { title: 'Offer every unanswered question to the model again, with the answers saved since', onclick: () => void act(null, async () => {
        const { queued } = await api('/api/questions/suggest-again', {});
        toast(`${queued} question(s) will be offered to the model again in the background`);
      }) }, 'Ask the model again'),
      suggestions ? h('button', { title: 'Save every answer the model auto-filled, unchecked. Each is marked lazy approved: it fills forms, but is never used to answer other questions until you Save it yourself.',
        onclick: () => void act(null, async () => {
          const { approved } = await api('/api/questions/lazy-approve', {});
          toast(`${approved} auto-filled answer(s) lazy approved`);
        }) }, `Lazy approve (${suggestions})`) : null),
    suggestions ? h('p', {}, `${suggestions} answer(s) at the top were auto-filled by the model from your other answers. They are not used until you Save them.`) : null,
    h('table', { class: 'answers' }, h('thead', {}, h('tr', {}, h('th', {}, 'Question'), h('th', {}, 'Answer'), h('th', {}, ''))), h('tbody', {}, rows)),
    rows.length ? null : h('p', { class: 'empty' }, answersView === 'needed' ? 'Every question has an answer.' : 'No questions yet. They appear as application forms ask them.'),
    h('h2', {}, 'Add a question'),
    h('div', { class: 'row' }, newQuestion, newType),
    newOptions,
    h('div', { class: 'row' }, h('button', { onclick: () => void act('Question added', () => api('/api/questions', {
      question: newQuestion.value, answerType: newType.value, options: newOptions.value.split('\n').map(line => line.trim()).filter(Boolean) })) }, 'Add')),
  ];
}

// ---------- activity ----------

async function activityPage() {
  const [dashboard, exchanges] = await Promise.all([api('/api/dashboard'), api('/api/spawner/exchanges?limit=50')]);
  return [
    h('h1', {}, 'Activity'),
    h('h2', {}, 'Agent stages'),
    table(['Updated', 'Application', 'Stage', 'State', 'Harness / model'], dashboard.stages.map(r => h('tr', {},
      h('td', { class: 'muted' }, when(r.finished_at ?? r.created_at)), h('td', {}, h('a', { href: `#/app/${r.application_id}` }, `${r.company} — ${r.title}`)),
      h('td', {}, h('a', { href: `#/stage/${r.id}` }, r.stage)), h('td', {}, r.state), h('td', {}, `${r.harness} · ${r.model}`)))),
    h('h2', {}, 'Decisions'),
    table(['When', 'Decision', 'On', 'Reason'], dashboard.decisions.map(d => h('tr', {},
      h('td', { class: 'muted' }, when(d.created_at)), h('td', {}, pill(d.decision, d.decision === 'approve' ? 'good' : 'bad')),
      h('td', {}, decisionSubject(d.subject_type)), h('td', {}, d.reason === LAZY_REASON ? pill('lazy pass', 'lazy') : d.reason)))),
    h('h2', {}, 'Spawner requests'), exchangesTable(exchanges.exchanges),
  ];
}

// ---------- settings ----------

async function settingsPage() {
  const [saved, status, prompts] = await Promise.all([api('/api/settings'), api('/api/status'), api('/api/stage-prompts')]);
  const value = structuredClone(saved.value);
  value.autoStart ??= { perRun: 0, everyMinutes: 30 };
  const check = (obj, key, label) => h('label', { class: 'inline' }, h('input', { type: 'checkbox', checked: Boolean(obj[key]), onchange: e => { obj[key] = e.target.checked; } }), label);
  const text = (obj, key, label, attrs = {}) => h('label', {}, label, ' ', h('input', { size: 50, value: obj[key] ?? '', ...attrs, onchange: e => {
    const v = e.target.value.trim(); if (v === '') delete obj[key]; else obj[key] = attrs.type === 'number' ? Number(v) : v; } }));
  const choice = (obj, key, label, options) => h('label', { class: 'inline' }, label, ' ', h('select', { onchange: e => { obj[key] = e.target.value; } },
    options.map(option => h('option', { value: option, selected: obj[key] === option || undefined }, option))));
  const raw = h('textarea', { rows: 18, spellcheck: false }, JSON.stringify(saved.value, null, 2));
  const save = body => act('Settings saved', () => api('/api/settings', { expectedRevision: saved.revision, value: body }, 'PUT'));
  return [
    h('h1', {}, 'Settings'),
    h('p', { class: 'muted' }, `Revision ${saved.revision}. ${status.scheduler?.reason ?? ''}`),
    h('h2', {}, 'Running'),
    h('div', { class: 'row' }, check(value, 'enabled', 'Enabled'), check(value, 'paused', 'Paused')),
    h('label', {}, 'Mode ', h('select', { onchange: e => { value.mode = e.target.value; } }, ['draft', 'review', 'automatic'].map(m => h('option', { value: m, selected: value.mode === m || undefined }, m)))),
    h('h2', {}, 'Reviews'),
    h('p', { class: 'muted' }, 'Required: work stops until you approve (one by one, in bulk, or by lazy pass). Auto: approved and recorded as automatic. Each application can override these on its own page.'),
    h('div', { class: 'row' }, choice(value.reviews, 'resume', 'Résumé', ['required', 'auto']), choice(value.reviews, 'application', 'Application', ['required', 'auto'])),
    h('h2', {}, 'Queue'),
    text(value, 'perCompany', 'Applications per company (queued or under way; the rest are held, best first)', { type: 'number', min: 1, max: 100, placeholder: '3' }),
    text(value, 'perStaffingFirm', 'Applications per staffing firm (TEKsystems, Apex: they post for many clients)', { type: 'number', min: 1, max: 500, placeholder: '25' }),
    h('p', { class: 'muted' }, 'Starting: the next jobs at the top of the queue are started by themselves (posting captured, then a résumé tailored with the recommended kind; a close call waits for you). Every request to Switchboard goes out one a second.'),
    h('div', { class: 'row' },
      text(value.autoStart, 'perRun', 'Start', { type: 'number', min: 0, max: 100, size: 4, placeholder: '0' }),
      text(value.autoStart, 'everyMinutes', 'jobs every (minutes; 0 jobs = off)', { type: 'number', min: 5, max: 1440, size: 5, placeholder: '30' })),
    text(value, 'jevThresholdPercent', 'Jev threshold (%): on a close call about the résumé kind (no Pega in the title), Jev\'s pick is used at or above this; below it, the choice is yours', { type: 'number', min: 50, max: 100, size: 4, placeholder: '80' }),
    h('h2', {}, 'Quick copy'),
    h('p', { class: 'muted' }, 'Shown at the top of the Answers page, each with a copy button. One per line: label | value (a profile link, say).'),
    h('textarea', { rows: 4, spellcheck: false, placeholder: 'LinkedIn | https://www.linkedin.com/in/…', onchange: e => {
      const items = e.target.value.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
        const at = line.indexOf('|');
        return at < 0 ? { label: line.slice(0, 40), value: line } : { label: line.slice(0, at).trim().slice(0, 40), value: line.slice(at + 1).trim() };
      }).filter(item => item.label && item.value);
      if (items.length) value.quickCopy = items; else delete value.quickCopy;
    } }, (value.quickCopy ?? []).map(item => `${item.label} | ${item.value}`).join('\n')),
    h('h2', {}, 'Agents'),
    h('label', {}, 'Provider ', h('select', { onchange: e => { value.spawner.provider = e.target.value; } },
      ['switchboard', 'manual'].concat(value.spawner.provider && !['switchboard', 'manual'].includes(value.spawner.provider) ? [value.spawner.provider] : [])
        .map(p => h('option', { value: p, selected: value.spawner.provider === p || undefined }, p)))),
    text(value.spawner, 'baseUrl', 'Spawner URL', { type: 'url' }),
    text(value.spawner, 'bridgeUrl', 'MCP address agents use (blank = this service)', { type: 'url', placeholder: 'http://127.0.0.1:7780/mcp' }),
    text(value.spawner, 'maxConcurrent', 'Agents at once', { type: 'number', min: 1, max: 64 }),
    text(value.spawner, 'idleMinutes', 'Idle after (minutes without a tool call)', { type: 'number', min: 1 }),
    h('div', { class: 'row' }, check(value.spawner, 'autoResume', 'Resume idle stages in a new session automatically (at most 3 times)')),
    h('p', { class: 'muted' }, `Stage prompts (edit them in ${prompts.directory}): ${prompts.prompts.map(p => `${p.id} (${p.harness} · ${p.model})`).join(', ') || 'none'}${prompts.errors?.length ? ` · ${prompts.errors.length} with errors: ${prompts.errors.map(e => e.message).join('; ')}` : ''}`),
    h('div', { class: 'row' }, h('button', { class: 'primary', onclick: () => void save(value) }, 'Save settings')),
    h('details', {}, h('summary', {}, 'Edit raw JSON'), raw,
      h('button', { onclick: () => { let body; try { body = JSON.parse(raw.value); } catch { return toast('That is not valid JSON', true); } void save(body); } }, 'Save JSON')),
    h('details', {}, h('summary', {}, 'Service details'), json({ dataDirectory: status.dataDirectory, bootstrap: status.bootstrap, capabilities: status.capabilities })),
  ];
}

void render();
