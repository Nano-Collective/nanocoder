---
title: "LocalAI"
description: "Configure LocalAI as a local AI provider for Nanocoder"
sidebar_order: 6
---

# LocalAI

[LocalAI](https://localai.io) is a self-hosted, OpenAI-compatible API that runs on consumer hardware.

## Configuration

```json
{
	"name": "LocalAI",
	"baseUrl": "http://localhost:8080/v1",
	"models": ["local-model"]
}
```

No API key is required for local use.

## Setup

See the [LocalAI quickstart guide](https://localai.io/basics/getting_started/) for installation options including Docker, binary releases, and package managers.

## Structured Tool Output

**Untested:** this server has not been run with Nanocoder's structured tool output yet. LocalAI documents acceptance of `response_format` with a JSON Schema on its OpenAI-compatible endpoint, but that is not verified here. Enable it on the provider and select the JSON tool fallback in [`/tune`](../../features/tune.md#structured-tool-output):

```json
{
	"name": "LocalAI",
	"baseUrl": "http://localhost:8080/v1",
	"models": ["local-model"],
	"structuredToolOutput": "json_schema"
}
```

Nanocoder falls back to prompt-only parsing after one warning if the server rejects the parameter.
