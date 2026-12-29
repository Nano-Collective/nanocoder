---
"@nanocollective/nanocoder": minor
---

Add `/rewind`: pick an earlier prompt and restore the files and/or the conversation to how they were just before it, with the prompt loaded back into the input for editing. File restore uses the timeline's per-tool before-images, so only files the agent changed are touched, and the exact restore/delete list is shown for confirmation first. A file that changed since the agent last touched it is listed separately and left alone unless you choose to overwrite it. Prompts are recorded automatically as they are sent. Bash, agent and MCP calls are only compared by content, so a file such a call creates is never deleted by a rewind; bash side effects outside the workspace are not undone either. ACP clients also receive the `filesFailed` and `filesKept` lists from `_nanocoder/timeline/revert`, so a partial restore is not reported as a clean one; `overwriteChanged: true` reverts the kept files too.
