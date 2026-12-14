---
"@nanocollective/nanocoder": patch
---

Nested brace patterns in globs such as `{a,{b,c}}` now expand to each alternative once. They were expanded innermost-brace-first, which re-emitted every outer alternative once per inner alternative, so a deeply nested pattern like `{a,b,c,{d,e,f,{g,h,i,{j,k,l}}}}` inflated far past the 64-combination limit and was rejected with "too many brace-expansion combinations" even though it has only twelve. File discovery and the event, formatter and lifecycle-hook filters that share this matcher accept these patterns again.
