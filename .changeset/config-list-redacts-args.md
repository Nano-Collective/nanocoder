---
"@nanocollective/nanocoder": patch
---

`nanocoder config list` and `config show` no longer print credentials held in MCP server arguments (such as `--header "Authorization: Bearer ..."`) or the expanded values of `$VAR` references in provider settings.
