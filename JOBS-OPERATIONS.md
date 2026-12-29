# Job finder — install, operate, recover

The runbook. [README.md](./README.md) is the overview, [TESTING.md](./TESTING.md) says how
it is verified, and [packages/jobs/README.md](./packages/jobs/README.md) explains the
internals.

## What runs where

| Process | Address | Unit | Data |
| --- | --- | --- | --- |
| Job finder (service, dashboard, worker, MCP bridge) | `127.0.0.1:7780`; tailnet `https://<host>.<tailnet>.ts.net:8445` | `job-finder.service` (systemd user unit, from `deploy/`) | `$JOBS_DIR`, default `data/` in the repository (gitignored) |
| Switchboard (starts agent sessions) | tailnet `https://<host>.<tailnet>.ts.net:8443` | `switchboard.service` | `~/.switchboard/` — not this repository's |
| Chrome (posting capture and forms) | — | started and supervised by job finder | profile under `$JOBS_DIR` |

Job finder and Switchboard share no code and speak HTTP, over the tailnet even on the same
machine. Switchboard reaches job finder's tools at `<tailnet>:8445/mcp`. Job finder reaches a
browser only through the Chrome it supervises.

## Prerequisites

- Linux and Node **22.23.x** (`.nvmrc`; the entry points refuse anything else with an
  actionable message). The systemd unit pins `~/.nvm/versions/node/v22.23.2/bin/node`.
- Google Chrome (`/usr/bin/google-chrome`) for capture and forms. It runs with its own
  sandbox, which needs unprivileged user namespaces (standard on this machine's kernel).
- Switchboard running, for agent stages. Without it, stages can still be handed to any
  MCP-capable agent by hand (the `manual` provider).

## Install

```sh
npm run jobs:setup     # the jobs package's own dependencies
npm run build          # the service (packages/jobs/dist) and the dashboard (packages/jobs-ui/dist)
npm test

systemctl --user link ~/job-finder/deploy/job-finder.service
systemctl --user enable --now job-finder
sudo tailscale serve --bg --https=8445 http://127.0.0.1:7780   # once; tailnet-only
```

The first start creates `$JOBS_DIR/service.json` (`0600`). Add the tailnet name to
`allowedHosts`, then `systemctl --user restart job-finder`.

There is no login. The service answers only to requests addressed to this machine
(`localhost`, `127.0.0.1`, `[::1]`) or to a host in `allowedHosts`. Those must also carry the
Tailscale login `tailscale serve` adds (and match `tailscaleLogins` when it is set). A web page
cannot make a browser send either, so a site you visit cannot reach the service, DNS
rebinding included. `/mcp` additionally needs a current agent session token.

`dist/` is not in git; the service returns `ui_not_built` until the dashboard is built.

### `$JOBS_DIR/service.json` (machine-local, `0600`, restart to apply)

| Key | Meaning |
| --- | --- |
| `port` | Loopback port (7780). |
| `token` | The service's private secret. Agent session tokens are derived from it, so keep it stable; nothing sends it. |
| `allowedHosts` | Host names besides loopback, without a port, e.g. `["box.tailnet.ts.net"]`. |
| `tailscaleLogins` | Optional: the Tailscale logins allowed through those hosts. Without it any login is accepted, but one must be present. |
| `allowedOrigins` | Extra exact origins allowed to call the API from another page. Same-origin is always allowed. Usually empty. |
| `spawnerToken` | Switchboard's shared intake key (`taskIntakeKey` in `~/.switchboard/host.json`). Never returned by the API. |
| `browserExecutablePath` | Absolute path to Chrome. Without it, URL capture and form work report unavailable. |
| `browserVisible` | `true` shows the browser window instead of running headless (needs the desktop session's `DISPLAY`/`WAYLAND_DISPLAY`). Some sites refuse headless Chrome. With it on, a CAPTCHA that appears during a send is handed to you: the window comes to the front, the dashboard shows a banner, and the send finishes once you solve it. Unsolved after 8 minutes, nothing is sent. Headless, the send stops at the puzzle. |
| `allowPrivateImport` | Permits loopback/private capture targets. Only for the local fixtures. |
| `openRouterKey` | OpenRouter key for Jev, the decision model asked about close calls on the résumé kind, and for the model that suggests answer-bank answers from the answers you already gave. Without it, every close call waits for you and no answers are suggested (answers matched from the bank itself still fill in). Never returned by the API. |

### `$JOBS_DIR/email-inbox.json` (optional, `0600`, read at each send)

A mailbox of its own (never your personal one) that your mail forwards a site's verification
emails to, so a send can read the code itself: `{"host", "user", "password"}` and optionally
`"port"` (default 993), for IMAP over TLS with an app password. It is only read, never
changed. Without it, the dashboard asks you for the code while the send waits.
`npm --prefix packages/jobs run inbox-check` tests the login without printing a code.

## Secrets

There is no `.env` file. Job finder's secrets are in `service.json` (`token`, `spawnerToken`,
`openRouterKey`) and the code inbox's `email-inbox.json`, and nowhere else; backups leave them
out on purpose, and the journal never quotes them. The agents' model API keys (e.g.
`OPENROUTER_API_KEY`) belong to Switchboard, which gives them to the agents it starts: they live in its
`~/.switchboard/host.json` → `env`, read at Switchboard startup.

## First-run configuration

Everything is editable in the dashboard; the API equivalents are listed for scripting.

1. **Settings** (`/api/settings`). Jobs start `enabled: false, paused: true, mode: "draft"`.
   Choose `mode` (`draft` | `review` | `automatic`) deliberately; nothing is sent in `draft`.
   Set the Switchboard URL (`spawner.baseUrl`, the tailnet `:8443` address) and the MCP
   address agents use (`spawner.bridgeUrl`, the tailnet `:8445/mcp` address). Saves need the
   revision you read (`expectedRevision`), or you get a 409 rather than a lost update.
2. **Sources** (`/api/sources/:id`): a company board on Greenhouse, Lever, Ashby, Workable,
   Breezy, Teamtailor, Personio, Recruitee, Rippling or SmartRecruiters (discovery only; its
   postings are applied to through the manual handoff), or a staffing firm's career site
   (`staffing`: TEKsystems or Apex, also discovery only), with an optional
   `schedule.intervalMinutes` and `requests.maxPostingsPerRun`. Disabled sources are never
   scheduled.
   The **Board finder** on the Sources page proposes more: "Find in HN Who's Hiring" or "Find
   in Common Crawl" collects board links, "Check" reads each board once through its adapter
   and counts what your filters keep, and "Add as sources" adds the ones you tick, switched on
   and with your filters ("Add switched off" to look at them first).
3. **Library** (Library page, or `POST /api/library/import` with `{payload}`): profile facts,
   résumé bullets with their eligibility, and templates, one per kind of résumé. The import
   is all or nothing and reports how many bullets each kind may use. On the Library page you
   set each bullet's readiness and which kinds of résumé may use it. Sites receive a PDF
   (`First-Last-Resume.pdf`) made from the résumé text; "View PDF" on an application shows it.
4. **Answers**: seed general answers (work authorization, location, salary expectations…).
   Each question has a scope: everywhere, per company or per application.
5. **Site policies** (`/api/policies`). Preparing a site creates revision 1 with
   `submit: false`. Permitting submission, automatic sending and the daily cap are explicit,
   audited revisions; tightening one immediately blocks an already approved send.
6. **Stage prompts**: `packages/jobs/stage-prompts/<stage>/prompt.md`, read directly by the
   service. Each names its harness and model. See
   [STAGE-PROMPTS.md](./packages/jobs/STAGE-PROMPTS.md).

## Everyday operation

- **Discovery** runs each enabled source on its interval (or on demand). Runs checkpoint after
  each page, so a cap, a rate limit, a stop or a crash resumes instead of restarting.
- **Capture**: importing a posting by URL stores its exact text and a full-page screenshot;
  manual text import records that there is no screenshot.
- **Adapter todo**: a SmartRecruiters application is applied to by hand and marked "adapter
  todo"; it is highlighted when the job is listed nowhere else. The Sources page counts them.
- **Duplicates**: a posting seen at another address of the same ATS posting joins its job. A
  listing elsewhere with the same company, title and near-identical text is flagged on its
  application as a possible duplicate: choose **Same job** (it is skipped) or **Different
  jobs**. Until you do, it cannot be sent.
- **Screening** records a decision with reasons for every posting. Unknown salary or location
  is *unknown*, never a mismatch, and currency is never converted.
- **Résumé**: choose the kind of résumé on the application (the recommended one is
  preselected) and press **Tailor résumé**. The assemble stage picks from the bullets usable
  for that kind; the edit stage may reword them. The review shows each rewrite beside your
  approved wording, with anything the checks flagged and your evidence; **Use approved
  wording** reverts one. With résumé review on auto, rewrites are set aside and the approved
  wording is used.
- **Questions**: answers come from the bank. Company- or posting-specific questions go to the
  answering agent first; what it declines goes to you (Answers page).
- **Prepare** fills the employer's form in the supervised browser, uploads a copy of the
  verified résumé, and stops before submitting.
- **Review and approve**: the package shows the posting text and screenshot, the résumé, the
  answers and what changed since the last review. Approval binds to that exact manifest.
- **Send** (review or automatic mode): every gate is rechecked at that moment, including that
  the posting text and screenshot are the approved ones and the stored evidence verifies. A
  double click cannot send twice. The application shows "Sending…" while it runs. If the site's
  own validation stops the form ("This field is required"), nothing was sent and it says which
  field. A site that emails a code (Greenhouse) gets it from the code inbox, or from you.
  On the list, **Approve** and **Lazy pass** take each application one step on: an approval
  waiting on you is given, and an application already approved is sent.
- **Reconcile**: a send whose outcome cannot be confirmed is recorded `unknown` with an inbox
  item. Record what you actually found; nothing is retried automatically.
- **Pause/disable** stops new discovery, agent stages and sends; reading and downloads keep
  working.

## Agent stages and Switchboard

- The worker starts sessions for pending stages, up to `spawner.maxConcurrent`. A stage
  finishes when its agent calls the stage's finish tool over MCP; job finder then closes the
  session (Switchboard shows that task as complete).
- If Switchboard refuses to start a task (capacity, cooldown), the stage stays queued in job
  finder and the identical request is resent after Switchboard's `Retry-After`; the
  application's Agent card says why it has not started.
- Every request and response is in the stage page's exchange log, apart from the
  minute-by-minute receipt checks on quiet runs (only their failures are kept, in the journal).
- A stage whose agent went quiet shows as idle. "Resume in a new session" (or
  `spawner.autoResume`) starts a fresh session that continues from the recorded tool calls.
  With auto-resume, a run quiet for two minutes is checked with Switchboard: a stalled model
  turn or a terminal that closed early is replaced then; an open, silent one after
  `spawner.idleMinutes`.
- Each stage's tools are enforced by job finder's own MCP server; a call to another stage's
  tool is refused and recorded.
- Restarting job finder loses nothing: unsent requests are replayed with the same
  idempotency key, and Switchboard returns the original task instead of a second one.

## Logs, backup, restore, export, health

```sh
journalctl --user -u job-finder -f
journalctl --user -u job-finder -p warning   # only the problems

# Health (exit 1 on a failed store): database, disk, queue, retention, backup gaps
JOBS_DIR=$DIR node packages/jobs/dist/data-cli.js health

# Consistent database backup (everything lives in the database)
JOBS_DIR=$DIR node packages/jobs/dist/data-cli.js backup /path/to/new-archive

# Restore into a NEW directory, disabled and paused; --read-only also refuses every write
node packages/jobs/dist/data-cli.js restore /path/to/archive /path/to/new-data-dir [--read-only]

# A self-contained application export, verifiable offline with no database or service
JOBS_DIR=$DIR node packages/jobs/dist/data-cli.js export-application <application-id> /path/to/new-export
node packages/jobs/dist/data-cli.js reconstruct /path/to/export
```

- **The journal holds problems, not activity.** Each is one line at error or warning priority:
  a failed or refused send, a case entering its error state, preparation failing, an agent that
  could not start or was replaced, Switchboard unreachable or refusing, a job source failing,
  the code inbox failing, a background job or request throwing, a crash. The same problem is
  written at most once per 10 minutes, with a count of the repeats; a warning counts as the same
  problem across applications (100 stale captures is one line). A prepare that only needs you to
  pick an adapter is a warning. Everything else is in the
  database (the dashboard's event log). Log Monitor watches this unit and raises error lines.
- A **read-only** restore writes a marker; the service then refuses every write with
  `read_only_archive` and dispatches nothing. Remove the marker deliberately to use it.
- A restored directory needs its own `service.json` (backups exclude it). Keep the original
  `token` if you want queued agent requests to replay.
- Retention is retain-all: submitted evidence and failed or rejected drafts stay.
- On startup, every attempt still `submitting` belonged to a process that died and becomes
  `unknown` with a reconciliation item. Run one service per data directory.

## Upgrades

Changes reach `master` only through a reviewed pull request; deploy from the `master` checkout the service runs from, never from a branch. First make sure nothing is mid-send or waiting on an agent (both counts 0):

```sh
sqlite3 -readonly data/jobs.sqlite \
  "select count(*) from application_attempts where state='submitting'; select count(*) from stage_runs where state='dispatched';"
```

Then:

```sh
git pull --ff-only
npm run jobs:setup && npm run build && npm test
systemctl --user restart job-finder
```

On stop, the service ends its worker and the Chrome it owns; an interrupted send becomes
`unknown` at the next start rather than a retry. Agent sessions keep running in Switchboard.

## Machine-local, never in git

`$JOBS_DIR` (database, `service.json`, browser profile) and `packages/*/dist`. `.gitignore`
covers `data/`, `dist/`, `*.sqlite*`, `.env` and `node_modules/`.

## Known limits

- No push notifications: the dashboard's inbox and
  CAPTCHA banner are the notifications.
- Chrome's own network requests are checked by request interception, which is not an OS-level
  network boundary; Chrome's sandbox is what contains a hostile page.
- SmartRecruiters is discovery only, and Workday has no adapter. Postings there, and on any
  other site, go through the manual handoff: apply yourself and record the receipt.
