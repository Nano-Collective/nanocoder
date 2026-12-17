---
"@nanocollective/nanocoder": patch
---

Fix checkpoint restores and ACP action reverts when Nanocoder is launched from a Git repository subfolder. Tracked file paths now resolve from the launch directory, so restores recover the correct file contents.
