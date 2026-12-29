---
"@nanocollective/nanocoder": minor
---

Provider requests, sign-in, model lists, HTTP MCP servers, `fetch_url` and `web_search` now honour `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` (lowercase forms too). With none of the proxy variables set, nothing changes. Per-provider TLS options (`caCertPath`) and timeouts keep applying through the proxy, and `localhost` and `NO_PROXY` hosts connect directly. Closes #2171.
