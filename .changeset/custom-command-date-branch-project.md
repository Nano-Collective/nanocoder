---
"@nanocollective/nanocoder": minor
---

Custom commands can now use `{{date}}` (today's local date as `YYYY-MM-DD`), `{{branch}}` (the current git branch, empty outside a repository or on a detached HEAD) and `{{project}}` (the project folder's name), so a changelog, standup or review command no longer has the model look them up or guess the date. A command that already declares a parameter with one of these names keeps it. Closes #2574.
