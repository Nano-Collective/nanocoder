---
"@nanocollective/nanocoder": patch
---

Background execute_bash jobs no longer move the session cwd when they exit. A `cd` inside a background job used to apply to the session whenever the job finished, silently repointing every later relative path; the captured cwd is now ignored for background jobs, while foreground `cd` keeps persisting as before.
