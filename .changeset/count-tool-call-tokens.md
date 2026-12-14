---
"@nanocollective/nanocoder": patch
---

Token counts now include the names and arguments of a message's tool calls. An assistant turn that only calls tools, such as a `write_file` carrying a whole file, used to count as a few tokens, so the context percentage, `/usage` and auto-compact under-counted long tool-heavy sessions. Closes #2512.
