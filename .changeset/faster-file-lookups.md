---
"@nanocollective/nanocoder": patch
---

Nanocoder now favours direct, batched reads for known files and avoids creating plan files during lookups in fresh projects. Configured models can start without fetching the model list, and matching ACP sessions reuse the existing client.
