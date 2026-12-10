---
"@nanocollective/nanocoder": patch
---

`/compact --restore` no longer brings back the previous conversation after `/clear` or `/resume`, which replaced the current session's history and saved it under the wrong session. Those commands now also drop `/compact` session overrides such as `--auto-off` and `--threshold`. Fixes #2654.
