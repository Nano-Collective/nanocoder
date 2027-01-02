---
"@nanocollective/nanocoder": patch
---

Notifications have a new `method` option: `terminal` sends OSC 9, 777 or 99 escape sequences that reach your own desktop over SSH, `command` runs a shell command of your choice, and the default `auto` switches to `terminal` inside SSH sessions. Closes #2627.
