---
"@nanocollective/nanocoder": patch
---

`models.dev` lookups now fall back to an expired on-disk cache when the API cannot be reached, preserving model pricing, context limits, and vision metadata offline. Closes #2514.
