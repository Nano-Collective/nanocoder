---
title: "Trace Engine"
description: "Configure Trace Engine as a local AI provider for Nanocoder"
sidebar_order: 9
---

# Trace Engine

[Trace Engine](https://github.com/YourTraceApps/trace-engine) is a free, open-source app that connects your own Mac, Windows and Linux computers and runs AI models on whichever is free. It provides an OpenAI-compatible API at `http://127.0.0.1:47631/v1`.

## Configuration

Add the following entry to `nanocoder.providers` in [`agents.config.json`](../index.md):

```json
{
	"name": "Trace Engine",
	"baseUrl": "http://127.0.0.1:47631/v1",
	"apiKey": "$TRACE_ENGINE_API_KEY",
	"models": ["default"]
}
```

`default` is the model chosen in Trace Engine.

## Setup

1. Install Trace Engine from its [releases page](https://github.com/YourTraceApps/trace-engine/releases/latest), open it and choose a model.
2. Ask it for a key with its [connect script](https://github.com/YourTraceApps/trace-engine/tree/main/kit) (Python 3):

```bash
curl -O https://raw.githubusercontent.com/YourTraceApps/trace-engine/main/kit/python/trace_connect.py
python3 -c 'from trace_connect import connect; print(connect("Nanocoder", on_code=print)[1])'
```

3. The script prints a short code. Check that Trace Engine shows the same one and approve it. The script then prints the key.

In Nanocoder's `/settings providers` wizard, choose **Trace Engine** and paste the key. The wizard can fetch the available models from `GET /v1/models`.
