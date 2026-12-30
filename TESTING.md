# Job finder verification

With Node 22.23.2 selected, from the repository root:

~~~sh
npm run build        # service and dashboard; the browser tests use the built dashboard
npm run typecheck
npm test             # unit and integration tests (node:test), no network, no browser
~~~

## Acceptance scripts

Each script starts its own disposable data directory and loopback fixture sites; none touches
`data/` or a real employer. Point them at an installed Chrome:

~~~sh
export JOBS_BROWSER_EXECUTABLE=/usr/bin/google-chrome
for f in scaffold capture library dashboard review scheduling stage-prompts records forms email-code submission rollout \
         lever ashby greenhouse breezy teamtailor workable personio recruitee rippling; do
  node packages/jobs/acceptance/$f.mjs || echo "FAIL $f"
done
~~~

| Script | Covers |
| --- | --- |
| `scaffold`, `dashboard`, `review`, `library`, `capture`, `records` | The dashboard in Chrome: settings, applications, reviews and lazy pass, answer bank, library, posting capture, records and exports. |
| `scheduling` | Source scheduling, run-now, pause, restart persistence. |
| `stage-prompts` | Stage prompts are read from `packages/jobs/stage-prompts/` and listed by the API. |
| `forms`, `submission`, `rollout` | Form filling with no submission, the send boundary, unknown outcomes and reconciliation, end to end on a fixture employer. |
| `email-code` | A send that needs an emailed code on a page that posts by script: after the code press, an error or CAPTCHA on the same page leaves the send unconfirmed, never "nothing was sent". |
| `lever` … `rippling` | Each ATS adapter prepares and sends a local form built to match that ATS's real layout and behaviour (cookie dialogs, React-style inputs, generated ids). Nothing contacts the ATS. |
| `switchboard-draft` | Not part of the regular run: a private Switchboard, tmux and Pi with a scripted model. Needs `SWITCHBOARD_HOST_ENTRY` and `PI_BIN`. |

## Live checks

These touch real services and are run deliberately, not in the loop:

- **Agent stages through the live Switchboard**: a throwaway `JOBS_DIR` on port 7780 with one
  fixture posting in `draft` mode; the assemble stage ran on the real model over the tailnet
  (2026-12-09). The first runs through Switchboard's Harness Bridge completed on the live
  service (2026-12-24).
- **Real sends**: since 2026-12-20, applications have been sent for real from the dashboard
  (Greenhouse, including an emailed code read from the code inbox, and Breezy among others).
- **ATS read-only checks**: adapters were checked against live boards by reading postings and
  forms only; nothing was filled or submitted.
