---
"@nanocollective/nanocoder": patch
---

`fetch_url` checks a host's address again as it connects, so a name that switches to an internal address after the first check (DNS rebinding) is refused. This does not apply behind an `HTTP_PROXY` or `HTTPS_PROXY`, where the proxy resolves the name. Pages that answer `HEAD` normally but redirect `GET` now load instead of failing with `HTTP 302`.
