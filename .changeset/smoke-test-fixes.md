---
"@nanocollective/nanocoder": patch
---

Fixes found in a full smoke test:

- A prompt restored after cancelling a turn no longer comes back into the input after a later tool confirmation.
- An `[@path]` file mention you have accepted no longer reopens file suggestions or blocks Escape from clearing the input.
- Slash command suggestions are ranked by how well they match what you typed, so `/h` lists `/help` first.
- `nanocoder run` no longer prints reasoning blocks or tool-call text as part of the answer, and retries a malformed tool call from a tool-capable model as the TUI does.
- The context indicator updates straight away after `/context-max`.
- Log entries keep their fields (provider, model, durations, errors) and report the real version.
- Each invalid provider entry is reported once, and `nanocoder config` prints these warnings on stderr.
- `/profile --clear` switches back to the model in use before the profile.
- The setup wizard no longer says a global config exists when there is only the empty placeholder made at startup.
- `nanocoder run` says it is waiting when stdin is an open pipe that sends nothing, instead of hanging silently.
- An authentication failure on a ChatGPT or Copilot provider says how to log in again.
- `read_file` ignores range arguments that do not apply to the file, so a model that fills in every optional argument (as ChatGPT does) no longer loops on a rejected read.
