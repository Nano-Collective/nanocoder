---
"@nanocollective/nanocoder": minor
---

Auto-compact now tries a cheap first tier before summarising: tool-result bodies older than the last 6 model turns are replaced with a one-line stub (`[result cleared: read_file src/a.ts, 4210 chars; re-run to see it again]`), keeping every tool call, its id and the conversation text. When that brings usage well under the threshold, no LLM summary is made. Errors, `ask_user` answers, plan and task artifacts and short results are never cleared, and a cleared read is forgotten by the read tracker so reading the file again returns its contents. `/compact --preview` shows what clearing alone would save. Turn it off with `autoCompact.clearToolResults: false`.
