---
"@nanocollective/nanocoder": patch
---

The daemon now keeps only the newest 20 of the checkpoints it saves before each triggered run, so a busy `file.changed` subscription or a frequent schedule no longer fills `.nanocoder/checkpoints/` with one folder per run. Checkpoints you save yourself are never pruned.
