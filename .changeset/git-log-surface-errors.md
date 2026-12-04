---
"@nanocollective/nanocoder": patch
---

Stop swallowing `git log` errors in `getCommits` so `git_log` reports invalid branches, ranges, and grep patterns instead of `"No commits found"`. Fixes #2572.
