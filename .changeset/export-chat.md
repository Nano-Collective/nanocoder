---
"@nanocollective/nanocoder": minor
---

`/export --chat` writes a Markdown transcript with only your prompts and the assistant's replies, without tool calls, tool output or generated messages. Fenced examples inside a reply are kept. It takes a file name like the plain export, and refuses `--json` or a `.json` file name before writing anything. Closes #2851.
