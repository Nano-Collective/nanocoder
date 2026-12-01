---
"@nanocollective/nanocoder": patch
---

Message token counting now includes `tool_calls` across all tokenizers (`FallbackTokenizer`, `GenericTokenizer`, `LlamaTokenizer`, and `OpenAITokenizer`), and the message token cache key now incorporates serialized `tool_calls` so tool-heavy assistant turns are counted accurately for context percentage, `/usage`, and auto-compaction. Closes #2512.
