---
"@nanocollective/nanocoder": patch
---

Several fixes from a manual pass over tools, sandboxing, the browser and background jobs:

- `run` and `--plain` now start language servers, so `lsp_get_diagnostics` and `lsp_format_document` work there instead of always reporting that no diagnostics source is available.
- `/tools` lists MCP tools that wait in the on-demand catalog, marked "loads on demand", instead of showing MCP (0) whenever on-demand discovery is active.
- Ordinary `dd` commands (copying between files, or reading a disk into an image) are no longer refused. Writing onto a raw disk still is, and macOS disk devices (`/dev/diskN`, `/dev/rdiskN`) are now covered too.
- The warning about credential headers sent over unencrypted HTTP now covers MCP servers from every config source, not only the project's.
- The voice dependency install prompt defaults to skipping, so pressing Enter no longer starts an install.
- `/jobs` shows a stopped job as `stopped` instead of a cut-off reason. `/jobs <id>` still shows the full reason.
