---
"@nanocollective/nanocoder": minor
---

The tool approval prompt has a new answer, "Yes, and don't ask again this session". It approves an exact `execute_bash` command, a file tool inside one folder, or another tool, for the rest of the conversation. Session approvals are never offered or applied for prompts raised by external content, deletes and overwrites, changes outside the project, or plan mode; `/status` lists them, `/approvals` lists them numbered and revokes one or all, and `/clear`, `/resume` and `/fork` forget them. ACP clients get the same session approval as an `allow_always` option.
