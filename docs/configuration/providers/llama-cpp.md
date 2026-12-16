---
title: "llama.cpp"
description: "Configure llama.cpp server as a local AI provider for Nanocoder"
sidebar_order: 2
---

# llama.cpp

[llama.cpp](https://github.com/ggml-org/llama.cpp) provides high-performance local inference with an OpenAI-compatible API server.

## Configuration

```json
{
	"name": "llama-cpp",
	"baseUrl": "http://localhost:8080/v1",
	"models": ["your-model-name"]
}
```

No API key is required for local use.

## Setup

Start the server with a model:

```bash
llama-server -m model.gguf --port 8080
```

## Context Length

Set the context size as high as your system's memory can handle when starting the server:

```bash
llama-server -m model.gguf --ctx-size 32768
```

## Structured Tool Output

**Untested:** this server has not been run with Nanocoder's structured tool output yet. llama.cpp documents that it converts a `response_format` JSON Schema into a GBNF grammar, but that is not verified here. Enable it on the provider and select the JSON tool fallback in [`/tune`](../../features/tune.md#structured-tool-output):

```json
{
	"name": "llama-cpp",
	"baseUrl": "http://localhost:8080/v1",
	"models": ["your-model-name"],
	"structuredToolOutput": "json_schema"
}
```

Nanocoder sends `response_format` with `type: "json_schema"` and falls back to prompt-only parsing after one warning if the server rejects it.
