---
"@nanocollective/nanocoder": minor
---

Lifecycle hooks can opt in to JSON I/O with `"io": "json"`. Such a hook gets its whole context on stdin as one JSON object, with no env-var size cap. It can reply on stdout with `decision` (`deny` / `block`, `ask`, `allow`), `reason`, `updatedInput` and `additionalContext`. On `pre-tool-use`, `ask` forces the approval prompt even in auto-accept and yolo, and `updatedInput` replaces the tool's arguments before the approval decision, the schema check and the validator. `allow` does not skip the prompt. Exit codes and plain-text stdout work as before, and broken JSON or an unknown decision blocks a vetoing event. The `pre-tool-use` gate now runs before the approval decision in `run` / `--plain` and ACP too, as it already did in the TUI and subagents. Closes #2721.
