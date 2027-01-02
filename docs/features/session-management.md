---
title: "Session Management"
description: "Save and resume chat conversations automatically"
sidebar_order: 7
---

# Session Management

Nanocoder automatically saves your conversations so you can close the terminal and pick up where you left off. Sessions are saved in the background — you don't need to do anything special.

## Resuming a Session

```bash
/resume         # browse recent sessions with an interactive selector
/resume last    # jump straight into the most recent session
/resume {id}    # resume a specific session by ID
/resume {n}     # resume by list index number
```

You can also use the aliases `/sessions` or `/history`.

Resuming switches to the provider and model the session was using. If that provider is no longer configured, Nanocoder shows an error and keeps your current model.

Use `/resume --all` to browse sessions across every project. It shows compact project folder labels beside each title and includes the folder name in search. Folders with the same name include enough of their parent path to tell them apart.

In the selector, start typing to filter sessions by title; Backspace edits the filter, arrow keys and Enter pick a result, and Esc cancels. Pinned sessions are marked `[pinned]`. Press Ctrl+D on the highlighted session and then `y` to delete it, or Ctrl+P to pin or unpin it.

## Deleting or Pinning a Session

```bash
/resume delete <id|n> [--force]   # delete a session by ID or list index
/resume pin <id|n>                # toggle a session's pin
```

Both accept the same `last` / ID / index targets and the `--all` flag as `/resume`. Deleting removes the saved conversation and its artifacts immediately, even when the session is pinned; deleting the current session clears the conversation as `/clear` does. The slash form refuses to delete the current session unless you pass `--force`, because `last` usually resolves to it; the selector's Ctrl+D confirmation is the safer choice. Pinning exempts a session from retention without changing your configuration.

### From the Command Line

You can resume a session directly at launch instead of using a slash command:

```bash
nanocoder --continue      # resume the most recent session for this directory (-c)
nanocoder --resume        # open the session picker at startup (-r)
nanocoder --resume last   # jump straight into the most recent session
nanocoder --resume {id}   # resume a specific session by ID or list index
nanocoder run --save-session "first step"   # save a run for later
nanocoder run --continue "next step"        # resume the latest saved session
nanocoder run --resume {id} "next step"     # resume a chosen session
```

`--continue` silently starts a fresh session if no previous session exists for the current directory, while `--resume` exits with an error if the requested session is not found. The two flags are mutually exclusive. With `run`, `--resume` requires an ID, index, or `last`; a bare `--resume` opens the picker only in interactive mode. Use `nanocoder run --save-session "prompt"` to save a new run for later continuation. With `run`, `--continue` and `--resume last` (or an index) only pick sessions that a run saved, so a script never takes over a chat you have open in the TUI; `--resume {id}` loads the session you name. Put the short forms `-c` and `-r` before the prompt: after its first word they are prompt text, so `nanocoder run why does gcc -c fail` asks about `gcc -c`. A run with any of these flags uses the plain shell, so it cannot be combined with `--no-plain`. Runs without a session flag remain ephemeral in the plain runtime. JSON output of a saved run includes `sessionId` so scripts can pass it to `--resume`; an ephemeral run has no `sessionId`, since there is nothing to resume. Resuming a session saved in another directory prints a warning and moves the session to the current one, where the run works. See the [CLI Options Reference](../getting-started/index.md#cli-options) for the full flag list.

A session can be open in more than one place, and neither side loses messages. A window that added nothing leaves the session as the other one saved it. When both added turns, the window that saves second continues in a new session named `<title> (fork)` and says so. Overlapping `nanocoder run --continue` calls add their turns one after the other to the same session, with a warning on stderr.

`--continue`, `--resume last` and `--resume {id}` keep the provider and model Nanocoder starts with (from `--provider`/`--model`, `modeProviders`, or your last-used provider), not the session's; use `/model` to switch afterwards. Picking a session in the selector that a bare `--resume` opens switches to the session's provider and model, like `/resume`.

## Renaming a Session

```bash
/rename <new name>    # rename the current session
```

The new name must be non-empty and **100 characters or less**. If the name exceeds this limit, an error message is displayed in chat.

The name is saved with the session and shown in `/resume`. Later autosaves keep it rather than replacing it with a title derived from your messages. A rename made before you have sent the first message is applied once the session is created.

## Forking a Session

```bash
/fork                 # copy the current conversation into a new session
/fork <title>         # same, with a custom title
```

`/fork` saves the current conversation, then creates and switches to a new session that contains a copy of its messages. The original session is untouched and stays available in `/resume`, so you can try a different approach without losing the thread you branched from. Forks are titled `<title> (fork)` by default (or use the title you pass) and are marked as forks of the original in the `/resume` selector.

Messages are copied; session-scoped artifacts such as the plan and task list start fresh in the fork. New turns in the fork do not affect the original session.

## What Gets Saved

Each session captures:

- Full conversation history (all messages)
- Provider and model used
- Working directory
- Timestamps and message count
- Its artifacts: the implementation plan, the task list, and the completion walkthrough

Sessions are saved every 30 seconds by default and retained for 30 days.

## Storage Location

Sessions are stored in the platform-specific app data directory:

| Platform | Default Path |
|----------|-------------|
| macOS | `~/Library/Application Support/nanocoder/sessions/` |
| Linux | `~/.local/share/nanocoder/sessions/` |
| Windows | `%APPDATA%/nanocoder/sessions/` |

The `directory` config option overrides all of these. Otherwise, if the `NANOCODER_DATA_DIR` environment variable is set, `$NANOCODER_DATA_DIR/sessions/` is used; failing that, if `XDG_DATA_HOME` is set, `$XDG_DATA_HOME/nanocoder/sessions/` is used, on every platform.

Every Nanocoder process shares this store: other terminals, the VS Code extension, and parallel `nanocoder run`s. Updates to the session index (`sessions.json`) take a short-lived lock file, `sessions.json.lock`, so sessions saved at the same time from different processes are all kept. At startup the index is also checked against the session files on disk: a session file missing from the index is added back, and an entry whose file is gone is removed.

### Session Artifacts

Alongside `sessions/`, each session gets an `artifacts/<session id>/` directory holding the files behind the **Plan**, **Tasks**, and **Walkthrough** shortcuts above the prompt. They are written with owner-only permissions and never placed in your project directory.

- Resuming a session restores its artifact shortcuts
- Deleting a session, or letting retention expire it, deletes its artifacts too
- Directories belonging to sessions that were never saved — because `autoSave` is off, or because `/clear` retired the session id — are swept at startup once they are more than a day old
- `nanocoder --plain` runs get a session for the duration of the run and delete their artifacts on exit, so headless runs leave nothing behind

See [Development Modes](development-modes.md) for how the artifacts are produced and [Task Management](task-management.md) for the task list specifically.

### Retention and pinned sessions

Sessions not used for `retentionDays` are deleted the next time any Nanocoder process starts, and when there are more than `maxSessions`, the least recently used ones are deleted too (see [Configuration](#configuration)). A client that keeps its own list of conversations, such as an editor extension or Nanocoder Desktop, can exempt the sessions it still references:

- An ACP client calls `_nanocoder/pinSession` with `sessionId` and `pinned: true` to pin a session, and `pinned: false` to clear the mark. The session has to be saved already, which happens with its first message. Pinning never changes your configuration.
- Neither limit deletes a pinned session, and pinned sessions are not counted toward `maxSessions`, so they cannot push out unpinned recent ones. The mark survives autosave, renames and resuming.
- Deleting a pinned session, from a client (`session/delete`), `/resume delete` or the selector, still removes it together with its artifacts.
- `session/list` reports the mark as `_meta["nanocoder/pinned"]`, so a client can find marks it no longer needs. Clearing a mark counts as using the session, so it then gets a full `retentionDays` again.
- `initialize` reports the limits retention applies as `_meta["nanocoder/retention"]`: `{"retentionDays": 30, "maxSessions": 100}`.

Any client can clear any mark, and pinned sessions stay on disk until someone unpins or deletes them. The CLI selector marks pinned sessions with `[pinned]` and can toggle the mark with Ctrl+P or `/resume pin`; `nanocoder storage` does not show it. An older Nanocoder that shares the same store and does not know about the mark can still delete a pinned session.

## Configuration

Customize session behaviour in your `nanocoder-preferences.json` (not `agents.config.json`):

```json
{
  "nanocoder": {
    "sessions": {
      "autoSave": true,
      "saveInterval": 30000,
      "maxSessions": 100,
      "maxMessages": 1000,
      "retentionDays": 30,
      "directory": ""
    }
  }
}
```

| Option | Default | Description |
|--------|---------|-------------|
| `autoSave` | `true` | Enable/disable automatic saving. The status line below the prompt briefly shows `saving` while a save is written |
| `saveInterval` | `30000` | Milliseconds between saves (minimum 1000) |
| `maxSessions` | `100` | Maximum sessions to keep (minimum 1) |
| `maxMessages` | `1000` | Maximum messages sent to the model (context window capping) — on-disk history is NOT truncated (minimum 1) |
| `retentionDays` | `30` | Auto-delete sessions older than this (minimum 1) |
| `directory` | (platform default) | Custom storage directory |
| `smartTitles` | `true` | Generate a descriptive title once when the opening prompt is too thin to name the session (ACP clients such as the VS Code extension; the CLI keeps its heuristic title). Manual renames are never overwritten |
| `titleModel` | (session's model) | Model used for title generation |
| `titleProvider` | (session's provider) | Provider used for title generation |
