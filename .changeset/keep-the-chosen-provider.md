---
"@nanocollective/nanocoder": patch
---

When the provider you saved or requested can't be used, Nanocoder now stops and says why instead of silently sending your prompts to another configured provider and saving that one as your default. With no saved choice it still starts on the first provider that works, tells you why the others were skipped, and doesn't save it until you pick it. Hosts ending in `.lan`, `.internal` and `.home.arpa` now count as local, so self-hosted servers there keep working without an API key.
