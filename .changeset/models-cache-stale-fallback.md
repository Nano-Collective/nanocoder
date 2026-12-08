---
"@nanocollective/nanocoder": patch
---

When models.dev cannot be reached, an expired models cache is now used as the offline fallback instead of being thrown away, so pricing, context limits and image support keep working offline. The next start with models.dev reachable fetches fresh data and replaces it. Closes #2514.
