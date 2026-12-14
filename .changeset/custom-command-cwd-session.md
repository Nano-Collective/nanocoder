---
"@nanocollective/nanocoder": patch
---

`{{cwd}}` in custom commands now expands to the session's working directory instead of the directory the process was launched from, so it follows a `cd` and the folder an ACP session was opened for.
