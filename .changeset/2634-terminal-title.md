---
"@nanocollective/nanocoder": minor
---

Set the terminal window or tab title while the interactive TUI runs (`nanocoder: my-app (approval)`) and restore the previous title on exit, so a session waiting for approval is visible from the tab bar. Disable it with `--no-title`, `NANOCODER_TERMINAL_TITLE=0`, or `nanocoder.terminalTitle: false`. Thanks to @Vishesh-Verma-07. Closes #2634.
