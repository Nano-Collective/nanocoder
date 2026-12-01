---
"@nanocollective/nanocoder": patch
---

The daemon file watcher now respects project `.gitignore` and `.nanocoderignore` rules alongside default ignore directories so build output changes do not trigger `file.changed` runs. Closes #2491.
