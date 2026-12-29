---
"@nanocollective/nanocoder": patch
---

An answer that shows a tool call, or any XML or JSON, is no longer taken for one. With a model that has native tool calling, calls in a code block or inline code stay text, markup that names no available tool stays in the answer, and a call written between prose always asks before it runs, in every mode. Models running without native tool calling work as before.
