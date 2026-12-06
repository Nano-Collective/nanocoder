---
"@nanocollective/nanocoder": patch
---

`/copy code` can now pick which block to copy: `/copy code 2` copies the second block of the last response, negative numbers count from the end (`-1` is the last), and `/copy code all` copies every block separated by a blank line. A bare `/copy code` still copies the last block. An out-of-range number says how many blocks the response has.
