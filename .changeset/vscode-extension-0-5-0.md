---
"@nanocollective/nanocoder": patch
---

The bundled VS Code extension is now version 0.5.0. `nanocoder --vscode` and `/ide` offer to update an installed extension that is older than the bundled one, not only to install a missing one. If you already use the extension, run `nanocoder --vscode` once after updating, or install the bundled VSIX again. The extension also no longer raises an unhandled error when the CLI exits at startup.
