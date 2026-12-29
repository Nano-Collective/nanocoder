---
"@nanocollective/nanocoder": patch
---

With `nanocoder.sandbox` on, auto-commit now commits only in the project's own repository, because a sandboxed command could create a nested repository whose git hooks then ran outside the jail. The macOS jail also denies `launchctl` and creating launchd jobs.
