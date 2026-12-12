---
"@nanocollective/nanocoder": patch
---

Custom tools run through cmd.exe now keep an argument that ends with a backslash, such as `C:\dir\`, as one argument. The backslashes before the closing quote (and before an embedded quote) are doubled, so the quote no longer gets escaped and the value no longer merges with the next argument. Closes #2689.
