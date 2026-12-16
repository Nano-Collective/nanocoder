---
title: "vLLM"
description: "Configure vLLM as a local AI provider for Nanocoder"
sidebar_order: 5
---

# vLLM

[vLLM](https://github.com/vllm-project/vllm) is a high-throughput and memory-efficient inference engine with an OpenAI-compatible API server.

## Configuration

```json
{
	"name": "vLLM",
	"baseUrl": "http://localhost:8000/v1",
	"models": ["local-model"]
}
```

No API key is required for local use.

## Setup

```bash
pip install vllm
vllm serve model-name --port 8000
```

## Context Length

Set the maximum model length as high as your system's memory can handle when launching:

```bash
vllm serve model-name --max-model-len 32768
```

## Structured Tool Output

**Untested:** this server has not been run with Nanocoder's structured tool output yet. vLLM documents that it accepts `response_format` with `type: "json_schema"` and applies guided decoding, but that is not verified here. Enable it on the provider and select the JSON tool fallback in [`/tune`](../../features/tune.md#structured-tool-output):

```json
{
	"name": "vLLM",
	"baseUrl": "http://localhost:8000/v1",
	"models": ["local-model"],
	"structuredToolOutput": "json_schema"
}
```

Nanocoder falls back to prompt-only parsing after one warning if the server rejects the parameter.
