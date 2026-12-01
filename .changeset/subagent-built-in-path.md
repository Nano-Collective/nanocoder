---
"@nanocollective/nanocoder": patch
---

Find the built-in subagents by checking whether the folder exists instead of matching the path text. A built copy under a path that contains `source` (for example Visual Studio's default `C:\Users\me\source\repos\nanocoder`) no longer looks in a non-existent `dist/subagents/built-in` and silently loads no built-in agents. Fixes #2497.
