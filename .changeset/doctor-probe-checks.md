---
"@nanocollective/nanocoder": patch
---

Add opt-in provider, configured-model, and local-tool checks to `/doctor --probe`. Redact credentials, tokens, and query strings from provider and MCP URLs printed by `/doctor` (fixes #1661).

Route doctor provider probes through the configured proxy and provider CA certificate.
