---
title: "MartLLM"
description: "Configure MartLLM as a cloud AI provider for Nanocoder"
sidebar_order: 32
---

# MartLLM

[MartLLM](https://martllm.com) is an API marketplace that serves chat models from several vendors on one OpenAI-compatible endpoint, with streaming and tool calling.

## Configuration

```json
{
	"name": "MartLLM",
	"baseUrl": "https://api.martllm.com/v1",
	"apiKey": "${MARTLLM_API_KEY}",
	"models": ["deepseek/deepseek-v3.2", "anthropic/claude-sonnet-4.6"]
}
```

## Setup

1. Create an account at [martllm.com](https://martllm.com) and generate an API key (keys start with `ull_`)
2. Choose "Custom Provider" in the `/settings providers` wizard and enter the base URL above, or add the JSON block to your config. Set `MARTLLM_API_KEY` in your environment and reference it with `${MARTLLM_API_KEY}`; Nanocoder resolves that reference but does not read the variable on its own

## Models

Model names use the `vendor/model` form and are passed through unchanged, for example `deepseek/deepseek-v3.2` or `anthropic/claude-sonnet-4.6`. The public catalog at `https://api.martllm.com/v1/models` can be read without a key, and the wizard's model field takes several IDs separated by commas.
