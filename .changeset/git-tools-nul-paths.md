---
"@nanocollective/nanocoder": patch
---

`git_status`, `git_add` and `git_commit` now read NUL-separated status and diff output, so paths with spaces or non-ASCII characters keep their real names and line counts.
