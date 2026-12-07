---
"@nanocollective/nanocoder": patch
---

`write_file` now refuses a whole-file overwrite when the file changed after the agent read it, including while approval was pending. A path deleted or moved during the session can be recreated with `write_file` while it remains absent; if a file appears at that path again, the agent must read it before overwriting it.
