---
"@nanocollective/nanocoder": patch
---

Concurrent ChatGPT/Codex requests now share a single in-flight OAuth token refresh per refresh token so single-use refresh tokens are not spent multiple times, and the Codex provider re-reads credentials from disk when a refresh fails with `invalid_grant` / `refresh_token_reused` after another process rotated them. Closes #2513.
