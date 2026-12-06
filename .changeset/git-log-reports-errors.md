---
"@nanocollective/nanocoder": patch
---

`git_log` now reports git's own error when the arguments are rejected, instead of answering "No commits found". A mistyped branch, an invalid revision range or a `grep` git cannot compile came back as an empty history, which read as "this branch has no matching commits" rather than "that branch does not exist". `git_diff` already returned the real error for the same input, so the two tools now agree. A successful log with no matches still says "No commits found".
