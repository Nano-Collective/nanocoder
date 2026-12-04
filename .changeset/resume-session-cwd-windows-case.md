---
"@nanocollective/nanocoder": patch
---

`/resume last` and `--continue` now compare session working directories case-insensitively on Windows and ignore trailing separators, so the same project remains discoverable when its path is spelled differently.
