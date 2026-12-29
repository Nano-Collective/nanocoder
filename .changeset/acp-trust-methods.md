---
"@nanocollective/nanocoder": patch
---

ACP clients can check, grant and revoke directory trust over the connection, with `_nanocoder/trust/status`, `_nanocoder/trust/grant` and `_nanocoder/trust/revoke`, without starting a CLI process. They report and save exactly what `nanocoder trust` does, and nothing the folder defines is loaded. A revoke also ends the sessions open in that folder, without running its `session-end` hooks, disconnects its MCP servers, and stops new sessions from opening there, including in the folder the agent was started in. Part of #2563.
