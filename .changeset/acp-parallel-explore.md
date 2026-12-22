---
"@nanocollective/nanocoder": patch
---

ACP runs independent built-in read-only explore requests in parallel, up to five at a time. Tool checks stay in place, results stay in request order, and a single reviewer can be stopped without losing the others.
