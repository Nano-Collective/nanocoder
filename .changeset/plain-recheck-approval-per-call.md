---
"@nanocollective/nanocoder": patch
---

Fix the plain runtime (`nanocoder run` with `--plain`, `--json`, in CI or with piped input) running a whole batch of tool calls on approval decided before any of them ran. Approval is now re-checked right before each call, as the interactive runtime does, so two `file_op` moves onto the same new file in one response stop with "tool approval required" before the second one overwrites the first. Thanks to @SamanPandey-in. Closes #2600.
