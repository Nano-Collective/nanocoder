---
"@nanocollective/nanocoder": patch
---

`/rewind` and architect mode now capture workspace file changes made through `execute_bash`, restoring edited files and deleting files the command created. Snapshots are bounded by file count, size and timeout; when a workspace is too large to snapshot, the call runs with a visible "Bash changes not tracked" warning and its changes cannot be undone.
