---
"@nanocollective/nanocoder": patch
---

Fixed `/jobs kill` ignoring extra arguments. `/jobs kill all --dry-run` stopped every running background job. The command now takes exactly one target, and anything after it shows the usage message and stops nothing.
