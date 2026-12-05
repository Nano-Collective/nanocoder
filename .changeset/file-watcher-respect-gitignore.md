---
"@nanocollective/nanocoder": patch
---

The daemon file watcher now respects the workspace's `.gitignore` (and `.nanocoderignore` / default build directories via `loadGitignore`) in addition to `.git`, `node_modules`, and `.nanocoder`, so build output in ignored directories such as `dist/`, `build/`, `.next/`, `.venv/`, and `target/` no longer triggers `file.changed` runs. Closes #2491.
