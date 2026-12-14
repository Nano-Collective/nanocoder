---
"@nanocollective/nanocoder": patch
---

Fix Architect mode Revert restoring an intermediate edit when `extendCheckpoint` received the same file under a different path spelling (such as `./src/a.ts`, an absolute path, or a relative path after `cd`). Paths are now resolved against the session working directory and normalized before deduplicating and checking existing snapshots.
