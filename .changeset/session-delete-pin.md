---
"@nanocollective/nanocoder": patch
---

Add session deletion and pinning to the `/resume` selector (Ctrl+D / Ctrl+P) and through `/resume delete` and `/resume pin`. Deleting the current session now waits for autosave before removing it, and `/resume delete` requires `--force` to delete the live session.
