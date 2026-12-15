---
'@nanocollective/nanocoder': patch
---

Stop stream token callbacks once a chat request is cancelled. Text buffered at the moment of the cancel is still delivered, so the interrupted reply that is kept is complete.
