---
"@nanocollective/nanocoder": patch
---

The ChatGPT/Codex provider now asks the Codex backend which models the signed-in account can use and adds them to the models listed in `agents.config.json`, so newly released models appear, and can be used in `modeProviders`, without editing the config. When the lookup fails, the configured models are used as before.
