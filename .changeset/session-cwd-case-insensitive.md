---
"@nanocollective/nanocoder": patch
---

Match session `workingDirectory` filters case-insensitively on Windows and ignore trailing separators by reusing `normalizeForCompare` in `SessionManager.listSessions`, fixing `/resume last` and `--continue` when the working directory casing differs. Closes #1934.
