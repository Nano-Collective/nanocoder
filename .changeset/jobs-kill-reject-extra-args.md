---
"@nanocollective/nanocoder": patch
---

`/jobs kill` now rejects unexpected trailing arguments (for example `/jobs kill all --dry-run` or `/jobs kill <id> --dry-run`) and prints usage instead of stopping running jobs.
