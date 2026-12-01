---
"@nanocollective/nanocoder": patch
---

Fix a nested `.gitignore` re-including a directory excluded by `.nanocoderignore` in file listings. `.nanocoderignore` is now checked last for directories too, so its exclusions hold and its `!` rules still re-include directories git ignores.
