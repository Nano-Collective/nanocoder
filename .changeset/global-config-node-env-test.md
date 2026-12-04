---
"@nanocollective/nanocoder": patch
---

`NODE_ENV=test` in the environment, from a project `.env` or a CI job, no longer hides every provider and MCP server from your global config folder. The test suite now isolates itself with its own `NANOCODER_SKIP_GLOBAL_CONFIG` flag, which a project `.env` cannot set. Closes #2499.
