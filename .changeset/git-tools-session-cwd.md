---
"@nanocollective/nanocoder": patch
---

`git_diff`, `git_add` and `git_log` now resolve a relative path against the session cwd, the way `read_file` and the other file tools do. After a `cd pkg`, `git_diff` with `file: "a.txt"` reports the change to `pkg/a.txt` instead of "No unstaged changes", and `git_add` stages it instead of failing with `pathspec 'a.txt' did not match any files`. Closes #2569.
