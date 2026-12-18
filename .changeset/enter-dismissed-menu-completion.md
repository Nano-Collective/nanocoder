---
"@nanocollective/nanocoder": patch
---

Fixed a case where pressing Enter on a partially typed slash command (e.g. `/ex`) submitted the raw fragment instead of completing it to the highlighted match (e.g. `/exit`). This could happen when the completion menu had been dismissed for the current input while a match still appeared selected. Enter now never completes blind from a dismissed menu.