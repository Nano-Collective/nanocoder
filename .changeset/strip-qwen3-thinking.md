---
"@nanocollective/nanocoder": patch
---

`stripThinkTags` now removes Qwen3's reasoning block (` thinking` … `<｜end▁of▁thinking｜>`, and the ASCII `<|end_of_thinking|>` form some tokenizers emit) as well as `<think>` / `</think>`. A Qwen3 reply used to show that private reasoning as the answer, and titles, compaction summaries, commit messages and reviews were generated from it. Closes #2617.
