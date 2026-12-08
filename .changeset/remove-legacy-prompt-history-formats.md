---
"@nanocollective/nanocoder": patch
---

Prompt history no longer migrates the plain-text formats used before 1.27.0. A `.nano-coder-history` still in one of them is moved aside to `.nano-coder-history.corrupt`, as a corrupt history file is, so its prompts stay recoverable and a fresh history starts. An empty history file is read as empty history. The deprecated `buildConfigObject` wizard helper is removed as well. Closes #2631.
