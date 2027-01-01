---
"@nanocollective/nanocoder": minor
---

`/checkpoint show <name>` lists the files a saved checkpoint would restore, the files a restore would remove, the files that were skipped with the reason, and how many the 50-file limit left out. It reads the saved metadata only, so nothing is restored, backed up or changed. Closes #2848.
