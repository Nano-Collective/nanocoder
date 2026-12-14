---
"@nanocollective/nanocoder": patch
---

The Together AI template in the `/settings providers` wizard now defaults to `deepseek-ai/DeepSeek-V4.1-Flash-1017`. The previous default, `deepseek-ai/DeepSeek-V4-Pro-0813`, was retired by Together on 2026-12-09, so a new setup that accepted it would fail on its first request. Existing configurations are not changed.
