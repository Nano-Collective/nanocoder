---
"@nanocollective/nanocoder": patch
---

Path-scoped hooks now match the destination of file copy and move operations, so pre-tool-use hooks can veto changes to protected paths. Copy and move hooks also receive `NANOCODER_DESTINATION`.
