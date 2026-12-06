---
"@nanocollective/nanocoder": patch
---

`lsp_format_document` now reads `.editorconfig` sections the way the spec says they work. A section glob is matched against the file's path relative to that `.editorconfig` rather than its basename, so `[src/*.ts]`, `[src/**.ts]` and `[**/*.ts]` match; before, all three missed and the formatter fell back to two spaces. Properties are also merged from every `.editorconfig` up to the one marked `root = true`, with a closer file overriding only the keys it sets, so a nested file with just `indent_size = 4` no longer drops the parent's `indent_style = tab`.
