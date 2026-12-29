---
"@nanocollective/nanocoder": minor
---

`/compact` now takes focus text for the LLM summary, for example `/compact keep the auth decisions`. Words that are not flags or `?key=value` overrides are trimmed to 500 characters and added to the summariser's prompt as fenced guidance, for that compaction only. A new `autoCompact.instructions` config option gives guidance to auto-compact and to `/compact` runs without focus text. The mechanical strategy ignores focus text and says so, and a mistyped flag such as `--prevew` is still rejected. Closes #2708.
