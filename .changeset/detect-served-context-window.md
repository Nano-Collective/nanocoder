---
"@nanocollective/nanocoder": patch
---

Nanocoder now asks Ollama (an explicit `num_ctx` from `/api/show`, else the loaded model's `context_length` from `/api/ps`), llama.cpp (`/props`) and vLLM (`/v1/models`) which context window they are actually serving and uses that for the context percentage and auto-compaction, instead of the models.dev catalogue value. `--context-max`, `contextWindow(s)` and `NANOCODER_CONTEXT_LIMIT` still take precedence, and any probe failure falls back to the previous behaviour. A probe that misses (model not loaded yet, server down) is retried once the first response arrives and after 30 seconds, while a successful answer is kept for the session. Local and private-network hosts, including Docker, LAN names and Tailscale, are probed under one 2 second cap. Part of #2166; LM Studio's loaded context length and a one-time notice when the served window is smaller than the catalogue one are left for follow-ups.
