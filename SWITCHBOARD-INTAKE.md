# Switchboard task intake

How job finder asks Switchboard to start a stage's agent, and how it recovers when a request
is lost. The client is `SwitchboardSpawner` in `packages/jobs/src/adapters/spawner.ts`; each
accepted task's id is kept as its stage session's `external_id`.

## Current contract (Switchboard generic intake)

- **Address:** use Switchboard's tailnet origin (`https://<host>.<tailnet>.ts.net:8443`) as `spawner.baseUrl`, even on the same machine. Phone access then uses the same path.
- **Credential:** the bearer is Switchboard's shared intake key (`taskIntakeKey` in its `host.json`), stored as `spawnerToken` in job-finder's `service.json`. The old per-application credential is retired.
- **Submit:** `POST /tasks` takes `source: "job-finder"`, `harness` and `model` (all required), plus `label`, `prompt`, `mcpServers`, `tools` and `idempotencyKey` (the stage session id).
  - **202:** returns the task id.
  - **400:** names the problem, with a `missing` array for absent fields; the stage page shows it.
  - **Refused, no PTY created** (proposed, replacing a held 202 when Switchboard is at capacity or cooling down): any non-2xx such as 429 or 503 with `{error, reason}` and optionally `Retry-After` (seconds) or `retryAfterMs`. Job-finder keeps the stage in its own queue, shows the reason on the application's Agent card (not as "waiting on you"), and resends the identical request with the same key after Switchboard's delay (clamped to 5 s–30 min; 60 s when none is given).
  - **Refused tasks keep their key:** Switchboard records a refused task under its idempotency key with receipt status `failed`. Recovery treats that receipt as refused, not running: the session fails and the stage is queued for a new session under a new key (an immediate retry, since Switchboard's delay was already waited out, then backing off).
  - **409 duplicate:** carries the original task in `detail.taskId`. Our key is unique per session, so it is this session's own earlier submission, and job-finder adopts that task instead of launching another.
- **Other calls:** receipt lookups (`GET /task-receipts/{key}`) and stops (`DELETE /sessions/{taskId}`) send `X-Switchboard-Source: job-finder` with the same bearer.

Switchboard owns worker selection, gating and PTYs. Job-finder owns stage creation, bridge authorization, résumé validation and completion. GET /task-receipts/{key} provides an application-scoped receipt for recovery without exposing the original launch envelope.

The jobs worker records the immutable request without its bridge bearer before sending. It derives that individual bearer using the local service secret and session ID. On recovery it first looks up the receipt. An active, unacknowledged submission can replay the same request with the same key against the original instance. Preserve service.json across restarts. A closed/replaced session can recover and close an existing task without launching another. Automatic idle replacement checks the task receipt; a live, paused, held or unreachable task keeps its original session. Domain completion still requires the stage's finish tool.

Schema versions 9 to 13 upgrade in place to the current version 14. The migration preserves saved answers and queued requests. Older requested sessions without a replay snapshot can recover an existing receipt. If no receipt exists, inspect the original instance before explicitly resuming. Restored archives discard pending sends and remain paused.

## Live run

On 2026-12-09 a throwaway data directory sent one assembly stage, in draft mode, to the live
Switchboard over the tailnet. Pi ran it on `openrouter/deepseek/deepseek-v4.1-flash`, reached the
tools at the tailnet `:8445/mcp` address, and finished it with a valid résumé in about four
seconds. Job finder then closed the session (shown in Switchboard as cancelled). The edit stage
that followed was held by Switchboard's one-task-per-source limit, which led to the proposed
refusal response above.

## Draft rehearsal

Build both repositories on Node 22.23.x. Run `packages/jobs/acceptance/switchboard-draft.mjs` with Node from this checkout, setting `SWITCHBOARD_HOST_ENTRY` to the absolute path of Switchboard's built `packages/host/dist/index.js` and `PI_BIN` to Pi's installed JavaScript CLI entry point. The Linux fixture starts its own user systemd unit, tmux socket, data directories, HTTP services and scripted local model. It pauses further dispatch before releasing the assembly agent.

The rehearsal killed job-finder after Switchboard accepted the task and before job-finder received its ID. After restart the stage recovered that same ID. One POST and one PTY produced a validated résumé containing “Built Go services.” through get_task, select_bullet and finalize_resume. The stage was done, its findings persisted after PTY teardown, and the employer attempt count was zero.

Automatic replacement checks for idle tasks are spaced at least one minute apart. The worker keeps uncertain submissions pinned to their original provider and instance. A concurrent dispatch cannot replace a Switchboard create already in progress.
