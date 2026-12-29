---
"@nanocollective/nanocoder": minor
---

You can now write a prompt in your own editor. Ctrl+X Ctrl+E in the input, or the new `/edit` command, opens the prompt in `$VISUAL`, then `$EDITOR`, with pasted text expanded, and loads what you save back into the input. Quitting without saving or saving an empty file keeps the draft, and an editor that exits with an error leaves it unchanged with a one-line error. Fullscreen mode, mouse reporting and bracketed paste are switched off while the editor runs and restored afterwards. Ctrl+X on its own still removes the last attached image. Closes #2709.
