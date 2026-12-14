---
'@nanocollective/nanocoder': minor
---

`nanocoder.promptLanes` is now on by default, so local backends reuse their prompt cache across mode switches out of the box. Set it to `false` to go back to per-mode tool lists. `/compact` now keeps earlier compaction summaries byte-identical like automatic compaction does, `/retry` no longer replays a compaction summary as the last user message, and a compacted session keeps its title instead of being renamed after the summary.
