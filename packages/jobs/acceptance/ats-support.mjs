// Shared setup for the ATS acceptance scripts: a disposable jobs service in process with a
// supervised browser, applications ready to prepare, and the approve-and-send steps.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { SupervisedBrowser, browserPaths } = await import('../dist/browser.js');
const { SettingsStore } = await import('../dist/store.js');
const { ResumeTexts, hashKey } = await import('../dist/texts.js');
const { Postings } = await import('../dist/postings.js');
const { Library } = await import('../dist/library.js');
const { FetchHttpClient } = await import('../dist/net.js');
const { QuestionBank } = await import('../dist/questions.js');
const { buildServer } = await import('../dist/server.js');

/**
 * Answers a question as you would on the Answers page: once when it holds everywhere, else for
 * each company or application that is waiting on it (no answering agent runs here).
 */
export function answerAs(bank, question, answer) {
  const current = bank.get(question.id);
  if (current.scope === 'everywhere') return bank.answer(question.id, answer);
  const waiting = bank.scopedAnswers(question.id).filter(entry => entry.answer === null);
  if (!waiting.length) throw new Error(`Nothing is waiting on "${current.question}" (${current.scope})`);
  for (const entry of waiting) bank.answerScoped(question.id, { scopeKey: entry.scopeKey, answer, by: 'you' });
}
export const resumeText = 'Ada Lovelace\nEngineer\n- Shipped fixtures\n';

/**
 * A jobs service with one application per name, each with a capture and a selected résumé.
 * The résumé goes up as its text file, unless `pdf` is set: then, as in the running app, a PDF
 * is printed from it with the browser (for a form whose file field takes only documents).
 */
export async function atsService({ chrome, adapterId, names, siteUrl, serviceDeps = {}, pdf = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jobs-${adapterId}-`));
  const store = new SettingsStore(path.join(dir, 'jobs.sqlite'));
  const postings = new Postings(store.db), library = new Library(store.db);
  const profile = library.addProfile({ profileId: 'primary', data: { contact: { name: 'Ada' }, facts: [], suggestions: [] } });
  const template = library.addTemplate({ templateId: 'base', data: { name: 'Base', sections: [{ id: 'summary', title: 'Summary', type: 'facts', factKeys: ['summary'], optional: true }] } });
  const resumeHash = new ResumeTexts(store.db).put(resumeText);
  const apps = {};
  for (const name of names) {
    const { jobId } = postings.ingest({ adapterId, company: 'Acme', title: `Engineer (${name})`, originalUrl: `https://${adapterId}.example/acme/${name}`, descriptionText: 'Body', provenance: 'browser' });
    const snapshotId = postings.recordSnapshot({ jobId, purpose: 'discovery', fetchedUrl: 'u', finalUrl: 'u', descriptionText: `Body ${name}`, screenshot: Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBPfixture'), captureVersion: 'browser:1', capture: {}, completeness: 'complete' }).snapshotId;
    store.db.prepare(`INSERT INTO resume_versions(id,job_snapshot_id,profile_revision_id,template_revision_id,parent_resume_id,stage_run_id,phase,source_json,selected_bullets_json,edits_json,text_hash,created_at)
      VALUES(?,?,?,?,NULL,NULL,'render',?,'[]','{}',?,?)`).run(`resume-${name}`, snapshotId, profile.id, template.id,
        JSON.stringify({ jobSnapshotId: snapshotId, profileRevisionId: profile.id, templateRevisionId: template.id, heading: { name: 'Ada Lovelace', contact: [] },
          sections: [{ id: 'summary', title: 'Summary', lines: ['Engineer. Shipped fixtures.'] }], missing: [] }),
        hashKey(resumeHash), new Date().toISOString());
    apps[name] = String(store.db.prepare('SELECT id FROM applications WHERE job_id=?').get(jobId).id);
    store.db.prepare('UPDATE applications SET selected_resume_id=? WHERE id=?').run(`resume-${name}`, apps[name]);
  }
  const browser = new SupervisedBrowser({ executablePath: chrome, ...browserPaths(dir) });
  const config = { port: 0, token: `${adapterId}-acceptance-token`, allowedOrigins: [], allowPrivateImport: true, ...(pdf ? { browserExecutablePath: chrome } : {}) };
  // These scripts check form filling, so no answering agent runs: per-company and
  // per-application questions come to "you" (answerAs), as they do without a spawner.
  const app = buildServer(config, store, dir, { browser, deps: { http: new FetchHttpClient({ allowPrivate: true }),
    stagePromptsDir: path.join(dir, 'no-stage-prompts'), ...serviceDeps } });
  const api = async (url, payload, method = payload ? 'POST' : 'GET') => {
    const response = await app.inject({ url, method, headers: { authorization: `Bearer ${config.token}` }, payload });
    let body = null; try { body = response.body ? response.json() : null; } catch { /* a text response */ }
    return { status: response.statusCode, body, text: response.body };
  };
  const current = (await api('/api/settings')).body;
  await api('/api/settings', { expectedRevision: current.revision, value: { ...current.value, enabled: true, paused: false, mode: 'review' } }, 'PUT');
  assert.equal((await api('/api/policies', { adapterId, siteUrl, capabilities: { prepare: true, fill: true, upload: true, submit: true }, restrictions: { maxPerDay: 10 } }, 'PUT')).status, 200);
  const approve = async ({ attemptId }, applicationId) => {
    const pkg = (await api(`/api/applications/${applicationId}/package`)).body;
    const approved = await api(`/api/attempts/${attemptId}/approve`, { expectedManifestHash: pkg.attempt.manifest.manifestHash, reason: 'Reviewed' });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
  };
  return {
    store, browser, apps, api, approve, bank: new QuestionBank(store.db),
    send: attemptId => api(`/api/attempts/${attemptId}/submit`, {}),
    receipt: hash => api(`/api/receipts/${hash}`).then(r => r.text),
    /** The PDF made for an application's selected résumé (with `pdf`), as { hash, filename }. */
    resumeFile: name => store.db.prepare("SELECT lower(hex(f.hash)) AS hash, f.filename FROM resume_files f JOIN resume_versions v ON v.text_hash=f.text_hash WHERE v.id=? ORDER BY f.created_at LIMIT 1").get(`resume-${name}`),
    async close() { await app.close().catch(() => undefined); await browser.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}
