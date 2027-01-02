---
"@nanocollective/nanocoder": minor
---

The OS sandbox for `execute_bash` and `!command` can now run on Windows 11 through Microsoft MXC: no network, writes only in the project and a temp folder, and `.git` and the project's nanocoder config files stay read-only. It does not run in the home folder itself, where commands could change the user-level config. MXC is installed separately and its official builds send telemetry that cannot be turned off, so it has its own opt-in, `nanocoder.mxcSandbox`, in the user-level config. With only `nanocoder.sandbox` on, Windows still refuses to run commands. Thanks to @kim-fung.
