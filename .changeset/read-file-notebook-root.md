---
"@nanocollective/nanocoder": patch
---

Fix `read_file` on `.ipynb` notebooks calling an unimported `getProjectRoot()`, which broke the build; notebook paths are now checked against the working roots like every other read.
