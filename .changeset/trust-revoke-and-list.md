---
"@nanocollective/nanocoder": patch
---

`nanocoder trust --list` shows the folders that have saved trust (add `--json` for machine output), and `nanocoder trust --revoke [<path>]` removes the saved trust for the current folder or for a path, including a folder that no longer exists, so it is asked about again. Neither starts Nanocoder in the folder or reads its config. Part of #2563.
