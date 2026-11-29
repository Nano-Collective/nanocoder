---
"@nanocollective/nanocoder": patch
---

Allow run sessions to be saved and resumed with --save-session, --continue, or --resume, and include the session ID in the JSON output of a saved run. `run --continue` only continues sessions a run saved, and resumed history never ends on a tool call without a result.
