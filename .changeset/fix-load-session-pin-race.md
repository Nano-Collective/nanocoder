---
"@nanocollective/nanocoder": patch
---

Preserve concurrent session metadata updates (such as pins and renames) when `loadSession` updates `lastAccessedAt` in `sessions.json`, preventing retention from deleting concurrently pinned sessions.
