---
name: gh_pr_diff
description: Show the unified diff of a GitHub pull request in the current repository.
parameters:
  number:
    type: integer
    required: true
    description: The pull request number
    min: 1
approval: never
read_only: true
timeout_ms: 60000
---

gh pr diff {{ number }}
