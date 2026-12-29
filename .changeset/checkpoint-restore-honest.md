---
"@nanocollective/nanocoder": patch
---

Restoring a checkpoint now names the files it deletes, deletes nothing when the restore cannot go ahead, and gives a recreated script its executable bit back. A changed symbolic link no longer makes the whole restore report a failure, and a checkpoint whose list of new files was too large to read says so when it is restored.
