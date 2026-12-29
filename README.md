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

To keep it running (restarts on failure and at boot; problems are logged to the journal at error or warning priority, where Log Monitor watches them):

~~~sh
systemctl --user link ~/job-finder/deploy/job-finder.service
systemctl --user enable --now job-finder
journalctl --user -u job-finder -f
~~~

After pulling changes, run `npm run build` and `systemctl --user restart job-finder` (the full steps, with the check that nothing is mid-send, are under Upgrades in [operations](JOBS-OPERATIONS.md)). For other devices, put it behind `tailscale serve` (e.g. `sudo tailscale serve --bg --https=8445 http://127.0.0.1:7780`) and list that name in `allowedHosts`.

## Changes go through review

Nothing is pushed to `master` directly: work happens on a branch (in a separate worktree, since the service runs from the `master` checkout), is opened as a pull request through the Code Review app, and is merged by that service once a reviewer model has passed it. Merging deploys nothing; the service changes only after a pull, build and restart of the `master` checkout. Commits must not contain personal data: this repository is public, and everything personal lives in `data/` (gitignored).

## Using it

Open http://127.0.0.1:7780 (or its `tailscale serve` address). There is no login. The service answers only to requests addressed to this machine (`localhost`, `127.0.0.1`, `[::1]`) or to a host name listed in `allowedHosts`, such as its `tailscale serve` name. Requests through an allowed host must carry the Tailscale login that `tailscale serve` adds, and match `tailscaleLogins` when that is set. A web page can't make your browser send either, so a site you visit can't reach it (DNS rebinding included). The default data directory is `data/` at the repository root (gitignored): the database (which holds everything, screenshots and résumé texts included), service.json, and the browser profile and upload copies. Set JOBS_DIR to choose a different directory.

Chrome (`browserExecutablePath` in service.json) enables posting capture and form work; it runs with its own sandbox. A site that emails a verification code at send time (Greenhouse) asks you for it in the dashboard, or reads it from a code inbox of its own (`data/email-inbox.json`, see [operations](JOBS-OPERATIONS.md)). To run agent stages, set Switchboard's tailnet URL in settings and its shared intake key as `spawnerToken` in service.json ([contract](SWITCHBOARD-INTAKE.md)). Switchboard runs as an independent service and starts each stage's agent; the agent gets its tools from this app's MCP run bridge ([details](packages/jobs/AGENT-BRIDGE.md)). The `manual` provider lets you paste a run into any MCP-capable agent instead.

See [operations](JOBS-OPERATIONS.md), [verification](TESTING.md), [decisions](DECISIONS.md), the [service internals](packages/jobs/README.md), [stage prompts](packages/jobs/STAGE-PROMPTS.md) and the [database](packages/jobs/DATABASE.md).
