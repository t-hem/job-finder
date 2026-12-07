# Jobs client

A static single-page client served by the jobs service. `npm --prefix packages/jobs-ui run build`
copies `src/` to `dist/`; there are no dependencies and no build tooling. The token stays in
this browser's local storage and never goes in a URL. Server-supplied text is always rendered
as text, never as HTML.

Pages (hash routes):

- **Pipeline** (`#/`): every application by stage (from `GET /api/pipeline`), with checkboxes
  and bulk actions per stage: tailor, use latest résumé, approve / lazy pass, send, skip.
- **Review** (`#/review`): every open review item. Approve or deny one at a time, approve a
  selection, or use the **lazy pass** to approve everything. Each lazy approval is recorded with
  the reason "Lazy pass: approved in bulk without individual review" and flagged in history.
  Approving the newest résumé for a job also selects it for the application.
- **Application** (`#/app/:id`): résumé versions (select or download), prepare / approve /
  send / reconcile, manual completion, the captured posting, and one chronological history of
  everything that happened to it.
- **Agent run** (`#/run/:id`): tool calls, spawner requests and responses, the instructions
  sent, and, while a manual run is open, the handoff (prompt, MCP config) with copy buttons.
- **Sources**, **Library**, **Activity** (decisions, runs, tasks, spawner log) and **Settings**.

Acceptance: `acceptance/dashboard.mjs` and `acceptance/review.mjs` drive these pages in
Chromium when `JOBS_BROWSER_EXECUTABLE` is set.
