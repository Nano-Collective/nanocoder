---
"@nanocollective/nanocoder": patch
---

Path-scoped `pre-tool-use` hooks now match the destination of file copy and move operations, so they can veto a copy or move into a protected path. Copy and move hooks also receive `NANOCODER_DESTINATION`.
