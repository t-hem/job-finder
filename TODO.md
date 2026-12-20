# To do

Deferred work, newest first. Each item says why it waits.

## Board finder

Waiting until the finder has been run by hand a few times and its results look right.

- **Run the finder on a schedule.** Today each harvest and check is a button (or API call).
  HN's thread is monthly and Common Crawl's index changes with each crawl, so a monthly HN run
  and a weekly Common Crawl page would do; checks could follow each harvest.
- **Recognise boards on new ATSs** (Gem, Pinpoint, Polymer, BambooHR) once an adapter exists for
  one, so the finder proposes them too.

## Sending applications

Waiting until a few applications have been sent by hand and checked.

- **Unattended sending per site.** Sending is allowed per site from the Sources page; there is no
  control yet for `restrictions.autoSubmit` (needed only once the background sender exists).
- **Send in the background in automatic mode.** Today only the Send button on an approved
  application sends; nothing sends by itself, even in automatic mode. Add a worker pass that sends
  approved applications (and, where the site allows unattended sending, auto-approved ones),
  within each site's daily limit (`restrictions.maxPerDay`), one at a time, stopping on any
  unknown outcome.
- **A first real send checks revealed questions.** Sending reads the page again and fills
  questions an earlier answer revealed from the approved answers (or sends nothing). This is
  covered by review only; watch the first Greenhouse send that has one (the race question).
