---
"@nanocollective/nanocoder": patch
---

`/export` and `/share` no longer put a broken character in the file name when the first message is long and the 40-character cut lands inside a character that takes two UTF-16 units, such as some CJK letters.
