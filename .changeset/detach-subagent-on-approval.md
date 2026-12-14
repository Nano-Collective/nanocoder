---
"@nanocollective/nanocoder": patch
---

Fixed tool approval, confirmation, and question prompts being hidden while attached to a subagent via `Ctrl+S`. `App` now detaches from `SubagentView` whenever an interactive prompt becomes pending so the prompt is immediately visible and actionable. Closes #2511.
