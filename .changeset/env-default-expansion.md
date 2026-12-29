---
"@nanocollective/nanocoder": patch
---

`${VAR:-default}` in config files now expands its default like the shell does. A default can reference another variable (`${API_URL:-$FALLBACK_URL}`) or nest another default (`${A:-${B:-http://localhost:8080}}`), where before both were used as literal text. Use `$$` for a literal `$` in a default. The MCP credential check reads defaults the same way, so a default that only points at another variable is no longer reported as a hardcoded credential. Closes #2691.
