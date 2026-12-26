---
"@nanocollective/nanocoder": minor
---

`/copy prompt` copies the last prompt you wrote to the clipboard, with its line breaks. It skips generated follow-ups, compaction summaries and notices, leaves out the context Nanocoder adds to each turn, and uses the same clipboard routes as `/copy`. With no prompt to copy it shows a warning and leaves the clipboard alone. Closes #2853.
