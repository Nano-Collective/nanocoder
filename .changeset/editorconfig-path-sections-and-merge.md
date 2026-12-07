---
"@nanocollective/nanocoder": patch
---

`lsp_format_document` now reads `.editorconfig` the way the EditorConfig spec does, so it no longer reformats files to two-space indentation that a project's config says otherwise. Sections with a path, such as `[src/*.ts]`, `[src/**.ts]` or `[**/*.ts]`, now match (a pattern without a `/` still matches at any depth), and a nested `.editorconfig` now overrides only the keys it sets instead of hiding its parents' settings, up to the first file whose preamble says `root = true`. With spaces the indent width comes from `indent_size`, and with tabs from `tab_width`, and `unset` clears a value set by a parent. Closes #2570.
