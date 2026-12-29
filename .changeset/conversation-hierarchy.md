---
"@nanocollective/nanocoder": patch
---

Split prompts, replies, and tool lines so a long session is easier to scan. Prompts and replies share one layout: a label, the text beside a left rule in its own colour, then the token count, without the extra blank lines inside the rule. Tool activity sits indented, on one line. Closes #951.
