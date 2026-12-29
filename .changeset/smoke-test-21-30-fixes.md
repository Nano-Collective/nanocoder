---
"@nanocollective/nanocoder": patch
---

Several fixes from a manual pass over verify, voice, editors, `/tune` and smaller commands:

- Comments and CI reports from `nanocoder verify` no longer let text written by the model mention people or load images and other media.
- The files nanocoder writes to `.nanocoder/` no longer make a clean repository look dirty, which stopped `nanocoder swarm` and confused `/review`.
- Loading the schema of an MCP tool no longer counts as reading external content, so it does not make later approvals stricter.
- Log lines keep their correlation ids instead of showing `[REDACTED]`.
- Voice: installing Piper works on Apple silicon, the install prompt shows the right download size, and push-to-talk waits for the recording to be complete before transcribing it.
- `/explorer` opens the file you pick from a search instead of showing "No matches found".
- `--no-plain` no longer crashes when stdin is not a terminal, and any `CI` value other than `false` or `0` counts as CI.
- Editors (ACP): a cancelled turn says so, `nanocoder/startWith` affects only the session it was sent for, and replayed messages carry the time they were sent.
- VS Code: Settings shows providers from the global config when the project has its own `agents.config.json`, the `@` list leaves out nanocoder's internal file copies, and resumed chats show the original message times.
- `/tune`: Esc in a sub-menu goes back and keeps your changes, Top K reaches OpenAI-compatible providers, and the notice about tool calls says when JSON or XML was your choice.
- `/firewall protect` accepts a quoted pattern, and `unprotect` says when a pattern is not on the list.
- `/init` rejects unknown options, `/memory add -c codingStyle` keeps the category as written, and several image paths in one message are numbered in order.
- The review header no longer says "completed" when the review still needs a target.
