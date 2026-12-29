---
"@nanocollective/nanocoder": patch
---

`lsp_format_document` refuses to write when the file changed while the language server was formatting it, instead of applying the edits to the wrong text. Inserts at the same position now keep their order.
