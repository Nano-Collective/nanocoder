---
"@nanocollective/nanocoder": patch
---

Output is no longer cut off when it goes to a pipe with a slow reader. `run --json`, `review`, `config list --json`, `--help` and the other commands now wait until everything has been read before exiting, and exit with an error if the reader stops reading for 30 seconds.
