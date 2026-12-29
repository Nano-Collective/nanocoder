---
"@nanocollective/nanocoder": patch
---

Reject custom tool placeholders inside POSIX arithmetic/test contexts (`$(( ))`, `(( ))`, `[[ ]]`) and `let` arguments, preventing command injection via arithmetic re-expansion.

Fixes #2331.
