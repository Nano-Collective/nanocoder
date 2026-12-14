---
"@nanocollective/nanocoder": patch
---

Two `nanocoder daemon start` calls in the same tick now give one daemon and one `Daemon already running for <root>` error. The lockfile is claimed with an exclusive create before the watcher and IPC server start, so the second start is refused up front instead of failing later with a raw `listen EADDRINUSE`, and on macOS/Linux it can no longer take over the first daemon's socket. Closes #2490.
