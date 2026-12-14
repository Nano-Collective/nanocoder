---
"@nanocollective/nanocoder": patch
---

MCP stdio servers no longer receive the entire parent environment. A server with any `env` configured now gets the MCP SDK's safe default environment plus only the variables listed in its config, so parent API keys and tokens are no longer leaked to the server. Servers supplied by an ACP client with no env entries no longer inherit the parent environment either.

This is a behaviour change for existing configs that set `env`: proxy, CA and token variables such as `GITHUB_TOKEN` are no longer inherited. To pass a parent variable through, list it explicitly, for example `"GITHUB_TOKEN": "$GITHUB_TOKEN"`. Proxy and certificate variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, plus lowercase `http_proxy`, `https_proxy` and `no_proxy`) are still passed through by default.
