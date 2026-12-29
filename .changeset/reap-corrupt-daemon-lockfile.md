---
"@nanocollective/nanocoder": patch
---

An empty or corrupt `daemon.json` lockfile is now treated as stale and removed (after a short grace period), so `nanocoder daemon start` can recover instead of getting stuck.
