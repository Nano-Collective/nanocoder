---
"@nanocollective/nanocoder": patch
---

Built-in subagents are found again when nanocoder is installed under a path that contains the word "source", such as the Visual Studio default `C:\Users\me\source\repos`. The built-in agents directory is now chosen by whether it exists rather than by a substring of the install path, so a built install no longer resolves a directory that was never produced and silently drops `explore`, `verify-pr-review` and `verify-ci-investigator`.
