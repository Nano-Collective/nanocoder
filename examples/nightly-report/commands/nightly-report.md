---
description: Summarise the last day's commits into .nanocoder/reports/
---

Run `git log --since="1 day ago" --stat` and summarise what changed.

Write the summary to `.nanocoder/reports/<today's date>.md` with three sections:
what shipped, what is in progress, and anything that looks risky.
Keep it under 30 lines. If there were no commits, write one line saying so.
