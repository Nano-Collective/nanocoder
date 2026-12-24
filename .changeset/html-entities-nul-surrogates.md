---
"@nanocollective/nanocoder": patch
---

Markdown rendering no longer turns `&#0;` into a NUL byte or a reference such as `&#xD83D;` into half a character. These invalid references are now shown as written, like other invalid ones.
