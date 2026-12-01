---
"@nanocollective/nanocoder": patch
---

Fix `mcpOAuthCredentialKey` stripping a trailing `/` from query parameters on root-path MCP server URLs, preventing credential key collisions between distinct endpoints.
