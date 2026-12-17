---
"@nanocollective/nanocoder": patch
---

Add read-only `git_show` and `git_blame` tools: `git_show` shows a commit's message and patch (or a file at a revision) with bounded output, and `git_blame` shows who last changed each line of a file. Both run without approval and are available in plan mode. Closes #2629.
