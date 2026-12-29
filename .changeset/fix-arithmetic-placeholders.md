---
"@nanocollective/nanocoder": patch
---

Reject custom tool placeholders inside POSIX arithmetic/test contexts (`$(( ))`, `(( ))`, `[[ ]]`), `$[ ]`, `let` arguments, array subscripts and `declare -i` variables, preventing command injection via arithmetic re-expansion.

Fixes #2331.
