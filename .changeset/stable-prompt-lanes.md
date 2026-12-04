---
'@nanocollective/nanocoder': minor
---

New `nanocoder.promptLanes` option (default `false`) keeps the system prompt and tool schemas identical for a whole session, so local backends keep their KV cache. `AGENTS.md`, a `systemPrompt` file and the date are read once per session, and switching mode no longer rewrites the prompt or the tool list: the mode and its guidance travel with each message, and tools the mode does not permit are still refused when called.
