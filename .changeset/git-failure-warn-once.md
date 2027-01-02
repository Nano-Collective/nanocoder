---
"@nanocollective/nanocoder": patch
---

A workspace without git no longer reprints `Git not available for file tracking` after every checkpoint and every ACP tool call. The scan still returns `available: false`, but each workspace now explains itself once, and the line distinguishes a missing git binary from a workspace that simply is not a repository. Closes #2815.
