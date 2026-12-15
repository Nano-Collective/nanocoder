---
"@nanocollective/nanocoder": patch
---

Markdown tables without outer pipes and tables indented under a list item now render as tables instead of raw text. Alignment markers in the separator row (`:---`, `:---:`, `---:`) now align the rendered columns, and a table that already fits the terminal is drawn at its natural width instead of being stretched to fill it.
