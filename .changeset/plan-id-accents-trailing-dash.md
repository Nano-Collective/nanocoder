---
"@nanocollective/nanocoder": patch
---

Plan and task ids made from a title no longer break accented words apart (`Résumé upload` gave `re-sume-upload`, now `resume-upload`), and a long title no longer leaves an id that ends in a dash, such as `…-` or `…--2`.
