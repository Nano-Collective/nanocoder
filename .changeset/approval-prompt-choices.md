---
"@nanocollective/nanocoder": minor
---

The tool approval prompt has two new answers. "No, and tell the agent what to do instead" sends a short note back to the model as the declined call's result, and the turn carries on so it can change course instead of stopping. "Yes, and don't ask again this session" approves an exact `execute_bash` command, a file tool inside one folder, or another tool, for the rest of the conversation. Session approvals are never offered or applied for prompts raised by external content, deletes and overwrites, changes outside the project, or plan mode; `/status` lists them, `/approvals` lists them numbered and revokes one or all, and `/clear`, `/resume` and `/fork` forget them. ACP clients get the same session approval as an `allow_always` option. Closes #2714.
