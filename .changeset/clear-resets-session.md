---
"@nanocollective/nanocoder": patch
---

`/clear` now starts a fresh session in the status bar and in `/usage`: the name set with `/rename` is cleared, so the new conversation is titled from its first prompt, and the session cost no longer includes the cleared conversation's calls. The cleared session keeps its saved name. Closes #2503.
