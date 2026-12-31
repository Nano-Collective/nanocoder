---
"@nanocollective/nanocoder": patch
---

Fixed `/checkpoint load` leaving edits to clean tracked files and newly created files behind when restoring workspace checkpoints by recording the git `HEAD` baseline at capture and reverting clean tracked and post-checkpoint files on load. Closes #2548.
