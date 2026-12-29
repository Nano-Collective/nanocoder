---
"@nanocollective/nanocoder": patch
---

Subagents work on models without native tool calling: the tool definitions and call format are now in their prompt when a provider sets `disableTools`, a model is listed in `disableToolModels`, or `/tune` picks XML or JSON tool calls. Before, they had to guess the syntax.
