# Agent runs: the run bridge and the spawner request

A tailoring stage runs as one **agent run**. This app never builds a command line and never
shares files with the agent. It sends one harness-agnostic request, serves the run's tools
over MCP, and takes the result back through those tools.

## The run bridge (MCP)

`POST /mcp` is a stateless MCP endpoint (Streamable HTTP, JSON responses; `initialize`,
`ping`, `tools/list`, `tools/call`). Each run gets its own bearer token (`jrt_…`):

- Only the token's SHA-256 is stored on the run. The token itself sits in the run directory
  (owner-only) so a manual handoff can be shown again.
- The token works only while the run is `prepared`/`starting`/`running` and before its
  deadline. The operator's service token does not open the bridge, and a run token does not
  open `/api`.
- Every call, accepted or rejected, is written to `tool_events` as it happens.
- If the service restarts mid-run, the draft is rebuilt from those recorded calls.

Tools by stage (required tools are always offered; the others follow the persona's `tools`):

| Stage | Tools |
|---|---|
| assemble | `get_task`, `list_templates`, `find_bullets`, `select_bullet`, `order_sections`, `render_preview`, **`finalize_resume`** |
| edit | `get_task`, **`get_assembled_resume`**, **`submit_edits`** |

`finalize_resume` and `submit_edits` validate the result against the run's stored inputs and
store it once on the run (`agent_runs.result_json`). A rejected result comes back to the agent
as a tool error, so it can correct and resubmit. The runner accepts as soon as a result is
stored (re-validating it), whether or not the agent session has exited. A session that ends
without a result is a failed run.

## The spawner request

`POST /sessions` to the configured spawner carries everything; nothing in it points at this
machine's files:

```json
{
  "harness": "pi",
  "model": "openrouter/deepseek/deepseek-v4.1-flash",
  "cwd": "<settings.spawner.agentCwd, default the run directory>",
  "label": "jobs:<application>:tailor:<stage>:<runId>",
  "prompt": "<persona + skills + task + 'call get_task first…'>",
  "mcpServers": [{ "name": "job-finder", "transport": "http", "url": "<bridge URL>",
                   "headers": { "Authorization": "Bearer jrt_…" } }],
  "tools": ["get_task", "list_templates", "…", "finalize_resume"],
  "idempotencyKey": "jobs:<task>:<stage>:<attempt>"
}
```

The spawner turns this into its harness's own form: a model flag, an MCP config file or
extension, tool allowlists (tool names are unprefixed MCP names), and prompt delivery.
**Switchboard does not support `model`, `prompt`, `mcpServers` or `tools` yet.** Until it
does, a Switchboard-spawned run starts the agent without its instructions or tools, and the
run fails at its deadline. That work belongs in Switchboard, not here.

Settings (`spawner`): `bridgeUrl` sets the MCP address agents use (default
`http://127.0.0.1:<port>/mcp`; set it if the agent runs elsewhere). `agentCwd` sets the
working directory. `timeoutMinutes` defaults to 20 minutes, or 24 hours for the manual
provider. `invocationAdapter` is ignored and only accepted so older settings still load.

## Exchange log

Every HTTP request to the spawner and its response (status, body or error, timing) is stored
in `spawner_exchanges`, tied to its run where possible. `GET /api/runs/:id` includes them,
and `GET /api/spawner/exchanges?limit=N` lists the newest. Run tokens in request bodies are
redacted, and the spawner's own bearer is never logged. Repeated identical status polls are
collapsed, so a poll is kept only when its answer changes.

## Manual provider

Set `spawner.provider` to `manual` (no spawner token needed). A run then spawns nothing and
waits for its result. `GET /api/runs/:id/handoff` returns the prompt, the MCP URL and header,
and a ready-made `claude mcp add …` line. Paste these into any MCP-capable agent session; the
run completes when that agent's submit tool succeeds.
