---
"@nanocollective/nanocoder": patch
---

`/commands create refactor/dry` now creates the command `/refactor:dry`. Before, the app closed with an `ENOENT` error because the `refactor/` folder was never created. `/agents create` and `/tools create` now show an error if the name has a folder in it, and all three refuse names with `..`. Closes #2876.
