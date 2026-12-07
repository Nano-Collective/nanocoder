---
"@nanocollective/nanocoder": patch
---

The interactive TUI now honours `NO_COLOR` (https://no-color.org) and a new `--no-color` flag. A non-empty `NO_COLOR` turns colour off unless `FORCE_COLOR` is set, and `--no-color` always does. Previously only `--plain` read `NO_COLOR`.
