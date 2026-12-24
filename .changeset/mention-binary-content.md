---
"@nanocollective/nanocoder": patch
---

An `@file` mention of a binary file whose extension is not on the binary list (an extensionless executable, `.sqlite`, `.db`, `.jar`, ...) or of a minified file now gets the binary metadata block instead of the decoded bytes. The mention loader runs the same NUL and long-line checks as `read_file`, through a helper both now share. Closes #2778.
