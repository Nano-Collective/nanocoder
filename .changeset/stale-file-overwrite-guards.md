---
"@nanocollective/nanocoder": patch
---

`write_file` now refuses a whole-file overwrite when the file changed after the agent read it, including while approval was pending. A recreated path can be overwritten without another read after its replacement contents are previewed; changes made after that preview still block the write.
