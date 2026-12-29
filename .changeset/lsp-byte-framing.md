---
"@nanocollective/nanocoder": patch
---

Language server messages that contain non-ASCII text are no longer lost, so a file with errors is not reported as clean because one of its messages had an accent or a typographic quote. `lsp_get_diagnostics` now says when the server has not answered instead of "No diagnostics found".
