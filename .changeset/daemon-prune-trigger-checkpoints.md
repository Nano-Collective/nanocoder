---
"@nanocollective/nanocoder": patch
---

The daemon now keeps only the newest 20 of the checkpoints it saves before each triggered run, so a busy `file.changed` subscription or a frequent schedule no longer fills `.nanocoder/checkpoints/` with one folder per run. It names them `trigger-<timestamp>` and only deletes checkpoints with that prefix and its `trigger` provider, so checkpoints you save yourself are never pruned, even under a provider called `trigger`. Checkpoints older daemons saved (`checkpoint-<timestamp>` under `trigger`) are left alone; remove them with `/checkpoint delete` if you no longer need them.
