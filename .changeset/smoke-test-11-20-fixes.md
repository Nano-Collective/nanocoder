---
"@nanocollective/nanocoder": patch
---

Several fixes from a manual pass over skills, subagents, the daemon, checkpoints and reviews:

- `nanocoder daemon install` sets up a service that works. It runs nanocoder by its full path with your `PATH` saved, so it starts after login on macOS and Linux; it is started again after a crash, stays stopped after `nanocoder daemon stop`, and `nanocoder daemon uninstall` stops it. Run `nanocoder daemon install` again to replace a service installed by an earlier version. The new `nanocoder daemon start --foreground` keeps the daemon attached to the terminal, for use under a process manager.
- `/rewind` puts the rewound prompt back into the input again, instead of losing it.
- `/review` with no target reviews your uncommitted changes when the branch has no upstream and no commits of its own, instead of stopping with a question. `/review quick` does the same instead of reporting no changes, and says when untracked files were left out.
- Warnings about a subagent overriding another, and errors from broken subagent files, are no longer reported twice at startup.
- The warnings for a file that could not be captured before an edit now name the file.
