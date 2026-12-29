---
"@nanocollective/nanocoder": patch
---

When two MCP servers offer a tool with the same name, the one configured first now always handles it. Before, it was whichever server finished connecting last, so the tool and its approval rule could change between launches.
