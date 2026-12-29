---
"@nanocollective/nanocoder": patch
---

Reports posted by `nanocoder verify` and the CI fixer no longer hide file paths under the working directory, git author names, or other values of environment variables whose names only contain `PWD`, `AUTH` or `PASS`. `DB_PASS`, `*_PASSWD` and `*_CREDENTIALS` are still masked, and a URL password with no user (`redis://:password@host`) is now masked too.
