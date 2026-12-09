---
"@nanocollective/nanocoder": patch
---

The command-injection security spec now drives the real `execute_bash` guard instead of spawning `which`, `find` and `grep` itself. It pins rejected and allowed commands, so deleting the guard fails the suite.
