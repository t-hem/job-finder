# Jobs service

See the [2026-09-17 review](../../JOBS-REVIEW-2026-09-17.md) for hardening changes and
remaining release blockers, including incomplete non-submission stage-review gates.

Linux-only, optional, and independent of Switchboard. Discovery, evidence capture,
screening, resume rendering, application preparation and gated submission all run; the
model-driven tailoring pass runs through the MCP run bridge (see
[AGENT-BRIDGE.md](./AGENT-BRIDGE.md)) but has not been run against a real model yet. Operating procedures are in
[JOBS-OPERATIONS.md](../../JOBS-OPERATIONS.md). Initial settings are disabled/paused with
all review gates enabled. SQLite stores each settings revision; stale saves return 409.

## Install and run

Use Node **22.23.2** (`.nvmrc`; runtime currently accepts 22.23.x). From repo root:

```sh
npm run jobs:setup
npm run jobs:build
npm run jobs:test
npm run jobs:start
```

Open `http://127.0.0.1:7780`. Copy the jobs token from the private
`data/service.json` (at the repository root) into the client connection field. It is
separate from the Switchboard application token. Logs never print it. `JOBS_DIR` overrides the jobs data
location at startup; moving a live database through settings is not supported.
Service bootstrap (`port`, token, exact `allowedOrigins`, plus the optional
`browserExecutablePath` and `allowPrivateImport`) is machine-local and takes effect on
restart. Keep the file private. The server binds loopback; a phone requires a separate
tailnet HTTPS endpoint and its exact origin in `allowedOrigins`. No external endpoint
is provisioned by this scaffold. No applicant data goes into client storage; the
client stores only its connection token.

`browserExecutablePath` points at an already-installed Chrome/Chromium; without it URL
capture is reported unavailable (409) and manual text import still works. It is never
downloaded or started at install time. `allowPrivateImport` defaults to **false** and
refuses loopback/private/link-local targets for both fetching and browser navigation;
only an isolated local fixture should set it true.

`spawnerToken` is the **application** bearer token from the intake daemon’s `taskApplications` configuration, kept only in this private file. It is
needed for the worker to start agent sessions through the host. `POST /api/work/:id/tailor`
creates the first stage, and `GET /api/stages/:id` reads a stage. Without the token, stages wait
until you hand them off. The token is never returned to a client and never enters
settings or exports.

Set the spawner base URL to the Switchboard intake host. Allow the job-finder MCP URL in that application's launch route and configure its resultTools for finalize_resume and submit_edits. The worker stores a task ID with each acknowledged stage session. See [Switchboard intake and recovery](../../SWITCHBOARD-INTAKE.md) for the retry contract and draft rehearsal.

## Package boundary

These packages deliberately are **not root npm workspaces**: npm installs dependencies
of every root workspace by default, which would pull jobs/browser dependencies into
ordinary Switchboard installs and Windows setup. Jobs has its own package-lock.json,
installation, builds and tests; jobs-ui is separately buildable. Root `jobs:*` scripts
are conveniences only. `npm ci`, `npm run build` and `npm test` remain core-only.
There are no imports from host/web source into jobs, or from jobs into host/web.

The standalone client has dashboard lists, a durable review inbox, saved task/agent/
job/application details, decision history, authenticated downloads and data
diagnostics. All current workflow settings can be edited/imported/exported in the
structured JSON editor. Worker/search/submission controls are visibly unavailable.
Machine bootstrap secrets remain private local files, not round-tripped through UI.

In Switchboard Settings, optionally save the Jobs service origin. The core client
stores only that origin and checks `/health`; add the Switchboard UI origin to Jobs'
`allowedOrigins` for cross-origin checks. An online service gets a Jobs link; an offline
one keeps a connection-settings entry without blocking sessions. The Jobs token is
entered in the standalone app, never placed in a link or copied from host settings.

## Dependency decisions

- Storage: built-in `node:sqlite`, verified on Node 22.23.2 / SQLite 3.51.3. This Node
  release labels it experimental; the jobs runtime is constrained to the tested minor
  line rather than assuming all Node 22 releases expose the same API. SQL uses prepared
  statements, transactions, foreign keys and a busy timeout. Schema 6 stores versioned settings, workflow evidence, stage runs and sessions, the stage history and durable attention items; earlier pre-release layouts are refused. The storage
  APIs are implemented; workflow execution remains disabled until its later stages.
- HTTP: Fastify **5.12.4**. Browser/PDF engine: `puppeteer-core` **25.11.0**, chosen for
  both page evidence and HTML-template PDF rendering. It does not install or start a
  browser. A compatible local Chrome/Chromium is explicitly configured when those
  adapters land. The browser revision used in acceptance was Chrome 153.0.8010.36.
- Typescript **5.9.3**, tsx **4.23.13**, Node types **22.18.1**. Exact direct versions
  and a separate lockfile pin dependencies. No Python runtime is installed here.

References: [Node SQLite API](https://nodejs.org/api/sqlite.html),
[Puppeteer PDF API](https://pptr.dev/api/puppeteer.page.pdf). API behavior is verified
against the pinned local runtime, not inferred from the latest Node documentation.

## API and verification

`GET /health` returns only service/version. All `/api/*` routes require the jobs bearer
token. `GET /api/settings` returns `{revision,updatedAt,value}`; `PUT /api/settings`
requires `{expectedRevision,value}` and validates the entire object without coercion
or dropping unknown fields. Errors use `{error:{code,message,fields}}`. No credentials
are returned in settings. `GET /api/status` reports actual capabilities and dispatch
state. Settings/source/integration exports never include secrets.

`GET /api/dashboard` returns up to 100 rows per list. Detail reads are
`/api/jobs/:id`, `/api/applications/:id` and `/api/reviews/:id`. Work items are
`GET /api/work?view=active|history|all` (most recently updated first) and `GET /api/work/:id`
(the stage history, agent stages, what waits on you, reviews, résumés and events). Agent
stages are `GET /api/stages/:id`, plus `POST …/resume`, `…/handoff`, `…/retry` and
`…/cancel`. `GET /api/stats` summarises the stage history. `POST /api/reviews/:id/decision` accepts `expectedVersion`,
`expectedSettingsRevision`, `decision` (`approve`, `deny`, `request_changes`) and
`reason`. Decisions require an open item and unchanged settings. Workflow code alone creates
review items. Approving a résumé puts it to use for its application. Saved decisions and reviewed inputs survive restart.

`GET /api/screenshots/:hash`, `GET /api/resume-texts/:hash` and `GET /api/receipts/:hash` read a stored
screenshot, résumé text or receipt from its database table, check it against its hash and force an inert download.
`GET /api/diagnostics` caches full integrity inspection for 60 seconds and returns
`checkedAt` (UTC ISO) and `cacheTtlMs`. Cache misses still scan synchronously; this is
a repeated-request mitigation, not a background scanner for large stores.

```sh
npm run jobs:typecheck
node packages/jobs/acceptance/scaffold.mjs
# Optional real browser checks, using an already-installed matching browser:
JOBS_BROWSER_EXECUTABLE=/absolute/path/to/chrome node packages/jobs/acceptance/scaffold.mjs
# After building core web into a temporary directory:
WEB_DIST=/absolute/temporary/web-build JOBS_BROWSER_EXECUTABLE=/absolute/path/to/chrome node packages/jobs/acceptance/dashboard.mjs
```

Acceptance uses disposable data/port 17900 and checks auth, independent start/stop,
settings durability and zero calls to a configured network trap. Browser mode checks
mobile viewport, save/reload, invalid input and competing-tab revision conflicts.
Unknown database versions are refused without mutation. Physical phone/Windows tests
are separate; this service intentionally does not support Windows.

## Posting import and capture (step 5)

`GET /api/sources` lists registered adapters (with version and per-action
capabilities), configured sources and capture availability. `PUT /api/sources/:id`
validates and stores a source (`adapterId`, `sourceKey`, `config`, `enabled`); an
unknown adapter is rejected before any work exists, and `enabled` is operator intent —
saving config never silently enables a source. `POST /api/sources/:id/discover` runs one
discovery pass for an enabled source and records the run. Raw responses are
not kept: each posting's parsed fields (including its description HTML) are. A partial/failed scan is stored as
`blocked`/`failed` and closes nothing.

Imports never create an application attempt and never submit anything:

- `POST /api/import/manual` records operator-pasted text as a `partial` snapshot with
  no screenshot and an explicit `manual` provenance note.
- `POST /api/import/url` renders the posting in the configured browser, stores the
  exact text plus a full-page WebP screenshot (stored in the database), and records `complete` only when the text
  is substantive and no `data-capture-incomplete` marker is present. Missing browser →
  409 `browser_unavailable`; refused target → 400 `url_not_permitted`; exhausted
  retries → 503 `capture_failed`.

Dedup is on a canonicalized URL (host lowercased, query sorted, tracking parameters
and fragments stripped, trailing slash removed) and ignores the transport scheme, so a
redirect or the same canonical URL from two sources produces one posting and one
application. Evidence is write-once: `job_snapshots` cannot be updated or deleted, so a
posting that later changes or disappears stays archived. Snapshot text is rendered as
text only; captured markup is never executed.

```sh
# Real-browser import/capture acceptance against a deterministic local fixture site.
# It enables allowPrivateImport for that fixture only; the strict service asserts refusal.
JOBS_BROWSER_EXECUTABLE=/absolute/path/to/chrome node packages/jobs/acceptance/capture.mjs
```

## Discovery scheduling and screening (step 8)

`GET /api/scheduler` reports real scheduling state and recent runs; `POST /api/scheduler/run`
performs one cycle (`{force:true}` is "run now"). A background worker in the service ticks
the same gate, so the manual route can never overlap it. Due is derived from stored run
times and each source's `schedule.intervalMinutes` (default 360), so a restart never
stampedes. A cycle holds the shared scheduler lease, runs due sources one at a time, is
bounded (at most five sources, `requests.maxPostingsPerRun` per source), and records one
source's failure without stalling the others. Paging is checkpointed in
`search_runs.checkpoint_json`, so a cap or rate limit leaves a resumable `blocked` run; a
`Retry-After` from a source is honoured (capped at 30s) rather than inventing a delay.

Screening is deterministic and explainable. A source's `filters`
(`keywords`, `locations`, `remote`) are applied to each newly ingested posting:
`eligible`, `excluded` on a **definite** mismatch, or `needs_review` when the posting does
not state the field — never a mismatch for missing data. Salary is normalized in place and
**currency is never converted** (two currencies, or no currency, is `known:false` with the
raw text kept). Reasons are stored per decision in `screening_decisions`.

`GET /api/screening` lists decisions and counts; `POST /api/jobs/:id/skip` (requires a
reason), `/requeue` and `/screen` are audited operator actions. Notifications are
optional and not implemented.

```sh
node packages/jobs/acceptance/scheduling.mjs
```

## Application preparation (step 9a)

`ApplicationAdapter` is a registry contract like the others (`manual` and a deterministic
`fixture` are registered; `createApplicationAdapter(id, options)`). Capabilities are
explicit and **`submit` is separate** — the fixture reports `submit:false`, so preparation
cannot claim or perform submission. `manual` honestly declares it has no automation.

`PreparationService.prepare()` runs preflight before anything is filled: a complete posting
capture must exist and be fresh, a resume version must be selected and its text must
verify against its hash, and required fields that cannot be filled block as
`unsupported_required_fields` (a partial form is never "ready"). CAPTCHA, forbidden
automation and a manual-only adapter become durable `application-handoff` inbox items
carrying the form URL, answers and resume — never a fill attempt. A successful preview
writes an immutable `application_attempts` draft row with the full manifest and a
`manifestHash`; the idempotency key is derived from the application, evidence, resume,
settings and form, so repeating a preparation reuses the same draft and creates no
duplicate. A `source_policy` revision is created with `submit:false`.

**The answer bank** (`questions.ts`, the `questions` table, the Answers page) answers form
questions once instead of per application. Every field a form asks (except the résumé upload
and hidden fields) is looked up by its wording, answer type and options; a radio group or a
group of checkboxes sharing a name is one question. An answer given for one application by
field name wins over the bank. A question the bank has not seen is added unanswered and counted
in the Answers badge. If a required one is unanswered, preparation stops with an
`unanswered_questions` handoff (not something a lazy pass can approve); once every question it
needs is answered, the application is prepared again by itself, one at a time, while jobs are
enabled and not paused (otherwise continue it from its page). Any change to an answer changes
the preparation key, so a draft filled from an older answer is never reused.

**Scopes and the answering agent** (`answering.ts`, the `scoped_answers` table). Each question has
a scope, and a new one gets it from its wording (`defaultScope`); you can change it on the
Answers page.
- **Everywhere** (the default): one answer for every form, such as a notice period. These are
  always yours to answer.
- **Per company** ("Why do you want to work here?", "Why GitLab?"): one answer per employer,
  kept under the company's name and reused for its other roles.
- **Per application** (a phrase or keyword the posting asks for, "Why this role?", a cover
  letter): answered for one application only.

A required per-company or per-application question without an answer starts an **answer
questions** stage (`question-answerer` persona, `submit_answers` tool). The application waits
with `answering_questions` while it runs.
- **What the agent gets:** the posting, the application's résumé, its questions, and the whole
  form in order with the answers already given. Short text fields show only "(filled in)", so
  contact details are not sent.
- **What it must do:** answer each question or decline it with a reason. It may follow a
  posting's request about what the answers say (start with a phrase), but it must never invent
  a fact.
- **What it returns:** its answers are kept for that company or application and marked as the
  agent's. Its declines, and every scoped question when no agent can start (no persona, another
  stage in flight, the stage cancelled), wait for you on the Answers page under that company or
  application, and count in the badge.
- **After it finishes:** the worker prepares the application again by itself. Questions that
  hold everywhere were never the agent's, and still wait for you as before.

Optional scoped questions go to the agent only along with required ones, and declining one
does not block anything. The agent's answers are in the prepared form, which is reviewed as
the application is.

**Lever** (`src/adapters/lever.ts`): discovery from the public postings API
(`api.lever.co/v0/postings/<site>`, `region: "eu"` for `api.eu.lever.co`), paged 100 at a time
with a resumable cap; applying through the hosted form at `/apply` (a posting URL is turned
into it). The résumé goes in first, so Lever's résumé reader cannot overwrite the answers;
"Current location" takes Lever's own suggestion matching the answer exactly (or the only one
starting with it); the submit is Lever's button, and the receipt is its thank-you page.
**A puzzle at send time** is handed to a person, never worked around. With `browserVisible`,
the session brings the window forward and waits up to 8 minutes (inside the 10-minute send
grace period) for the puzzle to be solved there; `GET /api/challenges` lists sends waiting
right now, the dashboard shows them as a banner, and `application.challenge_waiting` /
`challenge_done` events record it. Solved, the site posts and the send finishes normally;
unsolved with the page never left, it is `challenge_presented` with nothing sent. Headless,
it stops at once.

**Ashby** (`src/adapters/ashby.ts`): discovery from the public job board API
(`api.ashbyhq.com/posting-api/job-board/<board>`, unlisted postings skipped, the published pay
range kept in the description); applying through the hosted form at `/application`. Ashby is a
React app: answers are set the way typing is (the native value setter, then input/change), and
radios, checkboxes and its Yes/No buttons are clicked. Unnamed controls are keyed by their
question's `data-field-path`, the résumé goes to the file field labelled Resume, the place box
takes Ashby's own suggestion, and the confirmation is read in place from the page's text.

**Greenhouse** (`src/adapters/greenhouse.ts`): discovery as before; applying through the hosted
job-boards form. Its dropdowns are React-Select widgets whose options exist only once opened, so
when preparing, the public questions API (`boards-api.greenhouse.io/.../jobs/<id>?questions=true`)
supplies each dropdown's type and options for the answer bank (questions, location and the
voluntary demographic questions); filling types into the widget and picks the matching option.
The confirmation is its `/confirmation` page.

**Breezy** (`src/adapters/breezy.ts`): discovery from each company's positions list
(`<company>.breezy.hr/json?verbose=true`); applying through the hosted form at `/p/<position>/apply`
(an AngularJS page), with questions in `li.question` titled by their `h3`, and Breezy's
button-type submit.

**Teamtailor** (`src/adapters/teamtailor.ts`): discovery from each career site's JSON Feed
(`<site>.teamtailor.com/jobs.json?page=N`, schema.org posting data, read until a page is empty); the
source's board id is the site name, or its own domain for a custom-domain career site. Applying
through the hosted form at `/jobs/<id>-<slug>/applications/new`, read only inside
`#job-application-form` (not the cookie banner); its CV drop zone uploads the file itself when it
is chosen.

**Workable** (`src/adapters/workable.ts`): discovery from each account's public jobs list
(`apply.workable.com/api/v1/widget/accounts/<account>?details=true`, where Workable's documented
`www.workable.com/api/accounts/<account>` redirects); applying through the hosted form at
`/<account>/j/<shortcode>/apply/` (React). Its forms load Cloudflare Turnstile: usually passed
without a puzzle; one that asks for a puzzle comes to you as for any site.

**Personio** (`src/adapters/personio.ts`): discovery from each company's documented XML feed
(`<company>.jobs.personio.de/xml?language=en`; a `.jobs.personio.com` host works too); applying
through the hosted form at `/job/<id>/apply?language=en`. Its forms load Cloudflare Turnstile.

**Recruitee** (`src/adapters/recruitee.ts`): discovery from each company's public offers list
(`<company>.recruitee.com/api/offers/`, published offers only, with requirements and pay); applying
through the hosted form at `/o/<slug>/c/new`, often on the company's own careers domain. Its forms
load hCaptcha. Some companies (bunq) send that address to a careers site of their own, which is
not Recruitee's form.

**Rippling** (`src/adapters/rippling.ts`): discovery from each company's public board
(`api.rippling.com/platform/api/ats/v1/board/<board>/jobs`, one entry per job and location, grouped
into one job), with each job's description from its own endpoint, 25 jobs per discovery page;
applying through the hosted form at `ats.rippling.com/<board>/jobs/<id>/apply`. Its field names are
generated afresh on each load, so fields are keyed by its `data-testid` hooks (the profile's `keys`);
its location box picks the site's suggestion and its searchable dropdowns pick an option. Its forms
load Cloudflare Turnstile. Its voluntary EEO dropdowns are not form controls and are left unanswered.

`POST /api/applications/:id/prepare` with no `adapterId` takes the one the form's address names,
else the adapter of a source the job came from when that source also applies, so a career site on
an employer's own domain still gets its ATS's form adapter.

Every form, whatever the site: a text field no person can see (off-screen, zero-size,
transparent or `aria-hidden`) is a bot trap and is never read or filled; radio and checkbox
options, and a dropdown's options, are offered by the text a person reads, while the site still
receives its own value (so an answer given by field name is that text too); a field inside a
labelled group ("Name *" over "First" and "Last") is asked as "Name: First" and takes the group's
required mark; a widget's own word ("Search", "Select…", "textbox") is never taken as the question;
a dropdown widget the page has already set (a phone country) is not a required question;
question text is what is visible (a hidden "*" does not make a question required, and a
screen-reader "Required" is not part of the question); a hidden input sharing a field's name (Rails'
unticked-box "0") is never mistaken for the field; labels named by `aria-labelledby` are used, without
an icon's fallback text; a pick-only dropdown (a read-only `role=combobox` with its own listbox) is
opened with the keyboard to read its options and closed again, and answered by clicking the option;
a field without a name is keyed by its stable `data-ui` before an id a React form generates afresh;
a cookie dialog covering the form is declined (never accepted) when the form is opened, through
its preferences screen with only the required cookies kept when its first screen has no decline;
a cookie dialog's switches are never questions; a site notice covering the form is closed with its
own close control, and if something still covers the submit control nothing is pressed
(`submit_covered`, nothing sent); and a field
with no label is titled by the heading just before it, its placeholder, or its name as words.

`POST /api/applications/:id/prepare` needs neither `formUrl` (the posting's URL) nor
`adapterId` (picked from that URL's site).

`GET /api/questions`, `POST /api/questions`, `PUT /api/questions/:id/answer` (`{answer}`;
`null` clears it) and `DELETE /api/questions/:id` edit it.

The supervised browser (`browser.ts`) is one owned Chromium with a profile under the jobs
data directory; ownership is proven by `--user-data-dir`, so a recycled PID is dropped
rather than killed, and a reaped orphan is only reported dead once observed. `form.ts`
provides the `FormSession` seam and a real Puppeteer session; `fixture-form` fills a real
form, uploads a named copy of the verified resume, and clicks only the site's own
non-submitting preview control (a `<button>`/`<input>` must be explicitly `type="button"`;
anything that could submit is never pressed while preparing). A send presses an explicitly
marked submit control, or else the submit control of the form that owns the fields — never
a search or newsletter form elsewhere on the page — and reads the confirmation from the page
the click navigated to. Routes: `GET /api/application-adapters`,
`POST /api/applications/:id/prepare`, `GET /api/applications/:id/package`,
`POST /api/applications/:id/resolve`, `POST /api/applications/:id/manual-completion`,
`POST /api/attempts/:id/approve`. Approving binds to one attempt's manifest hash;
preparing different evidence or answers cancels the prior approval. Sending is a separate, gated action: `POST /api/attempts/:id/submit` rechecks every gate
and the *effective* site policy revision at that moment, claims the intent atomically, and
records the site's own outcome (submitted, rejected or `unknown`). An unconfirmable send
becomes `unknown` with an inbox item, and so does any failure after the submit control was
pressed (a navigation, crash or timeout says nothing about what the site received); only a
failure proven to precede the press returns the attempt to `approved`; `POST /api/attempts/:id/reconcile` records the
operator's explicit outcome and never resends. `GET|PUT /api/policies` manages audited
per-site revisions (permit/forbid submission, automatic opt-in, daily cap).

`GET /api/health` reports storage health and every known gap (including "no backup has ever
been recorded"); an interrupted submission is made explicitly unknown and never retried. `GET /api/applications/:id/record` is the complete record and
`POST /api/applications/:id/export` writes a self-contained directory that
`node packages/jobs/dist/data-cli.js reconstruct <dir>` verifies with no database and no
service. `data-cli.js` also has `health`, `export-application` and
`restore <archive> <dir> --read-only`, and a read-only restore refuses every write.

The `jobs-ui` review screen (`Application preparation`) prepares, shows the package
(posting text, screenshot, source link, selected resume and its agent run, the answer set,
filled fields and uploads, what changed since the last review), approves one exact
manifest, resolves a handoff and records a manual completion. Nothing here transmits a
submission; there is deliberately no submission route yet.

```sh
npm run jobs:build
node packages/jobs-ui/build.mjs            # the service serves packages/jobs-ui/dist
node packages/jobs/acceptance/review.mjs   # routes, plus the screen with JOBS_BROWSER_EXECUTABLE
JOBS_BROWSER_EXECUTABLE=<chrome> node packages/jobs/acceptance/forms.mjs
JOBS_BROWSER_EXECUTABLE=<chrome> node packages/jobs/acceptance/submission.mjs
node packages/jobs/acceptance/records.mjs
JOBS_BROWSER_EXECUTABLE=<chrome> node packages/jobs/acceptance/rollout.mjs
```

```sh
node --test --import tsx packages/jobs/test/preparation.test.ts
```

## Career library and resume rendering (step 6)

Resumes are assembled from the operator's own bullets placed into base templates. All
library material is stored as immutable revisions:

- `GET /api/library` returns the latest revision of each profile and template, plus the
  bullets for the latest profile revision, and reports `pdfRendering: false`.
- `PUT /api/library/profile` stores a validated profile (`contact`, `summary`, confirmed
  `facts`, unverified `suggestions`). Facts and suggestions are kept separate; a
  suggestion is never rendered as a fact. Each profile revision owns its bullet set; a
  new revision carries the previous revision's current bullets forward unless the body
  sets `carryBullets: false` (which is how bullets are retired).
- `PUT /api/library/bullets` stores bullet revisions (`bulletId`, `prose`, `tags`,
  optional structured `filters`/`evidence`). Re-submitting a bullet id creates a new
  revision rather than overwriting one.
- `PUT /api/library/template` stores a base template whose sections are `facts`,
  `tags` (the profile's confirmed `skill`/`skills` facts; bullet tags are matching
  metadata and are never printed), or `bullets` with a slot `limit`. `GET /api/library/export` and
  `POST /api/library/import` move the current library (latest profiles and templates and
  each profile's current bullets) between databases and only ever append.
- `POST /api/resumes/render` (`jobSnapshotId`, optional profile/template revision)
  selects bullets deterministically by whole-term tag overlap with the job, fills the template's
  slots, stores the text in `resume_texts` and writes a `resume_versions` row referencing the exact
  snapshot/profile/template revisions. Missing required facts and unfilled slots appear
  in `missing` and as an explicit omissions line. An identical re-render reuses the
  existing version; `GET /api/resumes/:id` reads one back.

**PDF is deliberately deferred.** `/api/status` reports `pdf: false`. Rendering produces structured source plus
exact text only, and the renderer accepts validated data — the model never writes
arbitrary markup. Persona-driven first-pass assembly and full tailoring are step 7.

```sh
node packages/jobs/acceptance/library.mjs
# Optional client check with an installed browser:
JOBS_BROWSER_EXECUTABLE=/absolute/path/to/chrome node packages/jobs/acceptance/library.mjs
```

## Personas and agent invocation (step 7a)

The shared, machine-local persona convention and the jobs-owned invocation/tool contract
are implemented, but **the personas and tools are placeholders**. `GET /api/personas`
reports the configured directory (`personaDirectory` in settings, default
`~/.switchboard/personas`), each persona's agent/model/tools/skills, per-persona errors,
and the scoped tool catalogue. A malformed persona is reported
without taking the list or the service down. This route never spawns an agent.

**Read [PERSONAS.md](PERSONAS.md) for exactly what must be replaced or built for a real
run**: real persona prose and a verified model id per machine. The tools reach the agent
through the MCP run bridge ([AGENT-BRIDGE.md](AGENT-BRIDGE.md)), which enforces them on
the server; the spawner must still be able to configure MCP for its harness.
Placeholders ship in `packages/jobs/personas/` (`resume-assembler`, `resume-editor`,
`question-answerer`); the live copies are machine-local under `~/.switchboard/personas/`
and are never fleet-synced. Without a `question-answerer` there, per-company and
per-application questions come straight to you.

`src/worker.ts` is the service's single background worker. It holds the scheduler lease,
runs discovery on its interval, and on every tick asks the stage engine (`src/stages.ts`) to
start sessions for pending stages, up to `spawner.maxConcurrent`. Nothing is waited on or
polled. A stage finishes when its agent's submit tool succeeds, so a service restart loses
nothing and recovers nothing. Each stage is one row in `stage_runs` with a snapshot of its
persona and inputs. Each attempt at it is a disposable session with its own token. The
lifecycle, resume after a crash or an exhausted agent, review policies and the stage
history are described in [AGENT-BRIDGE.md](AGENT-BRIDGE.md).

Results are validated against the stage's exact snapshot, profile and template revisions
(`src/agent-result.ts` and `checkResult` in `src/stages.ts`):
- the heading, facts and skills must be what the profile renders;
- every bullet line must be the stored prose of a selected revision;
- the edit stage may change bullet prose only through a declared edit whose `before` is the
  assembled line;
- the saved version is rebuilt from stored data, never from the model's copy.

```sh
node packages/jobs/acceptance/personas.mjs
```

## Adapter contracts and swapping providers

Every external dependency is an interface plus a registry factory. Implementations are
injected; business/workflow code never branches on a provider, and the host daemon is a
black box behind one contract.

| Contract | Registry | Selected by |
|---|---|---|
| `AgentSpawner` (`src/adapters/spawner.ts`) | `registerSpawnerProvider` / `createSpawner` | `settings.spawner.provider` |
| `JobSourceAdapter` (`src/adapters/source.ts`) | `registerSourceAdapter` / `createSourceAdapter` | a source's `adapterId` |
| `ApplicationAdapter` (`src/adapters/application.ts`) | `registerApplicationAdapter` / `createApplicationAdapter` | `adapterId`, else the form URL's site (`applicationAdapterForUrl`) |
| `NotificationTransport` | — | planned |

`GET /api/sources` lists source adapters.
Unknown provider ids are rejected when settings are saved
(`error.code: "unknown_provider"`), never silently ignored. Provider config is validated
before any work is scheduled, and secrets stay in private machine-local files, never in
settings, exports or responses.

### Add a different agent-spawning service (e.g. not Switchboard)

1. Implement `AgentSpawner` in one file: `provider`, `create` (start a session from the
   generic request and return its id) and `stop`. No status or listing is needed.
2. Call `registerSpawnerProvider("<id>", options => new YourSpawner(options))`.
3. Set `spawner.provider` to `<id>` in settings.

### Add an ATS (applicant tracking system)

One file under `src/adapters/`, like `lever.ts` or `ashby.ts`: a `SourceAdapter` over the ATS's
public job list, and a `BrowserFormAdapter` with the site's `SiteProfile` (`question` containers
and labels, `choiceButtons`, a `combobox` widget, `autocomplete` fields, its `submit` control,
its `confirmation` URL, element or text, the `form` to read when the page holds other controls, and
`keys`, attributes to key fields by when the site's names change on each load) and, if the page cannot say, a `describe` step that
completes the questions from the site's API, registered with
a URL rule so its postings pick it. Import it from `services.ts`. The generic reader handles
the rest: radio and checkbox groups, ✱/`*` required markers, files before fields, and challenge
detection (an invisible reCAPTCHA/hCaptcha/Turnstile is noted in `challenge`; only a visible
one blocks, and a puzzle after the submit press is `challenge_presented` with nothing sent).
Add an acceptance script with a local page laid out like the site's form, on
`acceptance/ats-support.mjs` (see `acceptance/ashby.mjs`), and read one live form with
`inspect` only, never filling it. Fields are keyed by name, else id, else the question
container's `data-field-path`.

That is the whole change. `src/stages.ts`, the API routes and the workflow need no edits,
and the same works in reverse: Switchboard does not import jobs, and jobs imports no host
source. If a different agent-spawning app replaced Switchboard tomorrow, the diff is one
adapter file.

## Local data operations

Use the same Node 22 runtime and `JOBS_DIR` as the service:

```sh
node packages/jobs/dist/data-cli.js inspect
node packages/jobs/dist/data-cli.js backup /absolute/new/archive-directory
node packages/jobs/dist/data-cli.js restore /absolute/archive-directory /absolute/new/data-directory
node packages/jobs/scripts/document-schema.mjs # regenerate column reference after jobs:build
```

Inspection reports SQLite/FK errors and any stored screenshot, résumé text or receipt that no
longer matches its hash; errors return a nonzero exit status. It never cleans
up evidence automatically. Inspection/backup require an existing current-schema database and
do not generate credentials or migrate old data. Normal service startup performs tested
migrations. Backups can run while the service is open; do not copy a live SQLite file
alone. Restore verifies the database against its hash and starts disabled/paused with pending work blocked or
unknown until explicit reconciliation. Credentials are excluded; never start both copies
as active schedulers against the same agents.

[DATABASE.md](DATABASE.md) documents every column, SQL constraint, JSON boundary,
relationship, publication order, task fence and recovery rule. Storage tests include
actual killed subprocesses and competing independent SQLite connections. No crawling,
model invocation or application delivery is enabled by this storage stage.
