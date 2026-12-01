---
"@nanocollective/nanocoder": patch
---

Stop the directory trust prompt from claiming a folder was added to the trusted list when saving the preferences failed (read-only config folder, disk full). Trust still applies for the session, and a warning now explains that the entry was not saved. Fixes #2498.
