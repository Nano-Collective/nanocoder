---
"@nanocollective/nanocoder": patch
---

Fall back to CLAUDE.md, GEMINI.md, .github/copilot-instructions.md and .cursorrules when a project has no AGENTS.md, with a configurable user-level `nanocoder.instructionFiles` list. The prompt builder, `/status` and `/doctor` share one resolver. A regular instruction file is still loaded when gitignored; symlinks that escape the project or point at ignored or `.git` files are refused with a warning naming the file and reason, and oversized files are truncated with an instruction-file marker and a warning. `/status` now uses the resolved session tune and shows a separate found-but-not-sent state. Closes #2265.
