---
"@nanocollective/nanocoder": patch
---

Bound read_file responses at whole-line boundaries within the tool output limit, including explicit ranges, and provide a continuation line. Partial reads no longer mark an entire file as already in context. Fixes #2190.
