---
"@nanocollective/nanocoder": patch
---

Strip `<think>...</think>` blocks from auxiliary LLM responses in session title generation, conversation compaction summaries, `/commit`, and auto-commit messages so reasoning models do not leak thinking tags into titles, summaries, or commit messages.
