---
"@nanocollective/nanocoder": patch
---

`git_log` and `git_pr` no longer garble a commit whose author name contains `|`. The fields of `git log` are now separated by a NUL byte instead of `|`, so a pipe in an author name or subject can no longer shift the email, date and subject. Closes #2480 and #1588.
