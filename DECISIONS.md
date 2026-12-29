# Decisions

Choices Thomas has made about how job finder works. Don't reopen them without a new reason;
change this file when one changes. (Carried over from the original implementation plan, with
later decisions added.)

## Scope and shape

- **A standalone Linux app.** Job finder has its own service, database, dashboard and
  dependencies. Switchboard only starts agent sessions for it, over HTTP; neither imports the
  other's code. Anything that belongs to job finder lives in this repository, never in
  `~/.switchboard`.
- **Everything goes through the tailnet,** even between services on the same machine, so the
  phone uses the same path and breakage shows up immediately. There is no login: access is
  limited to this machine's own names and the Tailscale-authenticated `tailscale serve` name.
- **External integrations are interfaces with registries.** A spawner, job source or
  application site is one adapter file; workflow code never branches on a provider.
- **Volume over review.** Application volume is the priority. Reviews start on and are relaxed
  deliberately, per kind and per application; bulk approval and a recorded lazy pass are fine
  as long as every decision is auditable. No confidence score grants autonomy by itself.

## Changes are reviewed before master (2026-12-29)

- **Every change goes through a reviewed pull request,** urgent fixes included: a branch, a PR
  opened through the Code Review app, a reviewer model's pass, and a merge by that service.
  Nobody pushes to `master` directly; a pre-push hook in the service's checkout refuses it.
  The service runs from the `master` checkout, so edits happen in a separate worktree, and a
  merge changes nothing until that checkout is pulled, built and restarted.

## How a case ends (2026-12-20)

- **Ended:** *submitted* (went through the whole lifecycle and was sent), *cancelled* (always with
  a reason: "Job posting no longer available", "Cancelled by you: <reason>", or "Same job as
  <other case>"), and *excluded* (screening excluded the job; kept only so it is never screened
  again, and hidden from History unless "Show excluded" is ticked).
- **Error** is not an ending: a refused send, an unconfirmed send or a terminal failure waits on
  you on the main list, with its reason, and is written to the journal at error priority so the
  log monitor picks it up. Trying again fills the form again; an unconfirmed send is settled first.
- **Held** jobs sit only on the Held page. Cancelling a case at its company's limit lets the best
  held job in; above the limit nothing moves. "Add to queue" (was "Put back") takes a job past
  the limit, but never one whose posting is gone.
- **Closed postings** are found daily at 4am: a job missing from the last two complete scans of
  every board it came from is cancelled, held ones included. Start (and Tailor again) also cancel
  a case whose page says the job is gone. A page that merely lacks the title is not taken as
  closed (it may be a reading problem); for Greenhouse jobs the board's own page is tried.
- **Board switched off:** a case not yet started whose boards are all switched off is parked
  (shown in History); when a board is switched back on it is screened again and goes wherever
  that puts it. A case already under way stays where it is.
- **Nothing on the main list is idle without saying why:** a case that needs nothing from you is
  either being worked by an agent or waiting in the queue for the background job (5 every 30 min).
- **Sending is allowed on every site by default (2026-12-20).** A new site's policy permits
  sending; the mode and your approval still gate each send, and a failure becomes an error. A
  site can be stopped from the Sources page.
- **Interviews** are kept on a submitted case: a time and a type each, notes optional. A round
  without both is refused, and only a round with both counts as an interview scheduled.

## Agents

- **Harness-agnostic requests.** Job finder sends a generic request (harness, model, prompt,
  MCP server, tools); Switchboard translates it for each harness.
- **One request per stage session, state here.** The agent does the work in its harness and
  reports through job finder's MCP tools; job finder stores every call and result. Nothing
  waits on an agent, and a new session resumes from the recorded tool calls. The one question
  asked about a running agent is Switchboard's receipt for a run gone quiet, to replace a
  stalled or closed one (2026-12-23).
- **Two résumé passes, both saved.** Assembly picks stored bullets through tools; editing
  rewrites their prose only. Facts are never invented.
- **Résumés are truthful by construction (2026-12-09).** One eligibility policy (readiness,
  targets, source) is enforced on every path, a target is chosen and pinned before assembly,
  only verified facts are printed, and slots are a maximum, not a quota. Rewrites are checked
  deterministically: changed figures, qualifiers or labels are refused, stretched claims are
  flagged for review, and unreviewed rewrites never go out unattended (the approved wording
  is used instead). The checks are a net, not proof of meaning.
- **The résumé budget is per item (2026-12-19).** In a template with experience and project
  sections, each employer and each project with bullets eligible for the kind gets 3 to 5
  bullets (all it has, if fewer than 3); the shared bullet budget and section limits apply only
  to other templates. The automatic plan gives each its best 3, then any further matching ones.
- **Stage prompts, not personas.** Each stage's prompt, harness and model live in
  `packages/jobs/stage-prompts/` and are snapshotted into every run.
- **Stages are free strings,** recorded in an append-only stage history with no transition
  validation.

## Questions and forms

- **An answer bank with scopes.** A question is answered everywhere, per company or per
  application. Company- and posting-specific questions go to an answering agent first; what it
  can't or won't answer goes to Thomas.
- **People handle blockers.** A CAPTCHA or puzzle is handed to Thomas at a visible browser
  window. No CAPTCHA solving, bypass or stealth, ever.
- **Site policies govern every site action.** No automatic sending where it isn't permitted;
  fill what is allowed and hand over the rest.
- **ATS order:** Lever, Ashby, Greenhouse; Breezy, Teamtailor; Workable, Personio, Recruitee,
  Rippling; SmartRecruiters last, in a visible Chrome window, if at all. **No Workday.**
- **Live job sites are read-only while building:** inspect, never fill or submit; decline
  cookie dialogs.

## Data

- **Everything is in the database,** screenshots and résumé texts included, in hash-keyed
  tables. No file store. Data lives in `data/` in the repository (gitignored).
- **Persist generously:** prompts, inputs, tool calls, every résumé version and every decision.
  Evidence is write-once.
- **Notifications are optional.** The dashboard is the place to see work and decisions; if push
  alerts are added, ntfy behind a replaceable transport.

## Board finder (2026-12-20)

- **More boards before more sites.** Coverage grows fastest by finding more company boards on
  the ATSs already supported (their forms already work), so the board finder came before any
  new source site. New ATS adapters (Gem, Pinpoint, Polymer, BambooHR…) wait until the finder
  shows boards on them worth building for.
- **It proposes; you choose.** The finder reads only public, keyless APIs (HN's search API,
  Common Crawl's URL index), one request at a time. It never enables a source, never applies,
  and a dismissed board stays dismissed. Added sources copy a template source's filters.
- **Sources left out** (2026-12-20 review): Remotive (links only to itself, 24 hours late,
  2 requests a minute), We Work Remotely (its terms route applying through its site and bar
  job search services), LinkedIn and Indeed (their terms), Workday (decided earlier).

## Starter defaults

- Sources: the 10-company starter set and board types in
  [JOB-SOURCES-RESEARCH.md](./JOB-SOURCES-RESEARCH.md) (coverage choices, not suitability
  judgements). Everything is editable in the dashboard.
- Roles: broad IT families: support and help desk, systems and network administration,
  cloud and infrastructure, DevOps/SRE, security, software/web/mobile, QA and test automation,
  data/databases/analytics, enterprise applications. A mention of "IT" or a generic "engineer"
  is not enough.
- No salary, seniority or remote-only exclusions yet. Unknown eligibility stays unknown.
- Three résumé kinds to start (Pega/BPM, general software, AI engineering), one template
  each, grouped by employer and project.
- Test fixtures use clearly fictional applicant facts, never used in a real application.

## One pay reader for screening and salary estimates (2026-12-20)

- `pay.ts` reads stated pay for both. Screening's reader missed an em dash, so a range written
  in separate elements (Greenhouse: `$132,000` `&mdash;` `$198,000 USD`) was shown as its first
  figure twice; about 11,000 screening rows read that way.
- A complete range wins over its first figure; a range that visibly stops is flagged
  (`salary_incomplete`), never given an invented upper end; two currencies in one range are
  refused. A figure counts as pay only with a pay word before it, a stated period or a currency
  code; words before or right after it can make it a bonus, equity, a deal size or a company figure.
- A bare `$` is US dollars unless a code says otherwise or the text names another dollar country
  (Canada, "CAN", Mexico…); then it is left out of the US estimator. A base range is preferred to
  an OTE/total-cash range in the same posting.
- Screening says "period unstated" when the posting gives none; the estimator infers yearly or
  hourly from the size of the figures and says so (`posting_pay.period_inferred`). A figure that
  could be weekly or monthly is not annualized.
- When the reader changes (`PAY_READER_VERSION`), the pay cache is read again and each job the
  filter screened last gets a new screening row where only its pay reason changed (history kept,
  no case moved; a verdict that would change is left for a rescreen of its source).

## Skills chosen per posting from a reviewed catalog (2026-12-20)

- Skills live in the career library like bullets: a top-level `skills` list in
  `career-library.json` (stored on the profile, so every change is a profile revision), each with
  a name, a category, targets, interview readiness, optional matching aliases and a status
  (`approved`, or `suggested` for the operator to review). Only approved, ready skills cleared for
  the résumé's target can be printed.
- The assembly agent picks and orders them with `find_skills` / `select_skills`; without a choice
  they are picked automatically: per category, those the posting names (by name or alias) first,
  then those eligible bullets or project technologies show, a few others only to fill a short line.
  Posting terms, tags and technologies only rank skills already approved; the Library page lists
  unnamed tags and technologies as hints that can become suggestions, never as printed skills.
- They print as one line per category (Languages, Frameworks & APIs, AI & Infrastructure,
  Databases & Tools; other categories after), empty ones hidden. The résumé records the skill ids
  and profile revision (`skillSelection`), so it rebuilds the same; an edit pass keeps them; a
  skill withdrawn later blocks approval like a withdrawn bullet.
- A target with no eligible skill keeps printing its `skills_<target>` fact (Pega résumés now).

## Project selection, summaries and dates (2026-12-20)

- Automatic selection per employer or project (still 3–5 bullets on routed templates) picks
  greedily: a bullet's value is the posting terms it shows, plus a little for a concrete figure,
  scaled down by how much it repeats a bullet already chosen for that item (shared tags or
  wording). Bullets print in the order chosen; an agent's selection keeps its own order. The
  assembly prompt asks the agent for the same.
- One summary per project: its profile summary, else its verified `project_summary` fact, cut to
  two sentences. A project can list `privateNames`: a summary naming one is skipped and a bullet
  naming one is flagged in `missing`, so a private name never prints unnoticed.
- Projects may carry verified `start`/`end` (YYYY-MM) or `ongoing: true`; they print only when
  given (beside the link), never inferred from gaps, repositories or hours. `status` stays separate.
- Layout unchanged: a heading stays with its first content, bullets are never split, no padding or
  shrinking; the current library lays out on two pages for every template.

## Emailed codes are asked for in the app (2026-12-20)

- When Greenhouse's bot check is unsure, Submit does not post the form: it emails an 8-character
  code and shows a box for it. A send that meets such a box now waits (15 minutes) and asks you
  in the app's alert banner; the code you enter is typed into the page and submit pressed again.
  A code the site refuses is asked for again with its message, three tries at most.
- No code in time, or three refusals, is "nothing was sent" (the approval stands, send again);
  only the site's confirmation page counts as sent. The code is never stored or logged.
- A code inbox of its own (never your personal mailbox) can receive these codes: your mail
  forwards the site's code emails to it, and a waiting send reads it every few seconds alongside
  the banner, typing the newest code for that company that arrived since the send. Settings live
  in `data/email-inbox.json` (host, port, user, password; not in git). It is read with a small
  read-only IMAP client: EXAMINE and BODY.PEEK, so nothing is marked read, moved or deleted, and
  no mail library is added. `npm run inbox-check` tests the login without printing a code.

## Bulk Approve and Lazy pass move applications one step on (2026-12-20)

- On the list, Approve (the ticked applications) and Lazy pass (every application shown) take
  each one's next step: an approval waiting on you is given, and an application already approved
  is sent. One step per click: an approval does not also send. Both ask first with the counts
  ("Approve 2 and SEND 3…"), and a send the service refuses is reported, never counted as sent.
- A lazy pass on a résumé takes its rewrites, flagged ones included, unless you set a bullet back
  to its approved wording (2026-12-20). It is recorded as a lazy pass, so it stays auditable; an
  automatic résumé review still uses the approved wording only.

## Field errors after submit mean nothing was sent; Breezy's React form (2026-12-20)

- A site whose own validation stops the form (Greenhouse's "This field is required") leaves it on
  the page unposted: a send that sees such errors after pressing submit is now "nothing was
  sent", naming the questions, instead of an unknown outcome to reconcile by hand.
- Breezy now renders its form with React: the one-page form's submit is a plain submit button in
  `li.apply-button` (no `ng-click="apply()"`), and a sent application shows
  `.confirmation-container .application-confirmed`. Both are in the Breezy profile.
- The send's session wrapper (which records the moment submit is pressed) passed on only the
  required session steps, so at send time questions revealed by an answer were never read or
  filled, and confirmations were captured as the visible part only. It passes on the optional
  steps (`newFields`, `pageScreenshots`) too.

## Type-ahead fields retry before failing (2026-12-20)

- A type-ahead's suggestions come from the site's search as the value is typed; a slow or dropped
  search showed none and failed a send (Greenhouse's school, which the same search answers a
  minute later). The value is typed up to three times, with a growing pause, before the field
  is reported as having no match.

## Switchboard's execution view, and tools enforced here (2026-12-23)

- Switchboard moved task launches to Harness Bridge adapters and reports a task's terminal as
  an execution view (pending, open, complete, error, unknown). Its older statuses (held,
  awaiting_result, stalled, failed) remain for now but are to be retired, so job-finder reads only
  the execution view, plus the separate `stall` field for a failed model turn's error.
- A terminal that closed while its stage is unfinished is resent after a couple of quiet minutes
  rather than the full idle time: nothing is left to wait for.
- Each stage's tool list is enforced on job-finder's own MCP server (already so; now tested), and
  still sent to Switchboard as `tools`. A new harness (e.g. Vibe) is a stage prompt's `harness:`
  line, with nothing harness-specific here.

## Company-hosted Greenhouse postings, and consent managers (2026-12-23)

- A Greenhouse board's `absolute_url` can be the company's own careers page (Talkspace's
  `/careers/job?gh_jid=`), where the form sits in a frame behind the site's cookie banner. The
  form reader saw only the banner's switches and asked them as questions. When the posting's
  page belongs to no application adapter and the job came from a Greenhouse board, preparation
  now uses the board's embed form (`job-boards.greenhouse.io/embed/job_app?for=<board>&token=<id>`).
- Fields inside a cookie or consent manager (matched by "cookie" or the common tools' names:
  OneTrust, Cookiebot, TrustArc, Osano, Didomi, Usercentrics, iubenda, Quantcast, Termly) are
  never questions. A bare "consent" is not matched, since application forms ask for consent too.


## Problems go to the journal (2026-12-25)

- Log Monitor reads job-finder's journal, but nearly everything was recorded only in the
  database, so the journal had about one line a day. Problems are now also written to the
  journal (`src/journal.ts`): one line each, prefixed `<3>` (error) or `<4>` (warning) so
  journald files it at that priority, a sentence naming the job, then the details as JSON.
- What counts: the problem events recorded through `event()` (send failed or refused, prepare,
  start or continue failed, blocked, agent session failed, a source failing to read); Switchboard
  unreachable or answering 5xx (errors) or 4xx (warnings, apart from a 404 when cleaning up a session
  that is already gone), including failed receipt checks; an agent being replaced; background jobs,
  HTTP 500s, startup and shutdown throwing; a crash; the code inbox failing. Routine work stays out.
- The same problem is written once per 10 minutes, and the next line counts the repeats. A warning
  is the same problem across applications (2026-12-29: a backlog of 180 stale captures paged Log
  Monitor as a loop); errors stay per application. No adapter for a site is a warning: it is your
  decision, not a fault.
- Bridge tokens and anything named token, password, key or secret are redacted. The code inbox's
  settings file is never quoted, because a parse error's text can include the password.

## A stale capture is taken again, not handed to you (2026-12-29)

- Preparing (by hand, automatically, or continuing after answers) takes the posting again when
  its capture is missing or older than the 7-day window, with the same rules as starting: a page
  that says the posting is gone cancels the case ("Job posting no longer available"). Only a
  capture that still cannot be replaced blocks.
- A send refused for a stale capture takes the posting again too: gone cancels the case, else the
  application goes back to `ready_to_prepare` and its draft is rebuilt (and reviewed again).
- Automatic preparation skips applications waiting on you (`needs_input`), except ones an older
  version blocked for a stale capture, which it picks up again. Before this, a blocked one was
  picked again every few minutes (Tom's lazy pass over 335 applications on 2026-12-29).

## The bank fills itself; the model suggests, you save (2026-12-29)

- The same question in other words (Phone / Phone Number; Gender on Ashby, Greenhouse, Lever) is
  answered from the bank without asking: a concept table on the plain wording (site ids and
  "systemfield" removed), and for a choice question only an option that is exactly the answer.
  Yes/no facts (sponsorship, authorization) go only to choice questions, URLs and names only to
  text boxes, so a follow-up "if so, explain" box is not filled with "No".
- Everything else goes to a model with all the answers that hold everywhere, as JSON with a fixed
  schema and an "unsure" option (Tom, 2026-12-29). Its answers are suggestions: shown first,
  filled in, used only once saved. One request per 25 questions, each question asked once, so a
  backlog never loops.
- Ashby's radio questions (the EEOC survey, custom choice questions) title a fieldset with a
  label, not a legend; they were read as their field ids ("<uuid> systemfield eeoc gender").
