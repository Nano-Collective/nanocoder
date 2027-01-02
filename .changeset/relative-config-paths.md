---
'@nanocollective/nanocoder': patch
---

Config, data, log and cache paths no longer come out relative when `APPDATA`/`LOCALAPPDATA`/`XDG_*` are set to an empty string or a `NANOCODER_*`/`XDG_*` override is a relative path: empty values now fall back to the platform defaults and relative overrides are resolved to absolute paths.
