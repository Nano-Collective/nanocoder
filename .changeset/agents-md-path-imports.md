---
"@nanocollective/nanocoder": patch
---

`AGENTS.md` now supports `@path` imports: a line that is only `@docs/testing.md` is replaced by that file's contents in the system prompt, recursively. Imports stay inside the project root, stop after five levels, and are size-capped; anything that cannot be loaded is reported as a warning.
