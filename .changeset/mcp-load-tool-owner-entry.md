---
"@nanocollective/nanocoder": patch
---

Fixed an MCP tool loaded on demand taking another server's approval settings when two servers offer the same tool name. The loaded tool now uses the entry of the server its calls go to, so a tool that is always-allowed on one server no longer runs without a prompt on the other. Closes #2599.
