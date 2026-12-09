---
"@nanocollective/nanocoder": patch
---

`find_files` and `search_file_contents` now apply the project root's `.gitignore` and `.nanocoderignore` after a `cd` into a subdirectory, and `search_file_contents` no longer fails when given a path above the current directory, such as the project root. Closes #2471.
