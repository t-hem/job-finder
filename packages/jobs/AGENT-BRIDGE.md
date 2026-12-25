# Stages, sessions and the MCP bridge

Agent work is split into **stages** (`assemble`, `edit`, `answer`, …). This app holds all state; the
work happens in whatever harness the spawner starts. Nothing here holds a process, a thread
or a poll loop per agent.

## Lifecycle

- **Stage run** (`stage_runs`): one unit of work for one application:
  `pending → dispatched → done | failed | cancelled`.
  - Its stage prompt, skills, instructions, harness, model and tools are snapshotted when it is
    created.
  - Its result is stored once.
- **Session** (`agent_sessions`): one agent working on a stage run, with its own token.
  - Sessions are disposable. Starting a new one marks the previous session `replaced`,
    which revokes its token.
  - A new session happens on resume, auto-resume or handoff.
  - Only the token's SHA-256 is stored.
- **Dispatch:** each worker tick starts sessions for pending stages, up to
  `spawner.maxConcurrent`.
  - Each session is one create request to the spawner (`POST /tasks` for Switchboard). That
    is the whole request.
  - Stages of different applications run in parallel, as far as the spawner allows.
  - With Switchboard, the request is stored before it is sent. If it is refused or goes
    unanswered, it stays queued and is resent unchanged (same idempotency key) after
    Switchboard's `Retry-After`, or a minute; the application's Agent card shows the reason.
    A spawner without receipts puts the stage back in line with a growing delay (capped at
    30 minutes).
- **Liveness:** every MCP call updates `last_activity_at`.
  - A stage with no call for `spawner.idleMinutes` is shown as idle and stops counting against
    the limit.
  - With `spawner.autoResume`, a stage gets a new session, at most 3 times. With a spawner that
    has receipts (Switchboard), a run quiet for two minutes is looked up, at most once a minute:
    a stalled model turn, or a terminal that closed (or never launched) while the stage is
    unfinished, is replaced then; an open, silent one only after `spawner.idleMinutes`. Without
    receipts, silence for `spawner.idleMinutes` is the only trigger. Each replacement is written
    to the journal as a warning.
  - Whether the work was done is never read from the spawner, only from the finish tool.
- **Resume:** a new session continues where the last one stopped.
  - Every tool call is in `tool_events`, and the draft is rebuilt by replaying them.
  - `get_task` reports progress: the session number, earlier calls, and a draft preview.
  - This covers an agent that ran out of tokens and picks up tomorrow, and a crashed PTY.
- **Completion:** the stage's submit tool (`finalize_resume`, `submit_edits`, `submit_answers`) does all of
  the following in one transaction:
  - validates the result against the stage's stored inputs;
  - stores the result;
  - finishes the stage and closes its sessions;
  - applies the review policy;
  - creates the next stage.

  A rejected result comes back as a tool error, so the agent can fix it and resubmit. After
  commit, the spawner is asked to stop the session.

## The bridge (MCP)

`POST /mcp` is a stateless MCP endpoint (Streamable HTTP, JSON responses).
- The bearer is the session token (`jrt_…`).
- It works only while the session is current and the stage is not finished. A replaced
  session gets 410.
- Nothing else opens the bridge: `/api` needs no login, but `/mcp` always needs a current session token.
- The token belongs to one stage: `tools/list` offers only that stage's tools (those its stage
  prompt names, plus those it cannot work without: `get_task`, its finish tool and, for edit,
  `get_assembled_resume`), and a call to any other tool is refused
  (`unknown_tool`) and recorded in `tool_events` as rejected. This is the enforcement; the
  `tools` list sent to the spawner only tells the harness what to switch on.

| Stage | Tools |
|---|---|
| assemble | `get_task`, `list_templates`, `find_bullets`, `select_bullet`, `find_skills`, `select_skills`, `order_sections`, `render_preview`, **`finalize_resume`** |
| edit | `get_task`, **`get_assembled_resume`**, **`submit_edits`** |
| answer | `get_task`, **`submit_answers`** (every question answered or declined; it stores the answers per company or application, and the worker then prepares the application again) |

The assemble stage's target and template are pinned before it starts: `list_templates` shows
them, `find_bullets` offers only bullets eligible for the target (with source, evidence and
whether figures are approximate), and `select_bullet` refuses any other by id or a bullet
already used. `find_skills` offers only skills you approved, marked ready and cleared for the
target, ranked by the posting; `select_skills` refuses any other. The edit stage's `get_assembled_resume` gives each bullet's evidence too; its
rewrites are checked as described in the jobs README.

## Reviews

`settings.reviews.resume` and `settings.reviews.application` are each `required` or `auto`.
An application can override either one on its own page (`POST /api/work/:id/policy`).
- **Auto:** recorded as a decision with the reason "Auto-approved: this review is set to
  auto". For a résumé whose edit stage rewrote bullets, the assembled résumé (approved
  wording only) is what is auto-approved and used; the rewrites stay in the history.
- **Required:** opens a review item that waits for you. You can approve it individually, in
  bulk, or with a lazy pass (recorded as such). A lazy pass takes the rewrites, flagged ones
  included, unless you chose to keep a bullet's approved wording. A résumé using bullets since
  withdrawn from the library cannot be approved.
- **Unattended sends** still need the site policy's `autoSubmit`.

## Stage history

`stage_history` has one row per stage an application entered: the stage name, when it was
entered and by whom, what produced the result, the outcome, the result and its artifact
paths.
- Stage names are free strings, and nothing validates transitions. A new stage is added by
  writing its name.
- A finished row never changes.
- An application's page is these rows. `GET /api/stats` (counts, median durations,
  outcomes per stage) is a query over them.

## The spawner request

The request carries everything, and nothing in it points at this machine's files:

```json
{
  "source": "job-finder",
  "harness": "pi",
  "model": "openrouter/deepseek/deepseek-v4.1-flash",
  "label": "jobs:<application>:<stage>:<sessionId>",
  "prompt": "<stage prompt + skills + instructions + 'call get_task first…'>",
  "mcpServers": [{ "name": "job-finder", "transport": "http", "url": "<bridge URL>",
                   "headers": { "Authorization": "Bearer jrt_…" } }],
  "tools": ["get_task", "…", "finalize_resume"],
  "idempotencyKey": "<sessionId>"
}
```

There is no `cwd`: the agent reads and writes nothing on disk, everything goes through MCP, so
no working directory is sent and none is created here. The spawner translates the request for
its harness. Switchboard's version of this contract (required fields, 201/400/409, receipts,
stop) is in [SWITCHBOARD-INTAKE.md](../../SWITCHBOARD-INTAKE.md); a different spawner needs
only `create` (returning an id) and `stop`, and optionally `receipt`.

Settings (`spawner`):
- `bridgeUrl`: the MCP address agents use. Default `http://127.0.0.1:<port>/mcp`.
- `maxConcurrent`: default 4.
- `idleMinutes`: default 30.
- `autoResume`: default off.

## Exchange log and handoff

Every request to the spawner and its response are stored in `spawner_exchanges` against
their session and stage, with tokens redacted, apart from receipt lookups for quiet runs (once
a minute per run; a failed one goes to the journal instead). A failed request is also written
to the journal: unreachable or 5xx as an error, 4xx as a warning. They are shown on the stage page
(`GET /api/stages/:id`) and listed by `GET /api/spawner/exchanges`.

`POST /api/stages/:id/handoff` starts a manual session and returns, once:
- the prompt;
- the MCP URL and header;
- a `claude mcp add …` line.

Paste them into any MCP-capable agent. With `spawner.provider` set to `manual`, every stage
waits for this.
