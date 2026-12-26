---
'@nanocollective/nanocoder': patch
---

LSP servers that do not answer the shutdown request are now stopped within the app's shutdown budget instead of delaying process cleanup for the default request timeout.
