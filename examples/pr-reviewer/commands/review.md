---
description: Review a GitHub pull request with the pr-reviewer agent
parameters:
  - number
examples:
  - /pr-reviewer:review 123
---

Use the `reviewer` agent to review pull request #{{number}} in this repository.
Report its findings as a short list, most severe first.
