---
"@nanocollective/nanocoder": patch
---

`/compact --restore` no longer replaces the current conversation with another session's pre-compaction history after `/clear` or `/resume`. Those commands also drop `/compact` session overrides such as `--auto-off` and `--threshold`. Closes #2654.
