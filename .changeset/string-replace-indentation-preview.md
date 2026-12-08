---
"@nanocollective/nanocoder": patch
---

The `string_replace` approval preview now shows an edit that only changes indentation as a removed and an added line, with the leading whitespace drawn as `·` (space) and `→` (tab). Before, such an edit was drawn as an unchanged line, so re-indenting YAML, Python or a Makefile could be approved without the change being visible. Closes #2661.