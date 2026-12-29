---
"@nanocollective/nanocoder": patch
---

Saving from `/settings providers` or the MCP wizard, including with Ctrl+E, now changes only the providers or servers you edited. Before, it rewrote the file with the few fields the wizard knows, deleting hooks, disabled tools, profiles, custom headers and everything else. Editing a provider opens with its models already selected, editing an MCP server keeps its timeouts and `alwaysAllow`, disabled servers stay disabled, and arguments with spaces can be quoted.
