# Job Finder

A standalone Linux application for discovering job postings, preparing résumés and reviewing applications. The service serves its own dashboard and persists work in SQLite.

## Run locally

From this directory with Node 22.23.2 selected:

~~~sh
npm run jobs:setup
npm run build
npm run typecheck
npm test
npm start
~~~

Open http://127.0.0.1:7780 (or its `tailscale serve` address). There is no login. The service answers only to requests addressed to this machine (`localhost`, `127.0.0.1`, `[::1]`) or to a host name listed in `allowedHosts`, such as its `tailscale serve` name. Requests through an allowed host must carry the Tailscale login that `tailscale serve` adds, and match `tailscaleLogins` when that is set. A web page can't make your browser send either, so a site you visit can't reach it (DNS rebinding included). The default data directory is `data/` at the repository root (gitignored): the database (which holds everything, screenshots and résumé texts included), service.json, and the browser profile and upload copies. Set JOBS_DIR to choose a different directory.

Chromium enables capture and form work. To run agent stages, set Switchboard's tailnet URL in settings and its shared intake key as `spawnerToken` in service.json. Switchboard runs as an independent service. Agent runs get their tools from this app's MCP run bridge. Switchboard still needs to accept the model, prompt and MCP config this app sends ([details](packages/jobs/AGENT-BRIDGE.md)). The `manual` provider lets you paste a run into any MCP-capable agent instead.

See [operations](JOBS-OPERATIONS.md), [verification](TESTING.md), and [open release items](JOBS-REVIEW-2026-09-17.md).
