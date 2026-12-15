---
"@nanocollective/nanocoder": patch
---

Fix `/export` ignoring everything after the first space in a file name. The words after the command (and after `--json`) are joined back into one path, and one pair of quotes around it is dropped, so `/export my notes.md` and `/export "my notes.md"` both write `my notes.md` instead of silently writing to `my` or to a file with quotes in its name. Closes #2635.
