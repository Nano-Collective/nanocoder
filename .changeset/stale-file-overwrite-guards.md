---
"@nanocollective/nanocoder": patch
---

`write_file` now refuses a whole-file overwrite when the file changed after the agent read it, including while approval was pending. A path deleted or moved during the session can be recreated or replaced with `write_file` without requiring an additional read of that path.
