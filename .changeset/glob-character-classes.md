---
"@nanocollective/nanocoder": minor
---

Glob patterns now support character classes such as `*.[jt]s`, `[a-z]` and `[!a]` in `find_files`, `file.changed` subscriptions, formatter and hook path globs, and `.editorconfig` sections read by `lsp_format_document`. Before, the brackets were matched literally, so these patterns found nothing. **BREAKING**: a closed `[...]` in a glob is now a character class, not literal text. A formatter, hook or `file.changed` glob written for a Next.js-style route folder, such as `app/[id]/page.tsx`, no longer matches that path; write `app/[[]id]/page.tsx` instead (`[[]` matches a literal `[`). A `[` with no closing `]` is still literal. Closes #2663.
