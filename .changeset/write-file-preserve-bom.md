---
"@nanocollective/nanocoder": patch
---

`write_file` now preserves a UTF-8 byte order mark when overwriting a file that has one, alongside the existing CRLF line-ending preservation.
