---
"@nanocollective/nanocoder": patch
---

`bash_output` no longer skips unread output when a background job passes the 5 MB output limit. It now returns everything that is still kept.
