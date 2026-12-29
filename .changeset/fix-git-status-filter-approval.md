---
"@nanocollective/nanocoder": patch
---

The read-only git tools (`git_status`, `git_diff`, `git_log`) no longer run commands named in the repository's git config: `clean`, `process` and `smudge` filters, submodule filters, and `gpg.program` through `log.showSignature`. File tools now ask before writing under `.git/` in auto-accept and architect mode, including through a symlink. `git_status` and `git_diff` no longer report uncommitted edits inside a submodule, only a changed submodule commit.
