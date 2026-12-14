---
"@nanocollective/nanocoder": minor
---

The ranked repository map that `/repomap` shows can now be added to the system prompt with `nanocoder.repoMap: {"enabled": true}`, so the agent starts a session knowing the layout of the codebase. It is off by default. The map is scanned in the background at session start and kept for the session, so the prompt stays byte-identical across turns; its budget (`maxTokens`, default 1024) is clamped to 3% of the context window when the window is known (again after a model switch), a failed or slow scan leaves it out with one warning, it is skipped under the `nano` tool profile, and `/status` shows whether it was sent. Closes #2716.
