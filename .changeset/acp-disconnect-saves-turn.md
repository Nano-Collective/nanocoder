---
"@nanocollective/nanocoder": patch
---

Closing the editor, or stopping the agent, while an ACP session is replying no longer loses the whole turn. The turn is stopped and its prompt, tool calls and results are saved, so the conversation matches the files it already changed.
