# Jobs client

A static single-page client served by the jobs service.
- `npm --prefix packages/jobs-ui run build` copies `src/` to `dist/`. There are no
  dependencies and no build tooling.
- There is no login and nothing is kept in browser storage: the service only answers on this
  machine and through `tailscale serve` (see the root README).
- Server-supplied text is always rendered as text, never as HTML.

Pages (hash routes):

- **Applications** (`#/`): every open application (a work item), most recently updated first.
  - Each row shows its current stage and what it is waiting on you for.
  - Filter to "only what needs me".
  - Bulk actions: tailor, approve, skip, and a **lazy pass**. Approve (the ticked applications)
    and Lazy pass (every application shown) take each one's next step: an approval waiting on
    you is given, and an application already approved is sent. One step per click; both ask
    first with the counts. Each lazy approval is recorded as such.
  - An application being sent shows "Sending…" until the employer's answer is in.
- **History** (`#/history`): submitted, rejected and skipped applications.
- **Application** (`#/app/:id`):
  - its review settings (default, required or auto, per kind);
  - what waits on you, with approve, lazy-pass, deny and send buttons;
  - the agent stage in flight (start, resume in a new session, hand off, retry, cancel);
  - the **stage history** table (one row per stage entered: by whom, how long it took, the
    outcome, what produced it, the result and its artifacts);
  - résumés, prepare, the application attempt, the posting, decisions and the event log.
- **Stage** (`#/stage/:id`): sessions, tool calls, spawner requests and responses, the
  instructions sent, and the submitted result.
- **Stats** (`#/stats`): per stage, how many applications entered it, how many are in it now,
  the median time, and the outcomes. All of it comes from the stage history.
- **Answers** (`#/answers`): the answer bank. Each question has a scope (everywhere, per
  company or per application); company- and posting-specific answers are listed under it.
  Filter to the questions waiting on you, including ones the answering agent declined.
  Questions the bank answered from the same question asked elsewhere say so; answers the
  model suggested are listed first, filled in and marked, and count only once you Save them.
- **Sources**, **Library**, **Activity** and **Settings** (mode, reviews, Switchboard address,
  agents at once, idle minutes, auto-resume, and the stage prompts in use).
- A banner appears when a send hits a CAPTCHA you need to solve in the visible browser window,
  or waits for a code the site emailed (entered there, unless the code inbox finds it first).
- An application's Agent card says when Switchboard has not started its stage yet, and why.
- Library: per kind of résumé, how many bullets are usable and held back; each bullet's
  readiness and which kinds may use it (a change is a new revision); the raw editors; import
  shows its summary and warnings.
- Tailoring asks which kind of résumé to build, with the recommendation preselected. A résumé
  review shows each rewrite beside the approved wording, with the checks' findings and the
  evidence, and **Use approved wording** reverts one; a lazy pass takes the rewrites, flagged
  ones included, apart from those you set back to the approved wording.
- A possible duplicate (the same company and title elsewhere, with near-identical text) is
  listed under "waiting on you" with **Same job** and **Different jobs**; the lazy pass skips it.

Acceptance: `dashboard.mjs`, `review.mjs`, `capture.mjs`, `library.mjs`, `records.mjs` and `scaffold.mjs` in
`packages/jobs/acceptance` drive these pages in Chromium when `JOBS_BROWSER_EXECUTABLE` is set.
