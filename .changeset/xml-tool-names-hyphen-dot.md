---
"@nanocollective/nanocoder": patch
---

The XML tool-call fallback now recognises tool and parameter names that contain `-` or `.` (for example MCP tools such as `server.read-file`). Before, such calls were silently ignored.
