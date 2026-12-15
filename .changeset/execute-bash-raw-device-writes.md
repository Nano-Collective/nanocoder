---
"@nanocollective/nanocoder": patch
---

execute_bash now also refuses raw-disk writes through a pipe or redirect to `/dev/sd*`, `/dev/nvme*`, `/dev/hd*`, `/dev/vd*` and recursive `chmod` on `/` or `~` in any flag position and with any mode. Closes #2682. Thanks to @mehmetalikaner.
