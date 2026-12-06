---
"@nanocollective/nanocoder": patch
---

Send the system prompt to the ChatGPT/Codex provider only as the Responses `instructions` field, instead of also adding it to the request input, so each request no longer carries it twice.
