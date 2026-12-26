---
"@nanocollective/nanocoder": patch
---

Support tool and parameter names containing hyphens and dots in XML tool-call parsing. Hyphenated or dotted calls are only accepted for tools offered to the model, so prose tags like `<my-component>` stay untouched.
