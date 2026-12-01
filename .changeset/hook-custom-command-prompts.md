---
"@nanocollective/nanocoder": patch
---

The `user-prompt-submit` hook now also runs on the prompt a custom command or MCP prompt expands to, and on text a built-in command submits to the model (`/retry`, and the name in `/agents`, `/skills`, `/commands` and `/tools` `create`), just before it goes to the model. A hook that blocks a prompt can no longer be bypassed by wrapping the prompt in a custom command, and pending `session-start` context is added to the expanded prompt the same way as for a typed one. This covers `--acp` sessions too. Built-in slash commands that never send text to the model are unaffected.
