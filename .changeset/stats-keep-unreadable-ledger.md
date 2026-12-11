---
'@nanocollective/nanocoder': patch
---

A stats ledger that is corrupt or was written by a newer Nanocoder is no longer wiped on the next flush. The original file is left byte-identical and copied to `stats.json.bak` once, with a single warning that explains how to recover, so lifetime totals stay recoverable. Closes #2206.
