---
"@nanocollective/nanocoder": patch
---

`find_files` no longer fails when a filename contains a newline. The file list is now read from ripgrep with NUL separators, so such a name stays one path instead of being cut in two and handed to the resolver as a fragment. Closes #2479.
