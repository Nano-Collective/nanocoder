---
"@nanocollective/nanocoder": patch
---

Glob patterns now support character classes such as `*.[jt]s`, `[a-z]` and `[!a]` in `find_files`, `file.changed` subscriptions, formatter and hook path globs, and `.editorconfig` sections read by `lsp_format_document`. Before, the brackets were matched literally, so these patterns found nothing. Closes #2663.
