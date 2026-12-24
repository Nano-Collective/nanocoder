---
title: "Atlara"
description: "Configure Atlara as a cloud AI provider for Nanocoder"
sidebar_order: 32
---

# Atlara

[Atlara](https://atlara.ai/) is a local-first, OpenAI-compatible AI API. One key covers open models (DeepSeek, GLM, Qwen, Kimi) plus Claude, GPT and Gemini, billed from prepaid credits.

## Configuration

```json
{
	"name": "Atlara",
	"baseUrl": "https://api.atlara.ai/v1",
	"apiKey": "${ATLARA_API_KEY}",
	"models": ["DeepSeek-V4.1-Flash"]
}
```

## Setup

1. Sign in at [cloud.atlara.ai](https://cloud.atlara.ai/) and create an API key
2. Paste the key into the wizard, or set `ATLARA_API_KEY` in your environment and reference it with `${ATLARA_API_KEY}`. Nanocoder resolves that reference; it does not read the variable automatically

## Models

Model names are passed through unchanged, for example:

- `DeepSeek-V4.1-Flash`
- `GLM-5.3`
- `moonshotai/kimi-k3.1-pro`
- `sonnet-5.5`

See the [Atlara model list](https://atlara.ai/models) for current IDs and prices.

## Fetching Available Models

The `/settings providers` wizard can fetch models from your Atlara account (`GET /v1/models` needs the key). The list also includes image, embedding and transcription models, which Nanocoder cannot use, so pick a chat model.
