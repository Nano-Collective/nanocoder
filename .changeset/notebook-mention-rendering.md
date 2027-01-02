---
"@nanocollective/nanocoder": patch
---

An `@`-mention of a `.ipynb` notebook now uses the same cell-by-cell rendering as `read_file`, with binary outputs such as plot images reduced to an `[image/png omitted, N JSON bytes]` line and the notebook revision included for `edit_notebook`. Previously the raw notebook JSON was inlined, so one saved plot could add tens of thousands of tokens to the prompt. A line range on a notebook mention now explains that cell ranges go through `read_file`. Closes #2781.
