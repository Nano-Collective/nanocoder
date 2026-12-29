---
"@nanocollective/nanocoder": patch
---

Auto-compaction now covers the whole conversation. In sessions longer than `sessions.maxMessages`, the older messages the model no longer saw could be dropped without being summarised or backed up for `/compact --restore`. The tokens a compaction summary uses are also counted in usage, and a prompt that makes more tool calls than the message limit is no longer lost from the request.
