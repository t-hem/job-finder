# Stage prompts, tools and agent invocation

Each agent stage (`assemble`, `edit`, `answer`) runs from a **stage prompt**: the folder of
the same name in `packages/jobs/stage-prompts/`. It says which harness and model run the
stage, which job-finder tools it may call, which skills are added, and the prompt itself.
The service reads this folder directly; there is no setting for it and nothing to install.
Edit a file and the next stage run uses it. A run snapshots its prompt, so an edit never
changes the record of an earlier run.

All three currently run `pi` with `openrouter/deepseek/deepseek-v4.1-flash`. On 2026-12-09
the assemble stage ran on that model through the live Switchboard and the tool bridge
([AGENT-BRIDGE.md](AGENT-BRIDGE.md)) and produced a valid résumé.

## File format

`prompt.md` is YAML frontmatter plus a prompt body. The parser is a deliberately
small YAML subset: scalars, inline arrays (`[a, b]`) and one level of nesting.

| Field | Required | Notes |
|---|---|---|
| `schemaVersion` | yes | must be `1` |
| `id` | yes | must equal the directory name, which is the stage name; `^[a-z0-9][a-z0-9-]{0,63}$` |
| `name` | yes | display name |
| `description` | yes | one line |
| `harness` | yes | which agent harness runs it (e.g. `pi`, `claude`); the spawner must know it. The old name `agent` is still accepted |
| `model` | yes | `provider/model` id passed to the CLI (e.g. `openrouter/deepseek/deepseek-v4.1-flash`) |
| `tools` | no | list of jobs-owned tool ids this stage may call (its submit tool is always offered) |
| `skills` | no | list of `skills/<name>/SKILL.md` directories to compose |
| `permissions` | no | mapping of booleans (hints only; jobs tools enforce real limits) |
| body | yes | the system prompt |

`SKILL.md` frontmatter: `id` (must equal its directory), `name`, optional
`description`, plus a procedure body.

Rules enforced in code (`src/stage-prompts.ts`):

- Ids are path-contained; a prompt can never reference a file outside its directory.
- A malformed prompt or a missing skill fails **that stage only**; the list and the
  service stay up, and the error is reported per id.
- The DB snapshot (`prompt_id`, `prompt_text`, `skills_json`, `instructions`, `harness`, `model`,
  `tools_json`, `permissions_json`, `revision_hashes_json`) is the historical evidence;
  editing or deleting the files never changes an old run.

## Tools, invocation and runs

How a run reaches the agent and how its tools work is described in
[AGENT-BRIDGE.md](AGENT-BRIDGE.md). In short, this app sends the spawner one
harness-agnostic request (harness, model, prompt, MCP server, tool allowlist) and serves the
tools from `src/tools.ts` over its own MCP endpoint, scoped to the run by a token. The model
can only pick among stored bullet revisions eligible for the run's pinned target, and bounded
layout options. The stage engine then
re-validates the submitted result against the stored revisions.

## Changing a prompt or model

Edit the stage's `prompt.md` (or a skill) and the next run of that stage uses it; runs already
created keep their snapshot. Keep the two-pass résumé split: assembly selects bullets,
editing only rewrites prose. A model id must be one the harness can run on the machine
Switchboard starts it on.
