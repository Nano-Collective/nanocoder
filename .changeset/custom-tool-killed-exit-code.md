---
"@nanocollective/nanocoder": patch
---

A custom tool whose script crashes or is killed by a signal, for example by the out-of-memory killer, no longer reports `EXIT_CODE: 0`. It now reports 128 plus the signal number, as a shell does.
