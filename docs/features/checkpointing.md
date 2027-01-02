---
title: "Checkpointing"
description: "Save and restore conversation snapshots for experimenting with different approaches"
sidebar_order: 4
---

# Checkpointing

Checkpointing lets you save a snapshot of your current session - conversation history, file changes, and configuration - so you can experiment freely and roll back your files if things don't work out. Think of it like a save point in a game.

## When to Use Checkpoints

- Before attempting a risky refactor or architectural change
- When you want to try two different approaches and compare
- To preserve a working state before the AI makes further changes

## Commands

- `/checkpoint create [name]` (alias `save`) - Save a checkpoint (auto-generates a timestamp name if omitted)
- `/checkpoint list` (alias `ls`) - List all checkpoints with creation time, message count, and files changed
- `/checkpoint load [name]` (alias `restore`) - Restore files from a checkpoint (interactive selector if no name given)
- `/checkpoint delete <name>` (aliases `remove`, `rm`) - Permanently delete a checkpoint, immediately and without a confirmation prompt
- `/checkpoint help` - Show command help

## What Gets Saved

- Complete conversation history (stored for reference; see the note below)
- Modified and untracked files with their content (detected via git)
- The current git `HEAD` commit hash so clean tracked files edited or deleted later, and untracked or newly committed files created after the checkpoint, are reverted or deleted on restore
- Active provider and model configuration
- Timestamp and metadata

> **Scope note:** Restoring a workspace checkpoint reverts any tracked file that differs from the recorded checkpoint state and deletes non-ignored files created after the checkpoint (empty directories, `.gitignore`d untracked files, pre-existing symlinks, and nested git repositories/submodules are left in place).

Files are saved and restored byte for byte, so binaries — images, fonts, compiled artifacts — survive a round trip intact alongside text.

Nanocoder's own runtime state under `.nanocoder/` (earlier checkpoints, the action timeline, daemon files) is never captured, so checkpoints don't snapshot each other. Your own content there, such as `.nanocoder/commands`, `agents`, `tools` and `skills`, is still captured and restored or removed on load like other workspace files.

## Incomplete Checkpoints

A checkpoint can cover less than your whole workspace:

- A file that could not be read when the checkpoint was taken — an editor or antivirus holding a lock, permissions, or a symbolic link — was never captured
- At most 50 modified files are captured at save time; anything beyond that is left out, and clean-file tracking is skipped so uncaptured dirty files are never overwritten
- A changed file outside the workspace is skipped rather than captured
- A file that was captured but whose stored copy has since gone missing cannot be restored
- A symbolic link is never captured. When a tool edits a file through a link, the file behind it is captured instead
- When the list of new files is too large to read (64 MB of paths), only changes to tracked files are captured
- Git was unavailable, the scan overflowed, or the recorded baseline `HEAD` commit is no longer present in git, leaving clean tracked files or post-checkpoint files unrestored

Any of these are reported when you restore, naming the files that were not put back, so a partial restore never looks like a complete one.

A file that did not exist when the checkpoint was taken and exists now is deleted by the restore if the checkpoint recorded it as missing (for example, a tracked file you had deleted). Deleted files are listed after the restore.

## Example Workflow

```bash
# Save current state before trying something new
/checkpoint create before-refactor

# Ask the AI to try an approach...
# If it doesn't work out:
/checkpoint load before-refactor

# If it went well, save the new state:
/checkpoint create after-refactor

# Compare what you have:
/checkpoint list
```

When you load a checkpoint through the interactive selector (`/checkpoint load` with no name) and the current session has messages, Nanocoder offers to create a backup checkpoint first. `/checkpoint load <name>` restores straight away, with no prompt.

## Storage

Checkpoints are stored in .nanocoder/checkpoints/ in your project directory. Each project has its own checkpoints.
Nanocoder automatically creates and maintains .nanocoder/.gitignore to exclude runtime files such as checkpoints/, timeline/, and daemon.* from Git, while keeping user configuration directories trackable. The file also ignores itself, so using Nanocoder does not leave your working tree dirty. To share rules of your own through it, add it with `git add -f`; Nanocoder does not hide a file you already committed or wrote yourself.

If the ignore file cannot be updated, Nanocoder logs a warning and continues operating. In that case, verify your Git ignore rules manually before committing.

Even if the ignore rules cannot be updated, checkpoints never capture the checkpoint store or the action timeline.

Untracked snapshots skip anything matched by `.gitignore` (files already tracked by git remain covered), but deliberately ignore [`.nanocoderignore`](../configuration/index.md#ignoring-files). Hiding a file from the model's listings shouldn't quietly exclude it from restore, so a file in `.nanocoderignore` is still snapshotted and still reverted.

> **Note:** Loading a checkpoint restores files only. The conversation history saved in the checkpoint is not restored into the chat, even after a restart. To go back to an earlier conversation, use [`/resume`](session-management.md).

## Architect Mode Checkpoints

[Architect mode](development-modes.md#architect-mode) uses the same mechanism automatically. The first file-changing tool call in a turn creates an `architect-<timestamp>` checkpoint. Files that later calls in the same turn touch are added to that checkpoint before they change, so one checkpoint covers the whole turn. It is deleted once you resolve the review bar.

## Daemon Checkpoints

