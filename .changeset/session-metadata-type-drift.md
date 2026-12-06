---
"@nanocollective/nanocoder": patch
---

Types only, no behaviour change: a session field can no longer drift between `Session` and `SessionMetadata` without failing the build. `Session` now derives from `SessionMetadata` with just `messages` added, and `toSessionMetadata` is checked against every key of the metadata, so a field added to one and missed in the other is a compile error. Before, an optional field added to only one side type-checked and was then dropped from disk on the next autosave, which rebuilds the session from the index entry.
