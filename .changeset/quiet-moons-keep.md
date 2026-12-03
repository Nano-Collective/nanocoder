---
"@nanocollective/nanocoder": patch
---

`<think>` is only stripped where it is reasoning: a tag inside a tool-call argument (XML, `<function=name>` or JSON) is file content and survives, while call-shaped text inside reasoning is removed with it so it is never run. A reasoning block that mentions the tag again stays one block, and an unclosed `<think>` still suppresses the rest of the reply, so unfinished reasoning can never run. The interactive frontend, which pre-strips the reply, now uses the same tool-call-aware pass.
