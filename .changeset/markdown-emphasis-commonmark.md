---
"@nanocollective/nanocoder": patch
---

Follow CommonMark flanking rules for `*` and `**` emphasis, skip intraword `*` and `**` delimiters between alphanumerics such as `2**10` and `char*ptr`, and render thematic breaks like `* * *` as horizontal rules instead of bullet list items.
