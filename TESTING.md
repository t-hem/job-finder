# Job Finder verification

Run the root setup, build, typecheck and test commands in README.md. Select an installed Chromium with JOBS_BROWSER_EXECUTABLE before running the browser fixtures from this repository root.

~~~sh
node packages/jobs/acceptance/dashboard.mjs
node packages/jobs/acceptance/stage-prompts.mjs
node packages/jobs/acceptance/scheduling.mjs
node packages/jobs/acceptance/review.mjs
node packages/jobs/acceptance/rollout.mjs
node packages/jobs/acceptance/lever.mjs
node packages/jobs/acceptance/ashby.mjs
node packages/jobs/acceptance/greenhouse.mjs
node packages/jobs/acceptance/breezy.mjs
node packages/jobs/acceptance/teamtailor.mjs
node packages/jobs/acceptance/workable.mjs
node packages/jobs/acceptance/personio.mjs
node packages/jobs/acceptance/recruitee.mjs
node packages/jobs/acceptance/rippling.mjs
~~~

The rollout builds a disposable data directory and serves its own fixture employer. For external host integration, use a disposable Switchboard configured to expose its authenticated session API. Real-host crash recovery and real-model tailoring remain open in the [review](JOBS-REVIEW-2026-09-17.md).
