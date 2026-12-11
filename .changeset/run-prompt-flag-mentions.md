---
"@nanocollective/nanocoder": patch
---

Fix `nanocoder run` aborting when the prompt merely mentions `--vscode-port` (e.g. `run "explain the --vscode-port option"`). An unusable `--vscode-port` value inside the prompt is now ignored with a warning instead of exiting, `--acp` only counts before `run`, and `init`'s unknown-option error points at `nanocoder init --help`. Closes #2308.
