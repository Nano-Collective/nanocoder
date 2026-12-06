---
"@nanocollective/nanocoder": patch
---

Custom commands now fill `{{cwd}}` with the session's folder instead of the process launch folder. In ACP the server serves sessions opened on any folder the editor sends, and after a `cd` the file tools and bash resolve against the session folder, so `{{cwd}}` named a different folder than the one in use — a command like "review the changes in {{cwd}}" pointed the model elsewhere. The TUI and `--plain` get the same correction after a `cd`.
