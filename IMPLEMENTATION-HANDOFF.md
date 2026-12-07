# Job Finder handoff

Imported from Switchboard revision 55f1d8c into 07afd61. Both package trees matched the source exactly. Source baseline on Node 22.23.2 passed all 151 tests, typecheck and builds.

Use the [staged implementation history](JOB-APPLICATION-PLAN.md), [release findings](JOBS-REVIEW-2026-09-17.md), [operations](JOBS-OPERATIONS.md) and [test instructions](TESTING.md). The MCP run bridge, spawner exchange log and manual handoff are built ([AGENT-BRIDGE.md](packages/jobs/AGENT-BRIDGE.md)). Production personas, stage approval consumers and the real-host crash matrix remain jobs application work. Switchboard needs to accept `model`, `prompt`, `mcpServers` and `tools` on session create.

Extraction checkpoints and cutover status are tracked in JOB-FINDER-EXTRACTION.md in Switchboard.
