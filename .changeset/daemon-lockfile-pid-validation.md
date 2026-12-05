---
"@nanocollective/nanocoder": patch
---

A daemon lockfile whose `pid` is zero, negative or not an integer is now treated as invalid instead of being reported as a running daemon.
