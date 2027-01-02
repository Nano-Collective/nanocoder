---
"@nanocollective/nanocoder": patch
---

`/rewind` no longer deletes a binary file that `file_op` moved: undoing the move puts it back. A move that cannot be undone, such as one of a symbolic link, is left out of `/rewind` with a warning.
