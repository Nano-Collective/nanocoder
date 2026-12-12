---
name: gh_issue_view
description: Show a GitHub issue in the current repository, with its comments.
parameters:
  number:
    type: integer
    required: true
    description: The issue number
    min: 1
approval: never
read_only: true
timeout_ms: 60000
---

gh issue view {{ number }} --comments
