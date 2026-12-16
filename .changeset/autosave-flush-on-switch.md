---
"@nanocollective/nanocoder": patch
---

`/resume <other>` and `/clear` no longer lose the last turns of the conversation they leave. The debounced autosave for those turns was dropped by the switch, so reopening the session showed it cut off at the last autosave, usually mid-turn. Both now save the conversation on screen before replacing it. Closes #2540.
