---
"@nanocollective/nanocoder": patch
---

`Session` is now derived from `SessionMetadata` (`interface Session extends SessionMetadata`), so the two shapes can no longer drift apart. Previously a field added to `Session` but forgotten in `SessionMetadata` type-checked fine while being optional, and every autosave after the first one after start/resume rebuilt the session from the index entry — writing the file back without that field and silently losing its value from disk. `toSessionMetadata()` now carries a `satisfies {[K in keyof Required<SessionMetadata>]: SessionMetadata[K]}` guard so a forgotten field is a compile error, and `isValidSessionMetadata()` builds its checks from an exhaustive per-key record of the required fields, so a new required field can no longer be validated by omission.
