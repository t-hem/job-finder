# To do

Deferred work, newest first. Each item says why it waits.

## Sending applications

Waiting until a few applications have been sent by hand and checked.

- **Allow submitting per site.** Each site has a policy (`source_policies`) created on its first
  fill with `submit: false`, so a send there is refused in every mode. Add a way on the Settings
  page to review a site's policy and allow submitting (and, separately, unattended submitting:
  `restrictions.autoSubmit`), Greenhouse first.
- **Send in the background in automatic mode.** Today only the Send button on an approved
  application sends; nothing sends by itself, even in automatic mode. Add a worker pass that sends
  approved applications (and, where the site allows unattended sending, auto-approved ones),
  within each site's daily limit (`restrictions.maxPerDay`), one at a time, stopping on any
  unknown outcome.
- **A first real send checks revealed questions.** Sending reads the page again and fills
  questions an earlier answer revealed from the approved answers (or sends nothing). This is
  covered by review only; watch the first Greenhouse send that has one (the race question).
