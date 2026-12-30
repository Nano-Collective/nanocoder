---
"@nanocollective/nanocoder": patch
---

Custom commands can now use `{{date}}` (local date as YYYY-MM-DD), `{{branch}}` (the session folder's git branch, empty outside a repository or on a detached HEAD) and `{{project}}` (the project folder's name). A parameter a command declares with the same name still takes priority. Closes #2574.
