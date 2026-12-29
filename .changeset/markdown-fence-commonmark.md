---
"@nanocollective/nanocoder": patch
---

Code blocks now render as code for every fence CommonMark allows. A block opened with an info string (` ```python title="main.py" `, ` ```python:main.py `), a trailing space after the language, a `~~~` fence, or CRLF line endings used to fall through to plain text, so the block's content rendered as prose. The fence also closes only with the same character and at least as many of them, so a ```` ```` ```` block may contain a ` ``` ` line.
