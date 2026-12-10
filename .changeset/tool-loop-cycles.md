---
"@nanocollective/nanocoder": minor
---

Two loop guards catch stuck runs the repeat cap could not see. A model that alternates two tool calls, or rotates three, never repeats a signature back to back, so `maxRepeatedToolCalls` stayed quiet while it burned the turn budget: `nanocoder.retries.maxCycleTurns` (default 6) now watches the last turns for a 2- or 3-call pattern coming round again, results included, so three polls whose output keeps moving are left alone. A model that rewrites the search text of a failing edit on every attempt changes its call signature each time, so `nanocoder.retries.maxFailuresPerTarget` (default 3) counts consecutive failures keyed on tool, path and error text instead. Either guard nudges the model once before it pauses or stops, both say which of them fired in the TUI and in the run report, and both stop headless and ACP runs with a message that says what to re-read. Setting either to 0 disables it.
