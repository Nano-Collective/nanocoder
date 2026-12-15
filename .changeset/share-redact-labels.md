---
"@nanocollective/nanocoder": patch
---

`nanocoder share` now redacts the provider and model labels and every tool-call id and name, not just the message text and tool arguments. A credential used to build a provider entry, an MCP server name or a tool-call id was written to the shared file as-is, and the notice beside it could still say no secrets were found. Redaction is now a single pass over the finished payload, so a field added to it later is covered too.
