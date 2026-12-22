---
"@nanocollective/nanocoder": patch
---

Drop empty assistant turns after history is converted for the provider. Converted messages store content as an array, so a blank turn became `[{type: "text", text: ""}]` and slipped past the empty-message filter, which made the next request fail with a provider 400.
