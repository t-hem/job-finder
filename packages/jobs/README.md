# Jobs service

How the job-finder service works inside: its API, workflow, adapters and storage. Installing
and running it is in [JOBS-OPERATIONS.md](../../JOBS-OPERATIONS.md); the agent stages are in
[AGENT-BRIDGE.md](./AGENT-BRIDGE.md) and [STAGE-PROMPTS.md](./STAGE-PROMPTS.md); every table is
in [DATABASE.md](./DATABASE.md).

Linux-only. Discovery, evidence capture, screening, résumé assembly and editing by agents,
question answering, application preparation and gated submission all run. Initial settings
are disabled and paused, in draft mode. SQLite stores each settings revision; stale saves
return 409.

## Install and run

Use Node **22.23.2** (`.nvmrc`; the runtime accepts 22.23.x). From the repository root:

```sh
npm run jobs:setup
npm run build
npm test
npm start            # or the systemd unit in deploy/
```

Open `http://127.0.0.1:7780`, or its `tailscale serve` address. There is no login: every
route checks the request's `Host` (loopback names, or a name in `allowedHosts` carrying a
Tailscale login), see `checkAccess` in `src/server.ts`. `JOBS_DIR` overrides the data
location at startup. Service bootstrap (`service.json`: `port`, the private `token`,
`allowedHosts`, `tailscaleLogins`, `allowedOrigins`, `spawnerToken`, `browserExecutablePath`,
`browserVisible`, `allowPrivateImport`, `openRouterKey`) is machine-local and takes effect on restart; the keys
are described in the operations runbook.

`browserExecutablePath` points at an installed Chrome; without it URL capture reports
unavailable (409) and manual text import still works. Chrome runs with its own sandbox.
`allowPrivateImport` defaults to **false** and refuses loopback/private/link-local targets
for fetching and for everything the browser loads; only an isolated local fixture sets it
true. The HTTP client connects with the DNS answer it checked; Chrome is pointed at a small
proxy inside the service (loopback only) that does the same for every browser connection,
WebSockets included, so a hostile name server cannot answer public to a check and private to
Chrome.

`spawnerToken` is Switchboard's shared intake key. The worker needs it to start agent
sessions; without it, stages wait until you hand them off. It is never returned to a client
and never enters settings or exports. `POST /api/work/:id/tailor` creates the first stage
and `GET /api/stages/:id` reads one. The Switchboard request/response contract and recovery
are in [SWITCHBOARD-INTAKE.md](../../SWITCHBOARD-INTAKE.md).

`packages/jobs` and `packages/jobs-ui` are separate packages, not npm workspaces: jobs has its
own lockfile, build and tests; jobs-ui has no dependencies. Root `jobs:*` scripts are
conveniences.

## Dependency decisions

- Storage: built-in `node:sqlite`, verified on Node 22.23.2 / SQLite 3.51.3. This Node
  release labels it experimental; the jobs runtime is constrained to the tested minor
  line rather than assuming all Node 22 releases expose the same API. SQL uses prepared
  statements, transactions, foreign keys and a busy timeout. The schema is version 22;
  older versions from 9 on are upgraded in place at startup, earlier ones are refused.
- HTTP: Fastify **5.12.4**. Outbound HTTP uses `node:http`/`node:https` directly
  (`src/net.ts`) so each connection uses the DNS answer it checked. Browser: `puppeteer-core`
  **25.11.0** drives an installed Chrome; it never downloads one.
- Typescript **5.9.3**, tsx **4.23.13**, Node types **22.18.1**. Exact direct versions
  and a separate lockfile pin dependencies. No Python runtime is installed here.

References: [Node SQLite API](https://nodejs.org/api/sqlite.html). API behavior is verified
against the pinned local runtime, not inferred from the latest Node documentation.

## API

`GET /health` returns only service/version. `GET /api/settings` returns `{revision,updatedAt,value}`; `PUT /api/settings`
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

## Posting import and capture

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
application.

**One job under several addresses** (`src/matching.ts`). Every address a posting is seen at is
read for **posting keys**: the id an ATS gives one posting, which appears in its board page, its
apply page, an embed on the employer's site (`?gh_jid=`, `?ashby_jid=`) and regional hosts
(`greenhouse:<id>`, `lever:<uuid>`, `ashby:<uuid>`, `workable:<shortcode>`,
`smartrecruiters:<id>`, `rippling:<uuid>`, `teksystems:<JP-id>`, `apex:<id>`; Breezy, Teamtailor, Personio and Recruitee ids are
per site, so the site is part of the key). A new address with a known key joins that job:
one job, one application. Without one, a new job with another's company and title (normalised:
"Acme, Inc." is "Acme", "(Remote)" is dropped), near-identical text (60% of word trigrams
shared, or no text to compare) and compatible locations (the same title in Berlin and in Toronto
is two openings) is recorded in `job_matches` as a **possible duplicate**: never merged on a
guess. Its application shows it under "waiting on you" with **Same job** (it is skipped,
pointing at the other) and **Different jobs**; a lazy pass never decides it, and until it is
decided the send gate refuses (`possible_duplicate`; `duplicate_job` once decided the same).
`POST /api/work/:id/duplicates/:matchId` (`{same}`) records the decision.

Evidence is write-once: `job_snapshots` cannot be updated or deleted, so a
posting that later changes or disappears stays archived. Snapshot text is rendered as
text only; captured markup is never executed.

```sh
# Real-browser import/capture acceptance against a deterministic local fixture site.
# It enables allowPrivateImport for that fixture only; the strict service asserts refusal.
JOBS_BROWSER_EXECUTABLE=/absolute/path/to/chrome node packages/jobs/acceptance/capture.mjs
```

## Discovery scheduling and screening

`GET /api/scheduler` reports real scheduling state and recent runs; `POST /api/scheduler/run`
performs one cycle (`{force:true}` is "run now"). A background worker in the service ticks
the same gate, so the manual route can never overlap it. Due is derived from stored run
times and each source's `schedule.intervalMinutes` (default 360), so a restart never
stampedes. A cycle holds the shared scheduler lease, runs due sources one at a time, is
bounded (at most five sources, `requests.maxPostingsPerRun` per source), and records one
source's failure without stalling the others. Paging is checkpointed in
`search_runs.checkpoint_json`, so a cap or rate limit leaves a resumable `blocked` run, and a
run a crash left `running` is closed as `interrupted` (also resumable) the next time its source
runs; a
`Retry-After` from a source is honoured (capped at 30s) rather than inventing a delay.

Screening is deterministic and explainable. A source's `filters` are applied to each newly
ingested posting: `titleKeywords` (one must be in the title, so a description's boilerplate
cannot let a role in), `excludeTitleKeywords` (any in the title excludes it), `keywords` (one
in the title or description), `locations` and `remote`. The result is
`eligible`, `excluded` on a **definite** mismatch, or `needs_review` when the posting does
not state the field — never a mismatch for missing data. Salary is normalized in place and
**currency is never converted** (two currencies, or no currency, is `known:false` with the
raw text kept). Reasons are stored per decision in `screening_decisions`.

`remote: true` is decided by the location; the description counts only when it says the role
itself is remote ("this role is remote", "remote within the US"), never for a passing "remote
sensing", and is a review case when no location is stated. Ashby and Lever state remoteness
and country apart from the place text; their adapters add them to it ("San Francisco, Remote,
United States"), and a source listing a job again updates that job's place. A whole board in
one response (Greenhouse with content, Ashby, Lever) may be up to 128 MB.

`POST /api/sources/:id/rescreen` applies a source's current filters to what it already found
(to its listed text when nothing was captured); only the filter's own verdicts are redone, so
a job you skipped stays skipped. The Sources page edits a source's filters and schedule and
can save and re-screen in one step.

**Priority and the per-company limit.** Each eligible job is ranked (`src/priority.ts`):
Pega first (title or posting mentions Pega, PRPC, CSSA or CLSA), then Python, Java, SQL or
databases, then the rest; within each, junior, mid and senior titles ahead of staff and
principal ones ("Member of Technical Staff" is a plain title; a Pega system architect title
is the role, not a seniority step). Per company only the best `perCompany` (default 3) stay
queued as `screened`; a staffing firm (a company found through a staffing source, such as
TEKsystems or Apex, which post for many clients) has its own `perStaffingFirm` (default 25).
Work already under way or sent counts against the limit. The rest are
`held` and move up when one ahead is skipped, rejected or cancelled. The ranking runs after
discovery, re-screening, skips and settings saves, and each worker discovery cycle;
`POST /api/priority/rebalance` runs it now. `GET /api/work?view=held` lists what is held.
**Contract and temporary work** (`src/employment.ts`) is labelled, not ranked: from the board's
employment type when it gives one (Contract, Contractor, Temporary, Contract to Hire), else from
the posting's own words about the role ("12-month contract", "contract-to-hire", "C2H", "W2
only", "temporary assignment", "Duration: 6 months", a title marked "(Contract)"). "Contract" in
other senses (contract management, smart contracts, government contracts) is not read as one.
The label (`priority.employment`, with the reason) is shown in the applications list.
A source's `excludeTitleUnless` (`{keywords, unlessMentioned}`) excludes titles like
"architect" unless the posting mentions, say, Pega. A Pega title outranks a passing mention of Pega in
the description. Stored priorities carry a version, and are worked out again when the scoring
changes.

A source's `countries` (`["US", "CA"]`) keeps jobs in those countries, read from the
location by `src/countries.ts`: country names, US states and Canadian provinces (by name, or
by an uppercase code after a comma, so "or" is never Oregon) and larger cities. A place that
names only an arrangement ("Remote", "Hybrid") is a review case; a recognisably foreign one is
a mismatch. Greenhouse postings whose place is only "Hybrid" or "Distributed" get their
offices added to it.

`GET /api/screening` lists decisions and counts; `POST /api/jobs/:id/skip` (requires a
reason), `/requeue` and `/screen` are audited operator actions.

```sh
node packages/jobs/acceptance/scheduling.mjs
```

## Board finder

Sources are one company board each, so coverage grows with the boards you add. The board finder
(`src/board-finder.ts`, `src/boards.ts`, routes in `src/board-finder-api.ts`) finds boards on the
sites the source adapters already read and proposes them; it never enables a source and never
applies anywhere.

- **Recognising a board.** `boardFromUrl()` maps any address on a board (its board page, a
  posting, an apply page, an embed's `for=`) to `{adapterId, boardId, region}` in the form that
  adapter's `boardId` expects: Greenhouse, Lever (global and EU), Ashby, Workable, Rippling,
  SmartRecruiters, Breezy, Teamtailor, Recruitee and Personio. Vendor subdomains (`www`, `app`,
  `api`…) and the EU Greenhouse host (its adapter reads the global API) are not boards.
- **Harvesters** (`registerHarvester`), each read one request at a time:
  - `hn`: the newest "Ask HN: Who is hiring?" threads (`threads`, default 1, at most 6) through
    HN's public search API (`hn.algolia.com/api/v1`). Each top-level comment is one company's
    post; the text before its first `|` is kept as the company name.
  - `commoncrawl`: Common Crawl's public URL index for each ATS host (`hosts` to pick some),
    `pagesPerHost` pages per run (default 1, at most 5). The checkpoint carries on from the next
    page, so repeated runs walk the whole index; a new crawl starts again from page 0.
- **Candidates** (`board_candidates`): one row per board (`adapter:region:board`, case-folded).
  A board you already have as a source is counted and skipped. A board seen again keeps its
  state, so a dismissed board is never proposed again; its sightings (up to 10) grow.
- **Checking** (`POST /api/board-finder/check`, 20 at a time by default): the board's own
  adapter reads one page (at most 200 postings). It records how many postings the board lists,
  how many your filters keep (those of your newest enabled source with filters), and sample
  titles. A board the adapter says does not exist is `invalid`; a temporary failure stays
  `found` for the next check.
- **Adding** (`POST /api/board-finder/add` with `ids`): each checked board becomes a source
  named `<board>-<adapter>`, **switched off** unless `enabled: true` is sent. Its filters,
  schedule, request limits and countries come from `templateSourceId`, else your newest enabled
  source of the same adapter, else your newest enabled source. `POST /api/board-finder/dismiss`
  sets boards aside for good.
- `GET /api/board-finder?state=checked` lists candidates (most kept by your filters first), the
  counts by state and recent runs. The Sources page has a Board finder section for all of this.

A SmartRecruiters board is marked "no form adapter": its applications use the manual handoff.

## Application preparation, answers and sending

`ApplicationAdapter` is a registry contract like the others (`manual`, a deterministic
`fixture`, and one per supported ATS below; `createApplicationAdapter(id, options)`). Capabilities are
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

**Filling the bank from itself** (`answer-match.ts`, `answer-suggest.ts`). A new question that
holds everywhere is first answered from the bank's answers to the same question asked in other
words ("Phone Number" from "Phone", Ashby's EEOC "Gender" from Greenhouse's): both wordings name
the same concept, and a choice question takes the answer only when exactly one of its options is
it. That answer is used at once and marked "Filled from #ids". What is left goes to the model
(`deepseek/deepseek-v4.1-flash` through OpenRouter, with `openRouterKey`) in batches of 25, with
every answer that holds everywhere, asking for a fixed JSON shape: per question an answer and
the questions it came from, or "unsure". An answer outside the question's options, or one the
model says came from nothing, is dropped. The rest wait at the top of the Answers page,
filled in and marked "Auto-filled by the model", until you Save (recorded as the model's,
saved by you) or Clear them; they are never sent before that. "Lazy approve" saves every waiting
suggestion at once, unchecked, each marked "Lazy approved": it fills forms like any answer, but
is never a reference for answering other questions (neither offered to the model nor copied by
the same-question match), so a misreading cannot spread. Saving a lazy approved answer yourself
makes it yours, and a reference. Each question is offered once; "Ask the model again" offers the
unanswered ones again. Requests and replies are kept in `answer_suggestion_runs`.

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
questions** stage (`stage-prompts/answer`, `submit_answers` tool). The application waits
with `answering_questions` while it runs.
- **What the agent gets:** the posting, the application's résumé, its questions, and the whole
  form in order with the answers already given. Short text fields show only "(filled in)", so
  contact details are not sent.
- **What it must do:** answer each question or decline it with a reason. It may follow a
  posting's request about what the answers say (start with a phrase), but it must never invent
  a fact.
- **What it returns:** its answers are kept for that company or application and marked as the
  agent's. Its declines, and every scoped question when no agent can start (no spawner, another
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

**Greenhouse** (`src/adapters/greenhouse.ts`): discovery from the public board API
(`boards-api.greenhouse.io/v1/boards/<board>/jobs?content=true`); applying through the hosted
job-boards form. A posting whose page is the company's own careers site (`?gh_jid=`, with the
form in a frame behind the site's cookie banner) is prepared from the board's embed form
(`job-boards.greenhouse.io/embed/job_app?for=<board>&token=<id>`) instead. Its dropdowns are
React-Select widgets whose options exist only once opened, so when preparing, the public
questions API (`boards-api.greenhouse.io/.../jobs/<id>?questions=true`) supplies each dropdown's
type and options for the answer bank (questions, location and the voluntary demographic
questions); filling types into the widget and picks the matching option. When its bot check is
unsure, Greenhouse emails an 8-character code after the submit press and posts the form only
with it: the send waits (`GET /api/challenges` lists those waiting under `codes`; the dashboard
asks you for it and `POST /api/applications/:id/email-code` enters it),
reading the code inbox (`data/email-inbox.json`) meanwhile if there is one. A required answer
it finds missing (`.helper-text--error`) means its form was never posted: nothing was sent. The
confirmation is its `/confirmation` page.

**Breezy** (`src/adapters/breezy.ts`): discovery from each company's positions list
(`<company>.breezy.hr/json?verbose=true`); applying through the hosted form at `/p/<position>/apply`
(an AngularJS page, or the newer one-page React form with the same markup), with questions in
`li.question` titled by their `h3`; the submit is the multi-step form's `apply()` button or the
React form's own submit button, never a consent button.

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

**Staffing firms** (`src/adapters/staffing.ts`, adapter `staffing`, `boardId` `teksystems` or
`apex`): discovery only, from each firm's own career site. The sitemap lists every posting with its
title in the address, so titles the source's title filters refuse are never fetched, and a posting
already stored from the source is reused rather than fetched again (`SourceContext.known`).
TEKsystems (a Phenom site) states each job in its page script (`phApp.ddo`), else as schema.org
JobPosting data; Apex in a labelled details panel (employee type, location, date, pay). Both apply
through their own application sites, so their postings use the manual handoff. Insight Global and
Hays render postings in the browser only and are not read.

**SmartRecruiters** (`src/adapters/smartrecruiters.ts`): discovery only, from each company's public
postings (`api.smartrecruiters.com/v1/companies/<company>/postings`, 25 per page), with each
posting's job ad from its own endpoint. An unknown company and one with no openings both list
nothing; the company's career page tells them apart. There is no form adapter (shadow-DOM web
components, a second page of screening questions, DataDome), so its postings use the manual
handoff.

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
the switches in a cookie or consent manager (OneTrust, Cookiebot, TrustArc and the like) are
never questions; a type-ahead field (a place, a school) is typed up to three times before it
is reported as having no matching suggestion (`autocomplete_no_match`); a site notice covering the form is closed with its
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
and the *effective* site policy revision at that moment (including that the posting capture's
text and screenshot are the approved ones and the stored screenshot still matches its hash),
claims the intent atomically, and
records the site's own outcome (submitted, rejected or `unknown`). An unconfirmable send
becomes `unknown` with an inbox item, and so does any failure after the submit control was
pressed (a navigation, crash or timeout says nothing about what the site received); only a
failure proven to precede the press, or the site's own field errors on a page still unposted
(`form_invalid`, naming the fields), returns the attempt to `approved`; `POST /api/attempts/:id/reconcile` records the
operator's explicit outcome and never resends. `GET|PUT /api/policies` manages audited
per-site revisions (permit/forbid submission, automatic opt-in, daily cap).

`GET /api/health` reports storage health and every known gap (including "no backup has ever
been recorded"); an interrupted submission is made explicitly unknown and never retried. `GET /api/applications/:id/record` is the complete record and
`POST /api/applications/:id/export` writes a self-contained directory under `data/exports`
(an optional `directory` names a folder there; a path outside it is refused) that
`node packages/jobs/dist/data-cli.js reconstruct <dir>` verifies with no database and no
service. `data-cli.js` also has `health`, `export-application` and
`restore <archive> <dir> --read-only`, and a read-only restore refuses every write.

The `jobs-ui` review screen (`Application preparation`) prepares, shows the package
(posting text, screenshot, source link, selected resume and its agent run, the answer set,
filled fields and uploads, what changed since the last review), approves one exact
manifest, resolves a handoff and records a manual completion. Sending is the separate
`POST /api/attempts/:id/submit` above.

Acceptance: `review`, `forms`, `submission`, `records`, `rollout` and one script per ATS
([TESTING.md](../../TESTING.md)).

## Career library and résumé rendering

Resumes are assembled from the operator's own bullets placed into base templates. All
library material is stored as immutable revisions.

The place to edit it is `career-library.json` in the data directory (beside `jobs.sqlite`,
so never in the repository): `schemaVersion: 1`, `profiles` (`profileId`, `data`), `bullets`
(`bulletId`, `prose`, `tags`, `filters`, `evidence`, and `profileId` when there is more than
one profile) and `templates` (`templateId`, `data`), with no ids, revisions or timestamps.
An export with ids is read as well. The service writes the file when there is none, reads it
at start (what it says wins) and watches it: whatever differs becomes new revisions (a changed
bullet a new bullet revision; a changed profile, or a bullet left out, a new profile revision
holding the file's whole bullet set; a changed template a new template revision). A file that
is not valid JSON or does not validate changes nothing; `GET /api/library` reports it under
`file`, and `POST /api/library/file/sync` re-reads it at once. Edits made through the API
below are written back to the file. A confirmed `project_summary:<project>` fact is printed on
the line under that project's header.

**Professional experience.** A profile's optional `experience` lists each engagement once:
`{id, employer, location, matches, positions: [{title, start, end}], context}` (dates
`YYYY-MM`, no `end` for a current role; `id` defaults to a slug of the employer; a legacy `note`
is read as `context`). A contract that became employment is two positions under one engagement,
with the verified context saying so; the employer-of-record timeline stays an `employment` fact.
An employment bullet names its engagement in `filters.engagement`; without it, `matches` (the
names its bullets use, such as the staffing firm) links it by employer name. A bullets section
with `"layout": "experience"` prints every engagement, newest first by its latest position, its
positions newest first, its context once, then the bullets chosen for it in the order chosen.
An engagement with no bullet keeps its heading and positions. The Library page warns about an
employment bullet that names no listed engagement, matches several, or is linked by name only.

**Independent engineering projects.** A profile's optional `projects` lists
`{id, name, summary, technologies, link, status}` (an `https` link; `status` such as "in
development"). A section with `"layout": "projects"` prints each project that has a chosen
bullet, most relevant first (ties by first appearance), with its link, summary (or confirmed
`project_summary:` fact) and technologies; a project with no bullet is left out, and an empty
section is not printed. Project bullets never appear under Professional Experience.

**Bullet budget.** A template's `bulletBudget` is one ceiling shared by its bullet sections (a
section's `limit` defaults to it). With layout sections, a bullet's source decides its section:
the assemble agent's `select_bullet` needs no section id, `find_bullets` reports each bullet's
section and the bullets remaining, and the order bullets are selected in is the order printed
through preview, edit and PDF. Limits are ceilings: no filler, and unused slots are not
reported. Automatic assembly ranks all eligible bullets once and routes them within the budget.
The edit pass may reword bullets only; it cannot move, add or remove them or touch context.
Section order is the template's (for example projects first on AI résumés).

- `GET /api/library` returns the latest revision of each profile and template (with its
  target), the latest profile's bullets with their source and, per target, whether each may be
  used and why not, a summary of usable and held-back counts, and `pdfRendering: false`.
- `PUT /api/library/profile` stores a validated profile (`contact`, `summary`, confirmed
  `facts`, unverified `suggestions`). Only facts marked `verified: true` are printed;
  a suggestion never is. Each profile revision owns its bullet set; a
  new revision carries the previous revision's current bullets forward (with their evidence) unless the body
  sets `carryBullets: false` (which is how bullets are retired).
- `PUT /api/library/bullets` stores bullet revisions (`bulletId`, `prose`, `tags`,
  `filters`, `evidence`). Re-submitting a bullet id creates a new revision rather than
  overwriting one. `filters` carries eligibility: `kind` (`employment` with an `employer`, or
  `project` with a `project`), `role`, `startDate`/`endDate` (YYYY-MM or null), `targets`
  (which kinds of résumé may use it) and `interviewReadiness` (`ready`, `needs-refresh`,
  `background-only`, `excluded`). Malformed metadata is refused; missing metadata is kept,
  but the bullet is held back until classified. `evidence` (`source`, `details`,
  `approximateMetrics`) is for review and the agents, never printed.
  `POST /api/library/bullets/eligibility` changes one bullet's readiness or targets as a new
  revision (the dashboard's Library page does this).
- `PUT /api/library/template` stores a base template whose sections are `facts`,
  `tags` (the profile's confirmed `skill`/`skills` facts; bullet tags are matching
  metadata and are never printed), or `bullets` with a slot `limit` (a maximum, never
  filled with weak matches). A template's `target` (pega, software, ai…) says which bullets
  it may use; without one it is read from its facts keys (`summary_ai`, `skills_ai` → `ai`).
  `GET /api/library/export` and `POST /api/library/import` (`{payload}`) move the current
  library between databases, only ever append, and import all or nothing; the import
  returns a summary (per target, usable and held-back bullets; warnings).
- `POST /api/resumes/render` (`jobSnapshotId`, optional profile/template revision)
  selects eligible bullets deterministically by whole-term tag overlap with the job, fills the
  template's slots, stores the text in `resume_texts` and writes a `resume_versions` row
  referencing the exact snapshot/profile/template revisions. Missing required facts and
  unfilled slots appear in `missing`, for you; they are never printed in the résumé. An
  identical re-render reuses the existing version; `GET /api/resumes/:id` reads one back.
- `POST /api/resumes/:id/revert` (`{bulletIds}`) puts rewritten bullets back to approved
  prose as a new version, which takes the old one's place in review.

**Eligibility** (`src/eligibility.ts`) is one policy applied everywhere a bullet can reach a
résumé: the renderer, the assembly tools (`find_bullets` offers only eligible bullets,
`select_bullet` refuses others by id), result validation, résumé approval and the send gate.
A bullet is usable for a target only when it is `ready`, lists the target, and has a valid
source. If you later withdraw a bullet (or clear it from the target), a résumé built from it
keeps its history but cannot be approved, selected or sent (`resume_withdrawn`); tailor again.

**Grouping.** Bullet sections are grouped under their employer or project, with a header from
the source data (name, role, known dates: "Initech — Software Engineer | Sep
2021–Apr 2024"). Employment is newest first, projects by relevance, and whichever kind is
more relevant to the posting leads. A leading "Source —" label is dropped under its header;
the stored prose is unchanged. Each line maps to its bullet revision (`items`), so edits,
review and replay never depend on matching text. Projects without dates show none.

**Target.** `GET /api/work/:id/targets` recommends a kind of résumé for the posting (how much
of each target's usable material it touches, and which of that target's confirmed skills it
names, and when the call is close). `POST /api/work/:id/tailor` needs `{target}` or a
`templateRevisionId`: there is no silent default. The choice and its reason are pinned to the
stage chain and shown in review.

Rendering produces structured source plus exact text, and the renderer accepts validated data —
the model never writes arbitrary markup. The agent stages below choose and edit bullets; this
renderer builds the text.

**PDF résumés** (`src/resume-pdf.ts`). What a site receives is a one-page-style PDF laid out from
the structured résumé (name and contact, ruled section headings, entries with dates on the right,
bullets grouped under each employer or project), printed by a short-lived headless Chrome with
scripts and network off, and named `First-Last-Resume.pdf`. It is made once per résumé text and
layout version and kept in `resume_files` (keyed by the SHA-256 of its bytes); the draft's
manifest records it as `resumeFile`, and the send uploads those exact bytes. Without a configured
browser the plain text is uploaded, as before. `GET /api/resumes/:id/pdf` shows it (the "View PDF"
link on an application), and `/api/status` reports `pdf: true` when a browser is configured.
Each engagement's or project's heading, positions, context and first bullet are kept on one page, and a section heading is kept with what follows it;
the rest of its bullets may continue on the next. Changing the layout bumps `RESUME_LAYOUT`
(now `pdf-5`), so a new PDF is made rather than an older cached one reused.

**Filled forms.** Preparing keeps screenshots of the filled page, top to bottom, and where each
answer came from; the approval card shows them with every question and answer. An answer can
reveal another question (Greenhouse asks for race once "Hispanic/Latino" is "No"), so after
filling, the page is read again: new questions are answered from the answer bank (with the
site's own choices for them), and a required one without an answer stops the fill. It then waits
on the Answers page like any other question, its screenshots kept with it, and is filled again
by itself once answered. Sending reads the page again the same way and fills revealed questions
from the approved answers, or sends nothing. Every fill is listed on the application, newest
first: waiting for approval, approved, sent, replaced, or stopped for a new question.

## Stage prompts and agent stages

Each agent stage runs from its **stage prompt**: `packages/jobs/stage-prompts/<stage>/prompt.md`
(`assemble`, `edit`, `answer`), which names the harness, model, allowed tools and skills, plus
the prompt. The service reads that folder directly; there is no setting and nothing to
install. `GET /api/stage-prompts` lists them with their harness, model, tools and skills,
any that fail to load, and the tool catalogue. A malformed prompt is reported without taking
the list or the service down. This route never spawns an agent.

[STAGE-PROMPTS.md](STAGE-PROMPTS.md) describes the format. The tools reach the agent through
the MCP run bridge ([AGENT-BRIDGE.md](AGENT-BRIDGE.md)), which enforces them on the server;
Switchboard passes the bridge's address and the session's token to the harness.

`src/worker.ts` is the service's single background worker. It holds the scheduler lease,
runs discovery on its interval, and on every tick asks the stage engine (`src/stages.ts`) to
start sessions for pending stages, up to `spawner.maxConcurrent`. Nothing waits on an agent:
the only question asked about one is Switchboard's receipt for a run that has gone quiet (to
replace a stalled or closed agent). A stage finishes when its agent's submit tool succeeds, so
a service restart loses nothing and recovers nothing. Each stage is one row in `stage_runs` with a snapshot of its
prompt and inputs. Each attempt at it is a disposable session with its own token. The
lifecycle, resume after a crash or an exhausted agent, review policies and the stage
history are described in [AGENT-BRIDGE.md](AGENT-BRIDGE.md).

Results are validated against the stage's exact snapshot, profile and template revisions
(`src/agent-result.ts` and `checkResult` in `src/stages.ts`):
- the heading, facts and skills must be what the profile renders;
- every bullet line must be the stored prose of a selected revision;
- every selected bullet must be eligible for the pinned target, and used once;
- the edit stage may change bullet prose only through a declared edit whose `before` is the
  assembled line, and each rewrite is checked against its approved prose (`src/claims.ts`):
  changed or added figures, a dropped qualifier ("approximately", "typical", "up to") or a
  changed source label are refused; new named terms, more ownership ("led", "architected"),
  a raised status ("production", "launched") or a new title are flagged for your review;
- under an automatic résumé review, rewrites are set aside and the assembled résumé (approved
  prose only) is used: unreviewed rewrites never go out unattended. A lazy pass takes the
  rewrites, flagged ones included, unless you chose to keep a bullet's approved wording; it is
  recorded as a lazy pass;
- the saved version is rebuilt from stored data, never from the model's copy.

## Adapter contracts and swapping providers

Every external dependency is an interface plus a registry factory. Implementations are
injected; business/workflow code never branches on a provider, and the host daemon is a
black box behind one contract.

| Contract | Registry | Selected by |
|---|---|---|
| `AgentSpawner` (`src/adapters/spawner.ts`) | `registerSpawnerProvider` / `createSpawner` | `settings.spawner.provider` |
| `JobSourceAdapter` (`src/adapters/source.ts`) | `registerSourceAdapter` / `createSourceAdapter` | a source's `adapterId` |
| `ApplicationAdapter` (`src/adapters/application.ts`) | `registerApplicationAdapter` / `createApplicationAdapter` | `adapterId`, else the form URL's site (`applicationAdapterForUrl`) |

`GET /api/sources` lists source adapters.
Unknown provider ids are rejected when settings are saved
(`error.code: "unknown_provider"`), never silently ignored. Provider config is validated
before any work is scheduled, and secrets stay in private machine-local files, never in
settings, exports or responses.

### Add a different agent-spawning service (e.g. not Switchboard)

1. Implement `AgentSpawner` in one file: `provider`, `create` (start a session from the
   generic request and return its id) and `stop`. Optionally `receipt` (a keyed lookup of a
   task's execution view), which recovers an uncertain create and lets quiet runs be replaced
   early; without it, only silence for `spawner.idleMinutes` triggers a replacement.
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

That is the whole change. `src/stages.ts`, the API routes and the workflow need no edits.
If a different agent-spawning app replaced Switchboard tomorrow, the diff is one adapter file.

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
actual killed subprocesses and competing independent SQLite connections.

## Stale captures

Preparing needs a complete posting capture from the last 7 days (`MAX_CAPTURE_AGE_MS`). An older
or missing one is taken again first (`ensureCapture`, through `PreparationService`'s
`refreshCapture`); a page that says the posting is gone cancels the case. A send refused with
`stale_capture` does the same, then moves the application back to `ready_to_prepare` (the
response says `requeued` or `cancelled`).

## Problems in the journal

`src/journal.ts` writes the problems someone should hear about to the service's journal, one line
each with a `<3>` (error) or `<4>` (warning) prefix so journald files it at that priority, then a
sentence naming the job and the details as JSON. Problem events recorded through `event()`
(`PROBLEM_EVENTS`) are written there by `event()` itself; Switchboard exchanges that failed
(`journalExchange`), agent replacements, background jobs, HTTP 500s and crashes are written where
they happen. A case entering its error state is logged by `cases.ts`. The same problem is written
at most once per `REPEAT_MS` (10 minutes), and the next line counts the repeats; warnings are
keyed by reason alone, so a backlog of the same block across many applications is one line.
Errors are per application. A `prepare_failed` with code `adapter_unknown` is a warning. Tokens and
anything named token, password, key or secret are redacted. Log Monitor reads this unit.

## Starting applications

A job in the queue starts with **Start** (on its page, or in bulk on the list) or by itself:
`autoStart: { perRun, everyMinutes }` in Settings starts the next `perRun` jobs at the top of
the queue every `everyMinutes` (0 = off). Starting captures the posting if there is no capture
from the last 7 days, then tailors with the recommended résumé kind. A close call waits for you
to choose ("choose kind"); a start that fails records why ("start failed") and is not retried by
itself.

Every request to Switchboard, from any part of the app, waits its turn and goes out at most one
a second. A 429 puts the stage back in line for the wait Switchboard gives.

### Close calls on the résumé kind

A title that names Pega gets a Pega résumé, whatever else it names. Any other close call goes
to Jev (TypeSafe's decision model, through OpenRouter's System One endpoint) as a choice among
the library's kinds and "uncertain". The question lives in `packages/jobs/decisions/resume-kind.json`.
Jev's choice is taken when its probability is at least the Jev threshold in Settings (80% by default); otherwise
the application waits for you. The key is `openRouterKey` in service.json. Each exchange, request
and reply, is kept in `model_decisions` and shown on the application's page.

### Salary estimates

A pay amount asked of you on an application's page is pre-filled. If the posting states its pay,
the middle of that range is used. Otherwise it's the median of discovered postings that state pay
(read once per posting into `posting_pay`) at the same seniority (entry, mid, senior or lead, from
the title) and of the same kind (pega, ai or software). If there are fewer than five, other
engineering roles at the same level are used, and that is called out. Postings are never compared
across levels. The estimate, its middle half, and the closest comparable postings are shown with
the box.
