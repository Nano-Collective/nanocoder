---
"@nanocollective/nanocoder": patch
---

Resolve a bundle's `target: command:<name>` subscription to the bundle's own namespaced command before falling back to a same-named flat command. Previously a flat command (or alias) with the same bare name could run instead of the bundle's command in headless mode. Fixes #2495.
