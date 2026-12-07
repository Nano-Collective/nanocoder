---
"@nanocollective/nanocoder": patch
---

Fix `/export` ignoring everything after the first space in a file name. Slash-command arguments now honour double quotes, single quotes and backslash-escaped spaces, so `/export "my notes.md"` and `/export ~/Documents/Work\ Notes/chat.md` write to the intended path, and `/export my notes.md` joins the unquoted words back into one file name instead of silently writing to `my`. Closes #2635.
