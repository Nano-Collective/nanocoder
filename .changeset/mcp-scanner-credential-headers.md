---
"@nanocollective/nanocoder": patch
---

The project MCP config scanner now reports hardcoded `X-API-Key`, `Cookie` and other key, secret or cookie headers, not only `Authorization` and token headers, and warns when credential headers go to a remote server over plain http or ws. A value counts as an environment reference only when Nanocoder would expand it, so `Bearer $GITHUB_TOKEN` (the documented form) no longer triggers a false warning, while `$$TOKEN`, `$lowercase` and a literal `${VAR:-default}` default are reported. Closes #2693.
