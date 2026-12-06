---
"@nanocollective/nanocoder": patch
---

`stripThinkTags` now removes Qwen3's reasoning block, delimited by ` thinking` and `<｜end▁of▁thinking｜>`, as well as the `<think>` / `</think>` pair it already handled. A Qwen3 reply used to show its private reasoning as the answer, and the session title, compaction summary, commit message and `/btw` answer were generated from it. Closes #2617.
