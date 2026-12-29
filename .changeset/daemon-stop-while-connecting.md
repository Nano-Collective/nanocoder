---
"@nanocollective/nanocoder": patch
---

`nanocoder daemon stop` now ends the daemon process while its MCP servers are still connecting. It used to report success and leave the process running where `status` and `stop` could not see it.
