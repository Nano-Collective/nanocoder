---
'@nanocollective/nanocoder': minor
---

Repeated compaction no longer destroys its own earlier summaries. A second mechanical pass used to read an already-summarised tool result as a short body whose first line was the header the first pass wrote, and replace the summary with an echo of that header; a message is now compressed once per compression strength, and a stronger mode can still reduce it further.

Under `nanocoder.promptLanes`, history now stays stable too: each compaction keeps the summaries before it byte-identical and adds its own after them (folding them back into one once they outgrow a tenth of the context window), the message cap evicts a block at a time instead of one message per turn, and the active plan travels with each message rather than being appended to the system prompt on every task update.
