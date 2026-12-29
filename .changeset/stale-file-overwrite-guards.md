---
"@nanocollective/nanocoder": patch
---

`write_file` now refuses a whole-file overwrite when the file changed after the agent read it, including while approval was pending. A file that reappears at a deleted or moved path must be read before it can be overwritten; creating a file at a path that is still absent needs no read.
