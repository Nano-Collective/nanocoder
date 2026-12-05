---
"@nanocollective/nanocoder": minor
---

`/copy code` can now pick which code block to copy: `/copy code 2` copies the second block of the last response (negative numbers count from the end, so `-1` is the last), and `/copy code all` copies every block, separated by a blank line. Plain `/copy code` still copies the last block. When the response has more than one block, the message names the one copied (`Copied code block 2 of 3`), and a number past the end says how many blocks there are. Closes #2573.
