---
title: "LM Studio"
description: "Configure LM Studio as a local AI provider for Nanocoder"
sidebar_order: 3
---

# LM Studio

[LM Studio](https://lmstudio.ai) is a desktop application for running local models with a built-in OpenAI-compatible API server.

## Configuration

```json
{
	"name": "LM Studio",
	"baseUrl": "http://localhost:1234/v1",
	"models": ["local-model"]
}
```

No API key is required for local use.

## Setup

1. Download and install LM Studio
2. Download a model from the built-in model browser
3. Start the local server from the "Local Server" tab

## Context Length

Increase "Context Length" in Settings > Model Settings as high as your system's memory can handle. Larger context allows the model to track more conversation history, tool calls, and file contents.

## Structured Tool Output

**Untested:** this server has not been run with Nanocoder's structured tool output yet. LM Studio documents support for `response_format` with a JSON Schema on its OpenAI-compatible endpoint, but that is not verified here. Enable it on the provider and select the JSON tool fallback in [`/tune`](../../features/tune.md#structured-tool-output):

```json
{
	"name": "LM Studio",
	"baseUrl": "http://localhost:1234/v1",
	"models": ["local-model"],
	"structuredToolOutput": "json_schema"
}
```

Nanocoder falls back to prompt-only parsing after one warning if the server version rejects the parameter.
