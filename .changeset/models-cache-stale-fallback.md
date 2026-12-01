---
"@nanocollective/nanocoder": patch
---

When models.dev cannot be reached, an expired models cache is now used as the offline fallback instead of being thrown away, so pricing, context limits and image support keep working offline. A fresh fetch still replaces it as soon as models.dev is reachable. Closes #2514.
