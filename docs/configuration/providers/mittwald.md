---
title: "mittwald AI Hosting"
description: "Set up mittwald AI Hosting as an OpenAI-compatible provider in Nanocoder"
sidebar_order: 20
---

# mittwald AI Hosting

This preset uses mittwald AI Hosting's OpenAI-compatible Chat Completions API. Inference runs in Germany (EU) and is GDPR compliant. See the [mittwald AI Hosting documentation](https://developer.mittwald.de/docs/v2/platform/aihosting/) and the [model overview](https://developer.mittwald.de/docs/v2/platform/aihosting/models/).

Create an API key in mStudio, in the AI Hosting section of your project. An mStudio API token is a different credential and does not work here.

## Wizard setup

1. Run `/settings providers` in Nanocoder. Choose global configuration to keep your key out of the project.
2. Choose the **mittwald AI Hosting** template and enter your API key. The wizard masks the key and fetches the available models from `https://llm.aihosting.mittwald.de/v1/models`.
3. Select one or more models from the list. Only models with `mode` set to `chat` are shown; embedding, rerank and audio models and the OCR-only `GLM-OCR` are filtered out. Because the list is fetched live, new models appear without a Nanocoder update.
4. If discovery fails, the model field falls back to `DeepSeek-V4.1-Flash-1214`; replace it with an exact model ID.
5. Choose **Done & Save**, then press Enter to confirm.

## Manual setup

Set `MITTWALD_API_KEY` in your environment before starting Nanocoder. Add this entry to `nanocoder.providers` in [`agents.config.json`](../index.md):

```json
{
  "name": "mittwald AI Hosting",
  "baseUrl": "https://llm.aihosting.mittwald.de/v1",
  "apiKey": "${MITTWALD_API_KEY}",
  "models": ["DeepSeek-V4.1-Flash-1214"]
}
```

`DeepSeek-V4.1-Flash-1214` is the recommended model for coding; `Qwen3.8-27B-NVFP4` is a stable alternative. Models change over time, so run the wizard (or `GET /v1/models` with your key) to see the current list. Keep `/v1` at the end of `baseUrl`; Nanocoder adds `/models` and `/chat/completions` as needed.
