---
"@nanocollective/nanocoder": patch
---

The `string_replace` approval preview now shows an edit that only changes leading or trailing whitespace as a removed and an added line, with that whitespace drawn as `·` (space) and `→` (tab). Before, such an edit was drawn as an unchanged line or as two identical rows, so re-indenting YAML, Python or a Makefile, or stripping a trailing space, could be approved without the change being visible. Closes #2661.
