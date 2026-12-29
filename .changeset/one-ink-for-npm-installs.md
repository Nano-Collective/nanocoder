---
"@nanocollective/nanocoder": patch
---

Installing into a project with npm no longer pulls in a second copy of Ink, which left the tabs in the MCP wizard and `/model-database` unresponsive and printed peer-dependency warnings. The published package now requires cross-spawn 7.1.2 or later, and Node.js 22.19 or later, which its HTTP library already needed.
