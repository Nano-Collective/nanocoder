---
"@nanocollective/nanocoder": patch
---

Custom command arguments containing `{{...}}` placeholders are now inserted literally instead of being expanded again by later variable passes. Passing template syntax in arguments no longer substitutes other parameters or leaks built-in variables such as `{{cwd}}` and `{{command}}`.
