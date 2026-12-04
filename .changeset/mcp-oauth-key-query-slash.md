---
"@nanocollective/nanocoder": patch
---

Fix `mcpOAuthCredentialKey` stripping a trailing `/` from query parameters on root-path MCP server URLs, preventing credential key collisions between distinct endpoints.

Existing `mcp-oauth-credentials.json` entries saved before this fix cannot be automatically disambiguated because the original URL is not stored. Users with a root-path MCP server URL whose query string ends in `/` must sign in again with `/mcp login <server>`; any credential already stored under the old truncated key (without the trailing `/`) belongs to that earlier login and should be removed if the non-slash URL is not trusted for it.
