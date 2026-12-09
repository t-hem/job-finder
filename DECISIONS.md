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

## Agents

- **Harness-agnostic requests.** Job finder sends a generic request (harness, model, prompt,
  MCP server, tools); Switchboard translates it for each harness.
- **One request per stage session, state here.** The agent does the work in its harness and
  reports through job finder's MCP tools; job finder stores every call and result. Nothing
  polls or waits on an agent, and a new session resumes from the recorded tool calls.
- **Two résumé passes, both saved.** Assembly picks stored bullets through tools; editing
  rewrites their prose only. Facts are never invented; automated fact-checking is advisory.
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

## Starter defaults

- Sources: the 10-company starter set and board types in
  [JOB-SOURCES-RESEARCH.md](./JOB-SOURCES-RESEARCH.md) (coverage choices, not suitability
  judgements). Everything is editable in the dashboard.
- Roles: broad IT families: support and help desk, systems and network administration,
  cloud and infrastructure, DevOps/SRE, security, software/web/mobile, QA and test automation,
  data/databases/analytics, enterprise applications. A mention of "IT" or a generic "engineer"
  is not enough.
- No salary, seniority or remote-only exclusions yet. Unknown eligibility stays unknown.
- One basic single-column résumé template to start, expandable to a few.
- Test fixtures use clearly fictional applicant facts, never used in a real application.
