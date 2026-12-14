---
"@nanocollective/nanocoder": patch
---

Fix `/update` picking the wrong updater: npm installs under a Homebrew Node prefix are no longer detected as Homebrew, pnpm and bun global installs get their own update commands, and `/update` now reports when the installed version did not actually change instead of claiming success — for npm and bun installs only, whose paths are stable (Homebrew and pnpm install into a new versioned directory, so the running process cannot re-read the new version).
