---
title: "AI Providers"
description: "Configure AI providers for Nanocoder including Ollama, OpenRouter, and more"
sidebar_order: 2
---

# AI Provider Setup

Nanocoder supports multiple AI providers including any OpenAI-compatible API, native Anthropic, Google Gemini, and GitHub Copilot through a unified provider configuration.

## Configuration Methods

1. **Interactive Setup (Recommended for new users)**: Run `/settings providers` inside Nanocoder for a guided wizard with provider templates. The wizard allows you to:
   - Choose between project-level or global configuration
   - Select from common provider templates
   - Add custom OpenAI-compatible providers manually
   - Edit or delete existing providers
   - Fetch available models automatically from your provider
2. **Manual Configuration**: Create an `agents.config.json` file (see [Configuration](../index.md) for file locations)

> **Note**: The `/settings providers` wizard requires at least one provider to be configured before saving. You cannot exit without adding a provider.

## Local Providers

Run on your machine, typically no API key required.

- [Ollama](ollama.md) - Popular local model runner
- [llama.cpp](llama-cpp.md) - High-performance inference server
- [LM Studio](lm-studio.md) - Desktop app for running local models
- [Atomic Chat](atomic-chat.md) - Desktop app with OpenAI-compatible local API
- [MLX Server](mlx-server.md) - Apple Silicon optimized inference
- [vLLM](vllm.md) - High-throughput serving engine
- [LocalAI](localai.md) - OpenAI-compatible local API
- [llama-swap](llama-swap.md) - Model multiplexer for llama.cpp
- [Rapid-MLX](rapid-mlx.md) - High-performance Apple Silicon MLX inference server

## Cloud Providers (OpenAI-Compatible)

Hosted services using the OpenAI-compatible API format.

- [OpenRouter](openrouter.md) - Unified API for multiple AI providers
- [Requesty](requesty.md) - OpenAI-compatible LLM router for multiple AI providers
- [Together AI](together.md) - Fast inference for open-source models with OpenAI-compatible API
- [Groq](groq.md) - Very fast open-weight model inference on LPU hardware
- [OpenAI](openai.md) - GPT models via OpenAI's API
- [Mistral AI](mistral.md) - Mistral models
- [GitHub Models](github-models.md) - AI models via GitHub's marketplace
- [Poe](poe.md) - Access multiple AI models through Poe
- [Atlas Cloud](atlas-cloud.md) - Aggregates 300+ models behind one OpenAI-compatible endpoint
- [GMI Cloud](gmi-cloud.md) - Hosted text models through an OpenAI-compatible endpoint
- [PopNow](popnow.md) - Chat models from multiple vendors behind one OpenAI-compatible endpoint
- [Runcrate](runcrate.md) - Open models behind one OpenAI-compatible endpoint
- [CloudGPU](cloudgpu.md) - OpenAI-compatible model API
- [Z.ai](z-ai.md) - GLM models from Zhipu AI
- [Z.ai Coding](z-ai-coding.md) - Z.ai coding subscription plan

## Native SDK Providers

Use dedicated AI SDK packages for native API support, enabled via the `sdkProvider` field.

- [Anthropic Claude](anthropic.md) - Native Anthropic API support
- [Google Gemini](gemini.md) - Native Google Gemini support
- [GitHub Copilot](github-copilot.md) - GitHub Copilot with device OAuth
- [ChatGPT / Codex](chatgpt-codex.md) - ChatGPT Codex with browser login
- [Kimi Code](kimi-code.md) - Kimi's Anthropic-compatible coding API
- [MiniMax Coding](minimax.md) - MiniMax Anthropic-compatible API
- [Thesean AI](thesean.md) - Inference-time optimized Claude and GPT models

## Other

- [Custom Provider](custom.md) - Add any OpenAI-compatible API manually

## Provider Configuration Fields

| Field | Description |
|-------|-------------|
| `name` | Display name shown alongside each model in the `/model` picker |
| `baseUrl` | API endpoint URL |
| `apiKey` | API key (optional, not required for local providers or GitHub Copilot) |
| `caCertPath` | Path to a PEM CA bundle to trust private/self-signed TLS certificates (optional) |
| `models` | Available model list for `/model` command |
| `contextWindow` | Default context window in tokens for all models on this provider (optional) |
| `contextWindows` | Per-model context window overrides in tokens, keyed by model name (optional) |
| `pricing` | Per-model USD rates per million tokens, keyed by model ID; overrides models.dev rates and supports local endpoints (optional; see [Pricing Overrides](#pricing-overrides)) |
| `maxOutputTokens` | Cap on tokens the model may generate in one response, for all models on this provider (optional, see [Output Token Ceiling](#output-token-ceiling)) |
| `sdkProvider` | AI SDK provider to use (see below, defaults to `openai-compatible`) |
| `extraBody` | Additional JSON request fields for OpenAI-compatible chat endpoints (optional); `model`, `messages`, `tools`, and `stream` remain client-controlled |
| `organizationId` | OpenAI organization ID, sent as the `OpenAI-Organization` header (optional) |
| `headers` | Extra HTTP headers sent with every request to this provider, as an object of name/value pairs (optional). An explicit `OpenAI-Organization` here wins over `organizationId` |
| `tune` | [Tune](../../features/tune.md) defaults applied while this provider is active (optional) |
| `openrouter` | OpenRouter request options (provider routing, reasoning, plugins, fallback models). Only read for a provider named `openrouter` in any case. See [OpenRouter](openrouter.md) (optional) |
| `disableTools` | Disable tool calling for the entire provider (optional, boolean) |
| `disableToolModels` | List of model names to disable tool calling for (optional) |
| `supportsReasoningEffort` | Show or hide the reasoning effort option in editors that use ACP (optional, boolean). By default it shows for ChatGPT/Codex and for any model models.dev marks as reasoning; set `true` for a local or self-hosted reasoning model, or `false` to hide it. Nothing is sent until a level is chosen |
| `promptCaching` | Set to `false` to opt out of prompt caching (optional, boolean). Only read when `sdkProvider` is `anthropic`, where it defaults to `true`; ignored on every other SDK provider. See [Anthropic](anthropic.md#prompt-caching) |
| `includeUsage` | Whether to request streaming token usage metrics (`stream_options: { include_usage: true }`). Defaults to `true` for OpenAI-compatible providers. When left unset and an endpoint rejects `stream_options` with a 400 or 422, Nanocoder retries once without it and stops sending it for the rest of the session. Set to `false` to skip that first failed request on proxies or inference endpoints that reject `stream_options` (optional, boolean) |
| `requestTimeout` | Fallback for `socketTimeout` in milliseconds (optional). Not a separate whole-request deadline, see [Timeouts & Connection Pooling](#timeouts--connection-pooling) |
| `socketTimeout` | Connect, response-header and body timeout in milliseconds (default: 120,000, or 600,000 for a local `baseUrl`). Uses `requestTimeout` if not set. Set to `-1` to disable (optional) |
| `maxRetries` | How many times a failed network request is retried (default: 2). Unrelated to the agent-loop [Retry Limits](../index.md#retry-limits), which cap how often the model may repeat itself (optional) |
| `connectionPool` | Connection pool settings (optional, see [Timeouts & Connection Pooling](#timeouts--connection-pooling)) |

### Output Token Ceiling

`maxOutputTokens` caps how many tokens the model may generate in a single response. Leave it unset and the limit is whatever the AI SDK provider infers, which is not always what you want.

The case that bites: `@ai-sdk/anthropic` derives the ceiling from the model id and **falls back to 4096 for anything it does not recognise as a Claude model**. So pointing `sdkProvider: "anthropic"` at an Anthropic-compatible endpoint serving some other model caps every reply at 4096 tokens. Long replies are truncated mid-sentence, with no error - the response simply stops.

```json
{
  "nanocoder": {
    "providers": [
      {
        "name": "MiniMax Coding",
        "sdkProvider": "anthropic",
        "baseUrl": "https://api.minimax.io/anthropic/v1",
        "apiKey": "${MINIMAX_API_KEY}",
        "models": ["MiniMax-M3"],
        "maxOutputTokens": 32000
      }
    ]
  }
}
```

Set it below whatever the endpoint actually permits - an oversized value is rejected by some providers rather than clamped. It applies to every model in the entry; use separate entries for models with different ceilings.

A `/tune` max-tokens value, where one is set, takes priority. Headless runs (`nanocoder run "..."`) never carry `/tune` parameters, so on those this provider setting is the only way to raise the ceiling.

### Detected Context Window

When neither a session override nor a configured value is set, Nanocoder asks the server which context window it is actually serving and uses that instead of the models.dev value. The servers it understands:

- **Ollama**: an explicit `num_ctx` from `/api/show`, otherwise the `context_length` of the loaded model from `/api/ps`. The model's trained maximum is never used, because Ollama usually serves a much smaller window (its default, or `OLLAMA_CONTEXT_LENGTH`). If the model is not loaded yet, or the server does not report `context_length`, the models.dev value and built-in table apply until the server can answer (see below).
- **llama.cpp**: `/props`.
- **vLLM**: `/v1/models` (`max_model_len`).

The server is recognised from the provider name or its default port, which costs a single request. An unrecognised local or private-network host is probed for all three at once and the first valid answer wins, with one overall cap of two seconds. If nothing answers in time, Nanocoder falls back to the models.dev value. Set `contextWindow` or `contextWindows` to pin a value.

**Retries.** A failed or empty probe is not remembered for the session. Ollama only reports the window once the model is loaded, which is usually after the first message, and a server may simply be down or slow at startup. So Nanocoder uses the models.dev value at first, asks again as soon as the first response arrives (updating the context percentage and the value auto-compaction uses), and otherwise retries on a lookup after 30 seconds. It stops asking once the server has answered, or when a session override or configured value applies.

**A successful answer is kept for the session.** If you reload a model with a different window (for example a new `num_ctx`), restart Nanocoder or pin the value with `/context-max` to pick it up.

Not yet supported: LM Studio's loaded context length, and a one-time notice when the served window is smaller than the models.dev one.

### Context Window Overrides

`contextWindows` overrides `contextWindow` for exact model matches. Both are used only when no session override has been set with `/context-max` or `--context-max`.

```json
{
  "nanocoder": {
    "providers": [
      {
        "name": "Local Ollama",
        "baseUrl": "http://localhost:11434/v1",
        "models": ["custom-model"],
        "contextWindow": 32768,
        "contextWindows": {
          "custom-model": 131072
        }
      }
    ]
  }
}
```

### Pricing Overrides

Use `pricing` to set the USD price per million tokens for exact model IDs. The required `input` and `output` rates and optional `cacheRead` and `cacheWrite` rates are applied to usage costs, including local endpoints. Configured rates take precedence over models.dev; without a valid override, catalogue rates are estimates and a model without a known rate remains unpriced. `currency` is optional and currently only `USD` is supported.

```json
{
  "nanocoder": {
    "providers": [{
      "name": "gateway",
      "baseUrl": "https://gateway.example/v1",
      "models": ["team-model"],
      "pricing": {
        "team-model": {
          "input": 1.2,
          "output": 4.0,
          "cacheRead": 0.12,
          "cacheWrite": 1.5,
          "currency": "USD"
        }
      }
    }]
  }
}
```

### `sdkProvider` Options

| Value | Description |
|-------|-------------|
| `openai-compatible` | Default. Works with any OpenAI-compatible API |
| `google` | Native Google Gemini support via `@ai-sdk/google` |
| `anthropic` | Native Anthropic support via `@ai-sdk/anthropic`. Also used by Kimi Code, MiniMax, and Thesean AI |
| `github-copilot` | GitHub Copilot with device OAuth authentication. See [GitHub Copilot](github-copilot.md) |
| `chatgpt-codex` | ChatGPT Plus/Pro subscription via the Codex backend, with device OAuth authentication. See [ChatGPT / Codex](chatgpt-codex.md) |

## Environment Variable Overrides

Override provider configurations via environment variables. These take **highest precedence**, overriding both project and global config files when the same provider name exists.

| Variable | Description |
|----------|-------------|
| `NANOCODER_PROVIDERS` | JSON string containing provider configurations |
| `NANOCODER_PROVIDERS_FILE` | Path to a JSON file (used if `NANOCODER_PROVIDERS` is not set) |

The JSON value accepts a direct array, or the standard `agents.config.json` wrapper formats:

```bash
# Direct array
export NANOCODER_PROVIDERS='[{"name":"my-provider","baseUrl":"http://localhost:1234/v1","models":["model-1"]}]'

# Wrapper format
export NANOCODER_PROVIDERS='{"nanocoder":{"providers":[{"name":"my-provider","baseUrl":"http://localhost:1234/v1","models":["model-1"]}]}}'

# File-based
export NANOCODER_PROVIDERS_FILE=/path/to/providers.json
```

**Precedence order:** Environment variables > Project `agents.config.json` > Global `agents.config.json`

## Environment Variable Substitution

API keys and other config values support environment variable substitution:

- `$VAR_NAME` - simple variable reference
- `${VAR_NAME}` - braced reference
- `${VAR_NAME:-default}` - reference with default value, used when `VAR_NAME` is unset or empty
- `$$` - escape for a literal `$` (e.g. `pa$$WORD` or `$$VAR_NAME`)

```json
{
	"name": "OpenRouter",
	"baseUrl": "https://openrouter.ai/api/v1",
	"apiKey": "${OPENROUTER_API_KEY}",
	"models": ["your-model-name"]
}
```

## Timeouts & Connection Pooling

By default, a request times out if the connection, response headers or the gap between streamed chunks exceed 2 minutes (120,000 ms). When `baseUrl` points at this machine (`localhost`, `127.0.0.1`, `0.0.0.0` or `::1`) the default is 10 minutes (600,000 ms) instead, since local models can be slow to produce the first token.

`socketTimeout` sets all three of those limits. `requestTimeout` is only used when `socketTimeout` is not set, so setting either one is enough. Neither is a deadline for the whole response: a stream that keeps producing tokens is never cut off. Set the value to `-1` to disable timeouts entirely.

The `connectionPool` object accepts:

| Field | Description |
|-------|-------------|
| `idleTimeout` | How long an idle connection stays alive in the pool (default: 4,000 ms) |
| `cumulativeMaxIdleTimeout` | Maximum total idle time for a connection (default: 600,000 ms) |

```json
{
	"nanocoder": {
		"providers": [
			{
				"name": "llama-cpp",
				"baseUrl": "http://localhost:8080/v1",
				"models": ["qwen3-coder:a3b", "deepseek-v3.1"],
				"requestTimeout": -1,
				"socketTimeout": -1,
				"connectionPool": {
					"idleTimeout": 30000,
					"cumulativeMaxIdleTimeout": 3600000
				}
			}
		]
	}
}
```

## Troubleshooting Context Length Issues

If you experience the model repeating tool calls or getting into loops (especially with multi-turn conversations), this is often caused by insufficient context length settings in your local AI provider. Set the context length as high as your system's memory can handle — agentic coding conversations need large context to track tool calls, file contents, and conversation history.

- **LM Studio**: Increase "Context Length" in Settings > Model Settings
- **Ollama**: Set context length with `OLLAMA_CONTEXT_LENGTH=32768` when starting `ollama serve`, or `num_ctx` in a Modelfile
- **llama.cpp**: Use `--ctx-size 32768` or higher when starting the server
- **vLLM**: Set `--max-model-len 32768` when launching

If the context window is too small, the model may lose track of previous actions and repeat them indefinitely.
