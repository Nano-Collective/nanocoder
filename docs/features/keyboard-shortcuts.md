---
title: "Keyboard Shortcuts"
description: "Keyboard shortcuts reference for Nanocoder"
sidebar_order: 11
---

# Keyboard Shortcuts

This page covers the main chat input and common interactive views. Some specialised screens may show additional inline controls.

Press `?` in an empty prompt to open an in-app overlay listing the main shortcuts; press `?` or Esc to close it. On a short terminal the overlay shows as many shortcuts as fit; scroll the rest with Up/Down or PgUp/PgDn.

## Submitting & Multi-line Input

| Action | Shortcut | Notes |
|--------|----------|-------|
| Submit prompt | Enter | |
| New line | Ctrl+J | Works in every terminal |
| New line | Option+Enter (macOS) / Alt+Enter | Sends ESC+CR, which most terminals emit natively |
| New line | Shift+Enter | Only in terminals that encode it distinctly; see below |

**Why Shift+Enter is terminal-dependent.** Most terminals send Shift+Enter as a bare carriage return, byte-identical to plain Enter, so no application can tell the two apart. Nanocoder recognises every encoding that *is* distinguishable: a literal line feed (Ctrl+J), ESC+CR (Option/Alt+Enter), and the kitty keyboard protocol's Shift+Enter encoding (`CSI 13;2u`). On startup the app asks the terminal to switch into the kitty keyboard protocol (`kittyKeyboardMode: "auto"`, the default): terminals that implement it — kitty, WezTerm, Ghostty, foot, and recent versions of the VS Code integrated terminal — then encode Shift+Enter distinctly, no configuration needed. Terminals that do not are unaffected and need a keybinding (see below).

If Shift+Enter submits instead of adding a line, either the terminal does not implement the protocol, or it does but the negotiation is being eaten by something in between — an ssh session, a container pty, a multiplexer. For the second case, set `"kittyKeyboardMode": "enabled"` in your [preferences](../configuration/preferences.md): the app then switches the protocol on without asking, and Shift+Enter works even though the probe never got its reply. If instead the transport *prints* the probe bytes at startup, set `"disabled"` to silence it. When the terminal cannot encode Shift+Enter distinctly at all, bind it in your terminal to send a line feed. In VS Code, add this to `keybindings.json`:

```json
{
  "key": "shift+enter",
  "command": "workbench.action.terminal.sendSequence",
  "args": { "text": "\n" },
  "when": "terminalFocus"
}
```

Take care to send a bare `\n`. A sequence such as `"\\\r\n"` sends a literal backslash followed by the newline, leaving a stray `\` in the prompt on every press.

## Cursor Movement

| Action | Shortcut |
|--------|----------|
| Move cursor left | Left Arrow |
| Move cursor right | Right Arrow |
| Move cursor to start of line | Ctrl+A |
| Move cursor to end of line | Ctrl+E |
| Move cursor back one character | Ctrl+B |
| Move cursor forward one character | Ctrl+F |
| Move cursor to start / end of input | Home / End |
| Jump to previous / next word | Ctrl+Left / Ctrl+Right |

## Text Editing

| Action | Shortcut |
|--------|----------|
| Delete character before cursor | Backspace |
| Delete character at cursor | Delete |
| Delete previous word | Ctrl+W |
| Delete from cursor to start of line | Ctrl+U |
| Delete from cursor to end of line | Ctrl+K |
| Clear input | Esc (twice) |
| Clear the typed text, keeping attachments (Ctrl+Z brings it back) | Ctrl+C |
| Undo / redo the last input edit | Ctrl+Z / Ctrl+Y |

## Autocomplete

| Action | Shortcut |
|--------|----------|
| Accept highlighted file/command suggestion | Tab or Enter |
| Navigate file/command suggestions | Up/Down |
| Close the command menu | Esc |
| Exit file autocomplete | Space |
| Insert the suggested next command in an empty prompt | Tab |
| Dismiss the suggested next command | Esc (empty prompt) |

Typing `/` at the start of the prompt opens the command menu straight away and filters it as you type. Up/Down move the highlight, and Tab or Enter accepts the highlighted command. Typing `@` opens file and directory suggestions the same way.

After a turn that edits files, the empty prompt suggests a follow-up command: `/commit` when changes are already staged, otherwise `/checkpoint create`. Typing replaces the suggestion, Tab inserts it, and Esc dismisses it.

## Image Attachments

| Action | Shortcut |
|--------|----------|
| Paste image from clipboard | Ctrl+V |
| Remove last attached image | Ctrl+X |

Ctrl+V pulls an image off the system clipboard and adds it as an attachment. Clipboard attachments appear above the input box as `[image #1: …]`; Ctrl+X drops the most recently added one. You can also attach an image by typing, pasting, or dragging an image file path into the input - quoted, unquoted, and macOS backslash-escaped paths (e.g. `Screenshot\ 2026.png`) are all recognised. Those paths are picked up when you submit, so they don't show above the input and Ctrl+X can't remove them; delete the path text instead. See [Image Attachments](image-attachments.md) for the full feature, including supported formats and platform requirements.

## Copying & Pasting Text

| Action | Shortcut |
|--------|----------|
| Paste text | Your terminal's own paste (Cmd+V on macOS, usually Ctrl+Shift+V on Linux) |
| Copy last response to clipboard | `/copy` |
| Select text (fullscreen) | Shift+drag (Option+drag in iTerm2) |

Nanocoder enables **bracketed paste**, so the terminal hands over a pasted block in one piece rather than as a stream of keystrokes. Multi-line pastes no longer submit the prompt at the first line break. Pastes that are multi-line, or longer than the paste threshold, collapse into a placeholder to keep the input readable (`[Paste #1: 7 lines]` for a multi-line paste, `[Paste #1: 1234 chars]` for a single long line); the full text is still sent with your message. A single copied line goes in as it is, without its trailing line break. Adjust the threshold under `/settings`.

Note that Ctrl+V is bound to *image* paste, not text. Use your terminal's paste shortcut for text.

**Selecting text in fullscreen.** Fullscreen mode (the default) turns on mouse reporting so the wheel can scroll the chat viewport, which takes plain click-drag selection away from the terminal. Hold Shift while dragging (Option in iTerm2) to select and copy as normal. To get plain selection back, disable mouse reporting with `--no-mouse`, `"mouseReporting": false` in your [preferences](../configuration/preferences.md), or the **Mouse Wheel Reporting** toggle in `/settings`; the wheel then no longer scrolls chat history. Inline mode (`--no-alt-screen`) never enables mouse reporting, so selection works there without doing anything.

## History & Navigation

| Action | Shortcut |
|--------|----------|
| Previous prompt | Up |
| Next prompt | Down |
| Reverse history search (Enter selects, Esc or Ctrl+C cancels, Ctrl+R again cycles older) | Ctrl+R |
| Select a queued message (empty input) | Down / Up |
| Load the selected queued message back into the input | Enter |
| Remove the selected queued message | Backspace / Delete |
| Move the selected queued message earlier / later | Left / Right |
| Scroll transcript half a page up / down (fullscreen) | PgUp / PgDn |
| Scroll transcript 3 rows per tick (fullscreen) | Mouse wheel |
| Toggle transcript mode (fullscreen) | Ctrl+/ |
| Jump to top / bottom (transcript mode) | Home / End or g / G |
| Jump to previous / next prompt (transcript mode) | { / } |
| Scroll one line (transcript mode) | j / k or Down / Up |
| Search the transcript, then cycle matches (transcript mode) | / then n / N |
| Open the transcript in `$VISUAL` / `$EDITOR` (transcript mode) | v |
| Dump the transcript into scrollback (transcript mode) | [ |

**Transcript mode.** Fullscreen sessions have no native scrollback, so Ctrl+/ turns the chat viewport into a keyboard-driven transcript viewer. Home/End (or g/G) jump to the oldest and newest content, `{` and `}` move between your prompts, and j/k or the arrow keys scroll a line at a time. Press `/` to search incrementally: matches are highlighted in the search line and the view scrolls to each hit; Enter accepts the query, n/N cycle matches, and Esc leaves search without losing your scroll position. `v` writes the plain transcript to a temp file and opens it in `$VISUAL`/`$EDITOR`, while `[` dumps it into normal scrollback for tmux or terminal search. Esc (or Ctrl+/ again) leaves transcript mode. Inline mode (`--no-alt-screen`) is unaffected.

Messages you send while the agent is busy are queued below the input. With the input empty, Down moves into the queue and Up moves back out. With a message selected, Left sends it one place earlier and Right one place later.

Long prompts (more than 40 words or 300 characters) are shown collapsed in the transcript, ending in `...` with a `Full prompt: ↑ history` hint. The full text is still sent to the model; press Up to recall it into the input.

## Approvals and Questions

| Action | Shortcut |
|--------|----------|
| Move the highlight | Up / Down, or the option's number |
| Choose the highlighted option | Enter |
| Decline | Esc |

You can keep typing while the agent works, so a tool approval, a plan review or a question can appear mid-sentence. What you type never answers it: while you have an unsent draft, or as soon as you type text into the prompt, nothing is highlighted and Enter does nothing until you press Up or Down. Your draft and its attachments come back when the prompt closes.

## During AI Response

| Action | Shortcut |
|--------|----------|
| Cancel response | Esc or Ctrl+C |
| Take back the prompt you just sent (before any output arrives) | Esc or Ctrl+C |

Pressing Esc before the model has produced any output, and before any tool has started, cancels the turn and puts your prompt back in the input so you can edit it. If you have already started typing something else, that text stays and the sent prompt is only in the history (Up).

## Exiting

| Action | Shortcut |
|--------|----------|
| Exit Nanocoder | Ctrl+C twice |
| Exit straight away | Ctrl+D (empty prompt, no attachments) or `/exit` |

Ctrl+C never ends the session by accident. While a response is running it cancels it, even while a tool approval or a question is waiting (Esc there only declines), and with text in the prompt it clears it. Otherwise it shows `Press Ctrl+C again to exit`, and a second press within 2 seconds exits. Any other key in between resets this. If a cancel is already under way, the next Ctrl+C goes straight to the exit hint, so a response that won't stop can't keep you from exiting.

## Display

| Action | Shortcut |
|--------|----------|
| Toggle development mode | Shift+Tab |
| Toggle compact tool output | Ctrl+O |
| Toggle expanded reasoning traces | Ctrl+N |
| Collapse / expand the live task list | Ctrl+T |
| Attach to a running subagent, or cycle to the next one | Ctrl+S |

Ctrl+T works even while the agent is responding, which is when the task list is on screen. Ctrl+S switches the view to a running subagent's transcript; each further press moves to the next running subagent, and pressing it when none are running returns to the main conversation. In that view, Esc returns to the main conversation, and Ctrl+C cancels the running turn (which stops the subagent) and returns there as well.

## Voice Mode

| Action | Shortcut | Notes |
|--------|----------|-------|
| Push-to-talk / Barge-in | Ctrl+G | Start/stop voice recording; interrupts the AI response while it is processing or speaking |

Voice mode is controlled with `/voice`, including `ptt` and `hands-free` activation modes. The shortcut is active once voice mode is enabled and no prompt, confirmation or question is on screen.
