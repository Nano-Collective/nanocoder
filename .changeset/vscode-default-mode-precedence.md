---
"@nanocollective/nanocoder": patch
---

Fix the Default mode in the VS Code Settings tab having no effect on new sidebar chat sessions. The extension always started sessions in its own `nanocoder.mode` setting, whose built-in default of Auto-Accept hid the `nanocoder.defaultMode` saved in `agents.config.json`, and the ACP agent ignored `defaultMode` too. ACP sessions now start in the session folder's `defaultMode` (project config first, then global), falling back to `auto-accept`, with `--mode` still taking precedence. The extension only overrides that when you have set `nanocoder.mode` yourself in VS Code settings; unknown modes are ignored. Closes #1722.
