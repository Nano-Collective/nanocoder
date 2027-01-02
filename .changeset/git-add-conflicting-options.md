---
"@nanocollective/nanocoder": patch
---

`git_add` now refuses a call that combines `files`, `all` or `update`. Before, the preview could show one specific file while every change was staged.
