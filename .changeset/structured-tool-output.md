---
"@nanocollective/nanocoder": minor
---

Add an opt-in `structuredToolOutput: "json_schema"` provider setting. With tune set to the JSON tool fallback, Nanocoder builds one schema for the `{name, arguments}` envelope and sends it as `response_format`, so local servers can constrain decoding instead of relying on the parser alone. The `{"response": "..."}` final answer is unwrapped as it streams, so the raw JSON wrapper never reaches the TUI or `--plain`. Off by default; a server that rejects the parameter is retried with prompt-only parsing after one warning. Closes #2729.
