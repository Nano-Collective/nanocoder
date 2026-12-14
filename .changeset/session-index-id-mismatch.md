---
"@nanocollective/nanocoder": patch
---

The session index rebuild no longer lists a session file whose inner `id` differs from its file name, which could not be resumed (`loadSession` returned null). Closes #2686.
