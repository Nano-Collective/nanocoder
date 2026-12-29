---
"@nanocollective/nanocoder": patch
---

`/retry --model` and `/retry --provider` run the turn on the model you picked, with its name on the reply and in usage. Before, a retry on another provider could still go to the old one, and a reply from the new model was labelled with the old name.
