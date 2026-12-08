# Personas, tools and agent invocation (step 7a)

This documents the shared persona convention. The persona files shipped here are
**placeholders**; the machinery and validation are real and tested. Status 2026-12-07: the
tool bridge exists as an MCP endpoint ([AGENT-BRIDGE.md](AGENT-BRIDGE.md)). No real model
has run through it yet.

## What is committed vs machine-local

- **Committed placeholders:** `packages/jobs/personas/<id>/manifest.md` and
  `.../skills/<name>/SKILL.md`. These are examples, not live configuration.
- **Live, machine-local:** `~/.switchboard/personas/` (the `personaDirectory` setting;
  default `~/.switchboard/personas`). The placeholders were copied there on this
  machine; they are **not** fleet-synced and the host daemon never reads them. Only
  jobs snapshots them into a run.
- Personas are read by jobs only. Neither Switchboard nor the future review-loop add-on
  owns this directory.

## Manifest subset

`manifest.md` is YAML frontmatter plus a system-prompt body. The parser is a deliberately
small YAML subset: scalars, inline arrays (`[a, b]`) and one level of nesting.

| Field | Required | Notes |
|---|---|---|
| `schemaVersion` | yes | must be `1` |
| `id` | yes | must equal the directory name; `^[a-z0-9][a-z0-9-]{0,63}$` |
| `name` | yes | display name |
| `description` | yes | one line |
| `harness` | yes | which agent harness runs it (e.g. `pi`, `claude`); the spawner must know it. The old name `agent` is still accepted |
| `model` | yes | `provider/model` id passed to the CLI (e.g. `openrouter/deepseek/deepseek-v4.1-flash`) |
| `tools` | no | list of jobs-owned tool ids this persona may call |
| `skills` | no | list of `skills/<name>/SKILL.md` directories to compose |
| `permissions` | no | mapping of booleans (hints only; jobs tools enforce real limits) |
| body | yes | the system prompt |

`SKILL.md` frontmatter: `id` (must equal its directory), `name`, optional
`description`, plus a procedure body.

Rules enforced in code (`src/personas.ts`):

- Ids are path-contained; a persona can never reference a file outside its directory.
- A malformed persona or a missing skill fails **that persona only**; the list and the
  service stay up, and the error is reported per id.
- A missing persona directory is an empty state, not an error.
- The DB snapshot (`persona_text`, `skills_json`, `prompt_text`, `agent` (the harness), `model`,
  `tools_json`, `permissions_json`, `revision_hashes_json`) is the historical evidence;
  editing or deleting the files never changes an old run.

## Tools, invocation and runs

How a run reaches the agent and how its tools work is described in
[AGENT-BRIDGE.md](AGENT-BRIDGE.md). In short, this app sends the spawner one
harness-agnostic request (harness, model, prompt, MCP server, tool allowlist) and serves the
tools from `src/tools.ts` over its own MCP endpoint, scoped to the run by a token. The model
can only pick among stored bullet revisions and bounded layout options. The stage engine then
re-validates the submitted result against the stored revisions.

## What must still be done for a real run

1. **Author the real personas.** Replace the placeholder bodies in the persona directory.
   Keep the two-pass split: assembly selects bullets; editing only rewrites prose.
2. **Verify the model id** on the machine that runs the agent.
3. **Switchboard:** accept `model`, `prompt`, `mcpServers` and `tools` on session create and
   translate them for each harness. Alternatively, use the `manual` provider.
4. **Real resume material** in the library: the operator's facts, bullets and templates.
5. **Run the real two-pass smoke** and record the actual limitations.
