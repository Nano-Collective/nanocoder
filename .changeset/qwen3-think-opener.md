---
"@nanocollective/nanocoder": patch
---

Reasoning is stripped from a Qwen3 reply whichever marker it uses: the block may open with the fullwidth `＜｜think｜＞` as well as the classic ` think`, and close with `＜｜end▁of▁thinking｜＞` or `</think>`. A reply that is cut off mid-thought, or that leaves a closing marker on its own, no longer leaks its reasoning into the answer. Closes #2617.
