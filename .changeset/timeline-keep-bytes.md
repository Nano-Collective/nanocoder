---
"@nanocollective/nanocoder": patch
---

`/rewind` and ACP timeline revert now restore files byte for byte. Before-images were decoded as UTF-8, so a Latin-1 or other non-UTF-8 file came back with U+FFFD in place of its original bytes, even when the tool call had been refused and never touched it. `_nanocoder/timeline/read` now reports a before-image that is not valid UTF-8 as `unavailable` instead of returning lossy text. Fixes #2653.
