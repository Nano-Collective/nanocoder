---
"@nanocollective/nanocoder": minor
---

A new `thinkingBudget` model parameter (in a `tune` block's `modelParameters`) sizes extended thinking on the native `anthropic` and `google` providers, and `0` turns it off. Thinking controls, including `reasoningEffort`, are no longer sent to models whose models.dev entry has `reasoning: false`. Thanks to @mrigankad. Closes #2717.
