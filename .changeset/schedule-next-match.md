---
"@nanocollective/nanocoder": minor
---

`/skills schedule` shows when each cron subscription matches next, in local time with the UTC offset in force on that date, for example `Next match: Mon 2027-01-04 09:00 UTC+01:00`. An entry whose next match cannot be calculated says `Next match unavailable`. The view still works without the daemon and starts no jobs. Closes #2849.
