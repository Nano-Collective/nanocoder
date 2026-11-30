---
"@nanocollective/nanocoder": patch
---

`<think>` is only stripped where it is reasoning: a tag inside a tool-call argument (XML, `<function=name>` or JSON) is file content and survives, while call-shaped text inside reasoning is removed with it so it is never run. A lone mention of the tag in prose is still kept, so a reply is no longer cut off at the mention. The interactive frontend, which pre-strips the reply, now uses the same tool-call-aware pass.
