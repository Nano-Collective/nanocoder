---
title: "Sidehop"
description: "Configure Sidehop as a cloud AI provider for Nanocoder"
sidebar_order: 29
---

# Sidehop

[Sidehop](https://sidehop.com) provides an OpenAI-compatible model API at `https://api.sidehop.com/v1` for open-weight and uncensored models, including streaming, tool calling and JSON schema output. Nanocoder uses its existing OpenAI-compatible client with the Sidehop endpoint, so no extra SDK is needed.

## Configuration

```json
{
	"name": "Sidehop",
	"baseUrl": "https://api.sidehop.com/v1",
	"apiKey": "${SIDEHOP_API_KEY}",
	"models": ["deepseek-v4.1-flash"]
}
```

## Setup

1. Sign in to [Sidehop](https://sidehop.com) and create an API key in the [dashboard](https://sidehop.com/dashboard).
2. Enter the key in the `/settings providers` wizard. For a manual configuration, set `SIDEHOP_API_KEY` in your environment and reference it with `${SIDEHOP_API_KEY}` as shown above. Nanocoder resolves that reference; it does not read the variable automatically.
3. Pick the exact model IDs you want, for example `deepseek-v4.1-flash`, `deepseek-v4-pro`, `kimi-k3.1-pro`, `glm-5.4`, `qwen4-35b-a3b` or `gpt-oss-120b`. The current catalog with prices and context lengths is available at `https://api.sidehop.com/v1/models`, and the [Sidehop docs](https://sidehop.com/docs/) cover usage.

The wizard can fetch available models from the Sidehop endpoint after you provide a key.
