---
"@nanocollective/nanocoder": patch
---

`--trust full-commit` no longer pushes a fix that touches files which run code. If the fix changes `.github/`, a `.git*` file, another CI system's config, git hook setups, lockfiles, package manager config, build files such as a `Makefile` or `Dockerfile`, a `package.json`'s scripts or dependencies, `.nanocoder/`, `agents.config.json` or `.mcp.json`, the daemon pushes nothing and reports the diagnosis with an error naming those files.
