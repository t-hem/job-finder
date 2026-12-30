// Acceptance: a send that needs an emailed code, against a loopback page that posts by script
// and keeps its URL. After the code is typed and submit pressed again, what the page shows (an
// error element, a CAPTCHA frame) cannot prove the application was not sent, so the send is left
// unconfirmed for you to check, never recorded as "nothing was sent" and retried (CR-009).
// Build first, then run: npm run jobs:build && JOBS_BROWSER_EXECUTABLE=<chrome> node packages/jobs/acceptance/email-code.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const chrome = process.env.JOBS_BROWSER_EXECUTABLE;
if (!chrome) { console.log('SKIP: set JOBS_BROWSER_EXECUTABLE to run the emailed-code acceptance'); process.exit(0); }
const { SupervisedBrowser, browserPaths } = await import('../dist/browser.js');
const { PuppeteerFormSession } = await import('../dist/form.js');
const { GREENHOUSE_FORM } = await import('../dist/adapters/greenhouse.js');

// After the code: "error" shows a profile-matched error, "challenge" a CAPTCHA frame; both on the same URL.
async function run(after, delayMs) {
  let posted = 0;
  const page = `<!doctype html><body><form id="application-form"><input name="first_name" id="first_name">
    <div id="codes" style="display:none"><input id="security-input-0"></div><div id="out"></div>
    <button type="submit">Submit</button></form><script>
    let step = 0; const f = document.getElementById('application-form');
    f.addEventListener('submit', async e => { e.preventDefault(); step++;
      if (step === 1) { await fetch('/apply', { method: 'POST' }); document.getElementById('codes').style.display = 'block'; return; }
      await fetch('/apply-code', { method: 'POST' }); document.getElementById('codes').remove();
      ${after === "error" ? `document.getElementById('out').innerHTML = '<label>Status</label><p class="helper-text--error">Your session has expired</p>';`
        : `const fr = document.createElement('iframe'); fr.src = '/recaptcha/api2/anchor'; fr.style.width = '300px'; fr.style.height = '80px'; document.body.appendChild(fr);`}
    });</script></body>`;
  const server = http.createServer((req, res) => {
    if (req.url === "/apply-code") posted++;
    res.writeHead(200, { "content-type": "text/html" }); res.end(req.url === "/form" ? page : "ok");
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${server.address().port}/form`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-"));
  const browser = new SupervisedBrowser({ executablePath: chrome, ...browserPaths(dir), guardNetwork: false });
  const session = new PuppeteerFormSession(browser, { timeoutMs: 4000 });
  try {
    await session.open(url, { allowPrivate: true, timeoutMs: 15000, site: GREENHOUSE_FORM });
    const result = await session.submitForm({ code: { waitMs: 60000, async ask() { await new Promise(r => setTimeout(r, delayMs)); return "ABCDEFGH"; }, done() {} } })
      .then(r => ({ confirmation: r.confirmationText }), e => ({ threw: e.code }));
    assert.equal(posted, 1, "the site received the application");
    assert.deepEqual(result, { confirmation: null }, `${after} after a ${delayMs / 1000}s code wait: unconfirmed, never 'nothing was sent'`);
    console.log(`ok: ${after} after the code press (${delayMs / 1000}s wait) is left unconfirmed`);
  } finally { await session.close?.().catch(() => undefined); await browser.stop?.().catch(() => undefined); server.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
await run("error", 100);
await run("challenge", 100);
await run("error", 20000);
console.log("email-code acceptance passed");
process.exit(0);
