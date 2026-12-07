---
"@nanocollective/nanocoder": patch
---

Fix `/update` running the wrong updater: npm installs under a Homebrew-installed Node are no longer treated as Homebrew formula installs, and pnpm and bun global installs are now updated with pnpm and bun.
