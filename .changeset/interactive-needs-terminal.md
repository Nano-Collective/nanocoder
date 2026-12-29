---
"@nanocollective/nanocoder": patch
---

Starting an interactive session without a terminal on stdin (`nanocoder < /dev/null`) now explains the problem and points at `nanocoder run` instead of printing a stack trace.
