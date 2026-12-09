---
"@nanocollective/nanocoder": patch
---

`write_file` now refuses a whole-file overwrite when the file changed after the agent read it, including while approval was pending. A path deleted or moved with `file_op` can be recreated or overwritten with `write_file` without another read; approval remains bound to the recreated file's current contents.
