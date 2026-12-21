---
"@nanocollective/nanocoder": patch
---

`redactSecrets` no longer masks the values of environment variables whose names only contain `KEY` inside another word, such as `KEYBOARD_LAYOUT`, `MONKEY_COUNT` or `SSH_KEY_PATH`. Names that end in the word `KEY`, such as `OPENAI_API_KEY`, are still masked. Closes #2700.
