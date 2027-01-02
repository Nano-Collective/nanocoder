---
"@nanocollective/nanocoder": patch
---

`/rewind` now keeps the checkpoint for files that could not be restored (narrowed to the failed paths) so the restore can be retried once the blocking condition is resolved, instead of discarding the saved copy.
