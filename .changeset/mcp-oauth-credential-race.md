---
'@nanocollective/nanocoder': patch
---

MCP OAuth credential saves no longer overwrite each other when several Nanocoder processes (another terminal, the VS Code extension, a parallel `run`) log in or refresh tokens at the same time. A session whose refresh token was already replaced by another session picks up the new login instead of deleting it.
