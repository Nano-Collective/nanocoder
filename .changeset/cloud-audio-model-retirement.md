---
"@nanocollective/nanocoder": patch
---

Cloud voice keeps working after OpenAI retires its audio models. `/voice stt cloud` now transcribes with `gpt-transcribe` instead of `whisper-1` (shut down February 26, 2027). `/voice tts cloud` now speaks through the Realtime API with `gpt-realtime-2.1-mini`, because every `/v1/audio/speech` model, `tts-1` included, shuts down January 6, 2027. The `fable`, `nova` and `onyx` voices are not available there and fall back to `alloy`. Closes #2796.
