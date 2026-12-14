---
"@nanocollective/nanocoder": patch
---

Custom command frontmatter now keeps blank lines and lines starting with `#` inside a `|` or `>` block, as YAML does. A block whose last line started with `#` no longer loses the whole description.
