---
"@nanocollective/nanocoder": patch
---

ACP clients can check, grant and revoke directory trust over the connection, with `_nanocoder/trust/status`, `_nanocoder/trust/grant` and `_nanocoder/trust/revoke`, without starting a CLI process. They report and save exactly what `nanocoder trust` does, and nothing the folder defines is loaded. A revoke also ends the sessions open in that folder and disconnects its MCP servers. Part of #2563.
