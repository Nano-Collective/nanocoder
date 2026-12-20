---
"@nanocollective/nanocoder": patch
---

Session saves now reject stale writes when another Nanocoder process updated the same conversation after this one read it, instead of silently discarding the other process's messages. Autosave shows an export/resume warning when that conflict occurs.
