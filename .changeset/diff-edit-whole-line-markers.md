---
"@nanocollective/nanocoder": patch
---

`diff_edit` now recognizes SEARCH/REPLACE markers only on complete lines, so long `=` underlines and marker-looking text inside file content no longer corrupt an edit. Indented markers and trailing whitespace remain supported.
