---
"@nanocollective/nanocoder": patch
---

`git_log` now reports git's own error for a failed `git log` (an unknown branch, an invalid range, or a pattern git cannot compile) instead of answering "No commits found". An empty history is only reported when `git log` succeeds and returns no commits.
