---
"@nanocollective/nanocoder": patch
---

`/clear` now clears the name set with `/rename` from the status bar and starts the `/usage` session cost from zero. A `/rename` made before the first prompt no longer names the conversation that follows `/clear`. The cleared session keeps its saved name. Closes #2503.
