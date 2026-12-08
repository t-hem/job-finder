# Jobs client

A static single-page client served by the jobs service.
- `npm --prefix packages/jobs-ui run build` copies `src/` to `dist/`. There are no
  dependencies and no build tooling.
- The token stays in this browser's local storage and never goes in a URL.
- Server-supplied text is always rendered as text, never as HTML.

Pages (hash routes):

- **Applications** (`#/`): every open application (a work item), most recently updated first.
  - Each row shows its current stage and what it is waiting on you for.
  - Filter to "only what needs me".
  - Bulk actions: tailor, approve, skip, and a **lazy pass** that approves everything waiting.
    Each lazy approval is recorded as such.
- **History** (`#/history`): submitted, rejected and skipped applications.
- **Application** (`#/app/:id`):
  - its review settings (default, required or auto, per kind);
  - what waits on you, with approve, lazy-pass, deny and send buttons;
  - the agent stage in flight (start, resume in a new session, hand off, retry, cancel);
  - the **stage history** table (one row per stage entered: by whom, how long it took, the
    outcome, what produced it, the result and its artifacts);
  - résumés, prepare, the application attempt, the posting, decisions and the event log.
- **Stage** (`#/stage/:id`): sessions, tool calls, spawner requests and responses, the
  instructions sent, and the submitted result.
- **Stats** (`#/stats`): per stage, how many applications entered it, how many are in it now,
  the median time, and the outcomes. All of it comes from the stage history.
- **Sources**, **Library**, **Activity** and **Settings** (reviews, agents at once, idle
  minutes, auto-resume).

Acceptance: `dashboard.mjs`, `review.mjs`, `capture.mjs`, `library.mjs` and `scaffold.mjs` in
`packages/jobs/acceptance` drive these pages in Chromium when `JOBS_BROWSER_EXECUTABLE` is set.
