---
"@nanocollective/nanocoder": patch
---

Fix problems found while smoke testing the release: closing the terminal no longer loses the last messages of a session; `fetch_url` returns source code, JSON and plain text unchanged instead of running them through the HTML converter; Esc inside a setup wizard field goes back one step instead of closing the wizard; pasting works in the MCP environment field, the model search and the `/model` filter; `/model` lists the models a signed-in ChatGPT account offers; two windows no longer overwrite each other's `/stats` counts; startup notices such as an invalid `subscribe:` block are visible on the welcome screen and in the daemon log; `/mcp` and `/doctor` list servers that failed to connect; MCP connection errors no longer show credentials from the server URL; zsh completes flags after a subcommand; and the npm package no longer ships test helpers.
