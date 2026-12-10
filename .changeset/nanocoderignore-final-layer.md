---
"@nanocollective/nanocoder": patch
---

Fix a nested `.gitignore` re-including a directory excluded by `.nanocoderignore` in `find_files` results, including after a `cd` into a subdirectory, where a `.gitignore` between the project root and the current directory could also re-include its files. `.nanocoderignore` is now the last layer for directories too, so its exclusions hold and a directory its `!` rules re-include keeps its subdirectories.
