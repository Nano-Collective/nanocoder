---
"@nanocollective/nanocoder": patch
---

`/commands create refactor/dry` now creates `.nanocoder/commands/refactor/dry.md`, which loads as `/refactor:dry`, instead of closing the app with an `ENOENT` error. `/agents create` and `/tools create`, which don't support folders, now show an error for such names, and none of the three accept `..`, so a new file can no longer land outside its `.nanocoder/` folder. Closes #2876.
