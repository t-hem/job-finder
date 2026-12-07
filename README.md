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

Open http://127.0.0.1:7780 and enter the jobs token from your private service.json. The default data directory is ~/.local/share/switchboard-jobs for compatibility with existing installations. Set JOBS_DIR to choose a different directory.

Chromium enables capture and form work. To run agent stages, configure the Switchboard spawner URL in settings and its bearer token in service.json. Switchboard runs as an independent service. The live tailoring bridge remains unfinished.

See [operations](JOBS-OPERATIONS.md), [verification](TESTING.md), and [open release items](JOBS-REVIEW-2026-09-17.md).
