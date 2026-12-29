---
"@nanocollective/nanocoder": patch
---

The `execute_bash` delete guard no longer refuses commands that only mention a destructive one, such as `man mkfs`, `git log --grep="rm -rf /"` or `rm -rf dist # clean /`. It now follows a `cd` inside `( ... )` and `{ ...; }`, so `(cd ~ && rm -rf ..)` is blocked, and it catches `tee` to a raw disk.
