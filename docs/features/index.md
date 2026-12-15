---
title: "Features"
description: "A guided tour of Nanocoder's features, from your first session to advanced workflows"
sidebar_order: 6
---

# Features

This guide walks you through Nanocoder's features in the order you'll naturally discover them — starting with the basics you'll use every session, then building up to power-user workflows.

## Your First Session

When you launch Nanocoder for the first time in a project directory, you'll see a security disclaimer asking you to trust the directory. Once confirmed, you're in an interactive chat session with your AI assistant.

Here's what you need to know right away:

### Talking to the AI

Type your message and press **Enter** to send. The AI streams its response token-by-token. If you need multi-line input, press **Ctrl+J** or **Option/Alt+Enter** to add a new line. Shift+Enter works too, but only in terminals that encode it distinctly from Enter — see [Keyboard Shortcuts](keyboard-shortcuts.md) if yours submits instead.

Each response ends with a small grey footer showing what that turn cost:

```
Tokens: 4.2k | ~$0.01
```

The token count is whatever the provider reported for that response, and the cost is an estimate priced from [models.dev](https://models.dev). Providers that report no token telemetry (common with local models) get no footer at all, and the cost segment is omitted when no pricing is available — so a missing number means "unknown", never "zero". When the provider reports prompt-cache hits, a middle segment such as `3.1k cached (74%)` shows how many input tokens were served from cache. For a breakdown of your whole context window rather than a single response, use `/usage`.

### Giving the AI Context

Use **`@`** followed by a filename or directory to include file contents or directory structure in your message. Mentioning a directory attaches a compact tree listing (up to 4 levels deep and capped at 200 entries, respecting `.gitignore` and `.nanocoderignore`). Nanocoder fuzzy-matches as you type and shows autocomplete suggestions with directories marked by a trailing `/` — press **Tab** to select.

```
Can you review @src/app.tsx for any issues?
What does the structure of @src/ look like?
```

You can also include specific line ranges for files:

```
What does this function do? @src/utils.ts:45-80
```

### Running Shell Commands

Prefix any command with **`!`** to run it directly in your shell without leaving Nanocoder. The output becomes context for the AI.

```
!git status
!npm test
```

With `nanocoder.sandbox` set (see [Configuration](../configuration/index.md#os-sandbox)), those commands run in an OS jail (writes + network; reads are not blocked). Off by default.

### Attaching Images

Press **Ctrl+V** to paste an image from your clipboard, or drag an image file into the terminal, to send it to a vision-capable model. Pending attachments show above the input box; **Ctrl+X** removes the last one. See [Image Attachments](image-attachments.md) for supported formats and platform requirements.

### Keyboard Shortcuts

These are the shortcuts you'll use constantly:

| Action | Shortcut |
|--------|----------|
| Submit prompt | Enter |
| New line | Ctrl+J or Option/Alt+Enter |
| Toggle development mode | Shift+Tab |
| Cancel AI response | Esc |
| Clear input | Esc (twice) |
| Toggle compact tool output | Ctrl+O |
| Navigate prompt history | Up/Down |

See the full [Keyboard Shortcuts](keyboard-shortcuts.md) reference for the complete shortcut list. Shift+Enter is documented there only as a terminal-dependent fallback.

### Slash Commands

Type `/` to see available commands. A few essentials:

- `/help` — list all commands
- `/status` — see your current provider, model, and context usage
- `/model` — switch models
- `/clear` — start fresh

See the full [Commands Reference](commands.md) for every available command.

## Controlling Tool Execution

When the AI wants to edit a file, run a command, or perform any action, it uses **tools**. How those tools execute depends on your current [development mode](development-modes.md):

| Mode | Behaviour | Best For |
|------|-----------|----------|
| **Normal** (default) | Confirm each tool that can change something; read-only tools run directly | Unfamiliar codebases, sensitive operations |
| **Auto-Accept** | Most tools execute immediately; bash, `browser`, `git_commit`, `git_pr` create/comment/review, MCP tools not marked read-only or `alwaysAllow`-ed, and `approval: always` custom tools still prompt | Trusted tasks, faster iteration |
| **Yolo** | Every tool executes immediately with no prompt | Zero interruptions, full trust |
| **Plan** | Read-only tools run; every mutation tool is removed, and the AI writes a plan for you to approve | Exploring and planning before any change |
| **Architect** | File edits run without a prompt, then you keep or revert the whole turn | Multi-file changes you want to judge as a whole |

Toggle between modes with **Shift+Tab** (normal → auto-accept → yolo → plan → architect). The current mode is shown in the status bar.

`fetch_url` refuses loopback, private-network, `*.localhost`, and cloud metadata addresses in every mode, including redirect hops, so a no-approval fetch can't reach internal services.

`fetch_url` converts HTML pages and PDFs into readable Markdown. For source files, JSON, Markdown, and other text responses, it preserves the text instead of treating it as HTML. It uses the response's `Content-Type` and charset when provided, and checks the content when the type is missing or generic. Long results can be read in parts with `start_index`.

## Non-Interactive Mode

For scripting and automation, run Nanocoder without an interactive session:

```bash
nanocoder run "Add error handling to src/api.ts"
```

This submits the prompt, auto-accepts tool calls, and exits when complete. Run mode uses a minimal shell (plain-markdown assistant output, chronological tool one-liners, a single status line) so output pipes cleanly into other tools.

Override the default mode with `--mode` — works both interactively and with `run`:

```bash
nanocoder --mode yolo                      # interactive, no approvals
nanocoder --mode plan run "audit auth"     # run mode, plan only
```
For a JSON report with the final answer, tool call log, and modified files, add `--json`: `nanocoder --plain --json run "..."`. To make the answer itself conform to a schema, use `nanocoder run --json-schema ./schema.json "..."`; see [Commands → JSON Output](commands.md#json-output) and [Validated Structured Output](commands.md#validated-structured-output).

See [Commands → Non-Interactive Mode](commands.md#non-interactive-mode) and [Development Modes](development-modes.md) for details.

## Managing Long Conversations

As your conversation grows, you'll want tools to keep it manageable.

### Context Compression

Every message adds to your context window. When it fills up, the AI loses access to earlier messages. [Context compression](context-compression.md) solves this:

- `/compact` — manually compress older messages. Uses an LLM to write a structured summary by default; pass `--mechanical` for a fast regex-based fallback
- **Auto-compact** — automatically compresses when context reaches a threshold (configurable in `agents.config.json`, including the strategy)
- `/usage` — see a visual breakdown of your current context utilization

### Checkpointing

Before trying a risky approach, save a [checkpoint](checkpointing.md):

```bash
/checkpoint create before-refactor
# ... try something experimental ...
/checkpoint load before-refactor    # roll back if it didn't work
```

Checkpoints save your conversation history, modified files, and model configuration.

### Rewinding a Prompt

When a turn goes the wrong way, `/rewind` takes you back to just before the prompt that started it. It lists this session's prompts, newest first, with how many files each one changed, and asks what to restore. Only files the agent actually edited are restored — your own uncommitted edits are left alone — and a confirmation step lists every file that will be overwritten or deleted before anything is written:

- **Code and conversation**: put the files back and drop the prompt from the context.
- **Conversation only**: forget the prompt and everything after it, leaving the files as they are.
- **Code only**: put the files back and keep the conversation.

After a restore the chosen prompt is loaded into the input, so you can edit it and send it again. Prompts and the files their tools touch are recorded as they happen, so nothing needs to be set up beforehand. Bash, agent and MCP calls cannot be attributed file by file, so a file one of them creates is left in place: rewind restores files those calls changed but does not delete files they created. Undoing a turn cannot undo what its bash commands did outside the workspace either, so the picker reminds you of that.

### Session Management

Nanocoder [automatically saves your sessions](session-management.md) so you can pick up where you left off:

```bash
/resume         # browse recent sessions
/resume last    # jump back into the most recent one
```

```bash
nanocoder --continue    # or resume from your shell at launch
```

Sessions are saved every 30 seconds by default and kept for 30 days.

## Tracking Complex Work

For multi-step tasks, the [task management](task-management.md) system keeps you and the AI aligned:

```bash
/tasks add Implement authentication
/tasks add Write tests for auth module
/tasks add Update API documentation
```

The AI also has a task tool and will proactively create and update tasks when working on involved problems. Task state lives with the session rather than in your project directory, and is restored when you resume.

For work that spans sessions or has real ordering constraints, plan mode can
persist its output as a dependency graph instead. The graph is written to
`.nanocoder/plans/`, and `/plans` shows a progress dashboard such as
"3/12 done, blocked on auth". See [Persistent Plan Graphs](persistent-plans.md).

## Customizing Nanocoder

### Project Setup with `/init`

Run `/init` or `nanocoder init` to analyze your project and generate an `AGENTS.md` file — a project-specific prompt that gives the AI context about your codebase, conventions, and tooling. Use `--preset react`, `--preset nextjs`, or `--preset rust` to add bundled stack guidance, a `.nanocoderignore`, and a `/check` command skill. Use `/init --force` to regenerate `AGENTS.md`; existing preset files are preserved.

`AGENTS.md` is loaded in layers. `<config dir>/AGENTS.md` applies machine-wide rules to every project (it follows `NANOCODER_CONFIG_DIR`), the project-root file describes the repository, and nested `AGENTS.md` files are picked up from directories the AI actually reads or edits during the session. Files are ordered from broadest to closest, so a nested file wins when rules conflict. Each file is capped at 32,000 characters after imports are expanded, so the project-root file and everything it imports share that total. Truncation adds a note for the model and a warning in the chat. All layers are controlled together by the [Tune](tune.md#include-agents-md) **Include AGENTS.md** setting.

A long `AGENTS.md` can be split into focused files and pulled back in with `@path` imports. A line that is only a reference, such as `@docs/testing.md` or `@.nanocoder/rules/style.md`, is replaced by that file's contents when the prompt is built, recursively, so the model receives the guidance itself rather than a path it has to go read.

Imports resolve relative to the importing file and must stay inside the project root, checked again after resolving symlinks, so an `AGENTS.md` from a repository you cloned cannot pull in files from elsewhere on your machine, including your Nanocoder config directory (which holds `agents.config.json` and any provider credentials in it). A `@~/...` reference is home-relative but still subject to that check, so in practice it resolves only if the target is inside the project. Paths inside `.git` and files covered by the project's `.gitignore` or `.nanocoderignore` are refused as well, so a cloned repository cannot get a token from the origin URL or a local `.env` sent to the provider. The line must start at the beginning of the line and nothing else may be on it; indented lines, inline mentions and lines inside fenced code blocks are left untouched, so the syntax can be documented in place. Nesting stops after five levels and each import and the expansion as a whole are size-capped; a file imported from two unrelated places is expanded both times, while a repeat along the same chain is reported as a cycle. Anything that cannot be loaded is reported as a warning instead of failing silently. This also applies to the user-level `<config dir>/AGENTS.md`: its imports are bounded to the current project, so `@style.md` beside it in the config directory is refused.

### Skills: the unified extension model

**[Skills](skills.md)** are the umbrella for everything you can plug into Nanocoder — custom commands, subagents, custom tools, and event-driven triggers all live under one model. A skill is either a single `.md` file (a one-member skill) or a directory under `.nanocoder/skills/<name>/` (a bundle that ships a command + subagent + tools together).

```bash
/skills              # list every loaded skill
/skills show k8s     # inspect a skill (members, subscriptions, source)
/skills create k8s   # scaffold a new bundle
```

For most cases, you'll work at the skill level. The per-primitive pages below cover the member-specific details.

### Skill primitives

These are the kinds of members a skill can contain. Each page covers its primitive's specifics — combining them into a cohesive skill is documented in [Skills](skills.md).

- **[Custom Commands](custom-commands.md)** — reusable prompts invoked as `/command`. Support parameters, aliases, auto-injection, namespacing.
- **[Subagents](subagents.md)** — specialized AI agents the main agent can delegate to. Isolated context, filtered tools, optionally a different model.
- **[Custom Tools](custom-tools.md)** — model-callable shell scripts with declared input schemas and approval policy.
- **Event subscriptions** - cron, `file.changed` and `ci.job.failed` triggers that fire skill members through the per-project daemon. See [Skills → Event subscriptions](skills.md#event-subscriptions).

### Examples

The **[examples/](https://github.com/Nano-Collective/nanocoder/tree/main/examples)** folder in the repository has small recipes you can copy: skill bundles with cron and `file.changed` triggers, a custom tool, a hook, a plugin, a CI workflow, an `AGENTS.md` for small models, and local provider configs. CI loads every one of them with the same code Nanocoder uses, so they stay current. From a checkout, install a bundle with `nanocoder skills add ./examples/pr-reviewer`.

### Lifecycle Hooks

Where skills bring an AI to something that changed, **[lifecycle hooks](hooks.md)** run your own shell command at a fixed point in the agent loop — before or after a tool, on session start/end, on prompt submit, before compaction, when a turn ends, or when a subagent finishes. No model, no tokens, and they fire every time:

```json
{"nanocoder": {"hooks": {
  "post-tool-use": [
    {"matchTools": ["write_file", "string_replace"], "command": "biome check --write \"$NANOCODER_FILE\""}
  ]
}}}
```

A `pre-tool-use` hook that exits non-zero denies the tool call and tells the model why, which makes rules like "never touch `.env`" enforceable rather than merely requested. A `turn-end` hook runs once the model has finished, sees the files the prompt changed in `NANOCODER_FILES_CHANGED`, and can hand a failed check back to the model for one more pass.

### Plugins

For logic that is easier to write in JavaScript than in a shell command, drop an `.mjs` file in `.nanocoder/plugins/`. An [in-process plugin](hooks.md#in-process-plugins) can block a tool call, add text to a tool result, deny a permission prompt, append context to your prompt, or observe compaction. Plugins only load in a directory you have trusted.

### Formatters and Auto-Commit

Two settings in `agents.config.json` act on every file the agent writes:

- **[Formatters](../configuration/index.md#formatters)** (`nanocoder.formatters`) run tools such as Prettier, Biome or gofmt on matching files after each write, and tell the model when the file changed so its next edit starts from what is on disk.
- **[Auto-commit](../configuration/index.md#auto-commit)** (`nanocoder.autoCommit`) commits each successful file edit on its own, with a message the model writes from the diff. It is off by default.

### File Explorer

The [file explorer](file-explorer.md) gives you an interactive tree view of your project for browsing and selecting files as context:

```bash
/explorer
```

Navigate with arrow keys, select files with **Space**, search with **`/`**, and press **Esc** to add your selection as `@file` mentions. It shows token estimates so you know how much context you're adding.

## Integrations

### VS Code Extension

The [VS Code extension](vscode-extension.md) bridges your editor and the CLI:

```bash
nanocoder --vscode
```

Features include live diff previews of proposed changes, right-click "Ask Nanocoder about this" for selected code, and LSP diagnostics sharing.

### ACP (Zed and other editors)

Run Nanocoder as an [Agent Client Protocol server](acp.md) so ACP-compatible editors like Zed, JetBrains IDEs, Neovim (CodeCompanion) and Emacs (agent-shell) can drive it as a native agent — with diffs, tool cards, permission prompts, and model switching rendered in the editor:

```bash
nanocoder --acp
```

### Language Servers

When a language server is connected (`/lsp` lists them), the AI can read diagnostics with `lsp_get_diagnostics` and format a file with `lsp_format_document`, which formats through the language server, honours `.editorconfig` indent settings, and writes the result to disk. Formatting is a file edit, so it follows the same approval rules as other edits.

### Browser

The built-in [`browser` tool](browser.md) drives a headless Chromium page: the model can open a URL (including a local dev server), click, type, and take screenshots that vision models can see. Chromium is installed separately with the command the tool prints the first time it is missing. It asks for approval in every mode except yolo.

Text that `fetch_url`, `web_search`, the `browser` tool or an MCP server brings back is text you did not write, so it reaches the model inside an external-content frame and is marked in the chat — see [External Content](external-content.md).

### Voice Mode

Run `/voice` to talk to Nanocoder instead of typing. [Voice mode](voice-mode.md) supports push-to-talk on **Ctrl+G** or hands-free speech detection, uses local Whisper and Piper by default, and installs its audio tools on first use.

### MCP Servers

Extend Nanocoder's capabilities by connecting [MCP (Model Context Protocol) servers](../configuration/mcp-configuration.md). MCP servers add new tools the AI can use — from database queries to API calls to custom integrations.

You can also run Nanocoder itself as an MCP server with [`nanocoder mcp serve`](mcp-server.md), so Codex and other stdio-capable MCP clients can call its task and review tools.

```bash
/settings mcp   # interactive setup wizard
/mcp            # see connected servers and tools
```

## Feature Reference

| Feature | Description |
|---------|-------------|
| [Skills](skills.md) | **Umbrella** — unified extension model for commands, subagents, tools, and event triggers |
| [Custom Commands](custom-commands.md) | Reusable AI prompts as markdown files (a kind of skill member) |
| [Subagents](subagents.md) | Specialized AI agents with isolated context (a kind of skill member) |
| [Custom Tools](custom-tools.md) | Model-callable shell scripts (a kind of skill member) |
| [Lifecycle Hooks](hooks.md) | Shell commands run at fixed points in the agent loop, able to veto a tool call, plus in-process JavaScript plugins |
| [Commands Reference](commands.md) | All slash commands and special input syntax |
| [Development Modes](development-modes.md) | Normal, auto-accept, yolo, plan, and architect modes |
| [Context Compression](context-compression.md) | Managing token usage in long conversations |
| [Checkpointing](checkpointing.md) | Saving snapshots and restoring files |
| [Session Management](session-management.md) | Automatic session saving and resumption |
| [Storage Diagnostics](storage-diagnostics.md) | Read-only storage overview and JSON report |
| [Task Management](task-management.md) | Tracking multi-step work |
| [Persistent Plan Graphs](persistent-plans.md) | Durable, dependency-aware plans that survive session restarts |
| [Semantic Memory](semantic-memory.md) | Save durable project facts and recall them automatically across sessions |
| [File Explorer](file-explorer.md) | Interactive file browser for context selection |
| [Image Attachments](image-attachments.md) | Send screenshots and images to vision-capable models |
| [VS Code Extension](vscode-extension.md) | Editor integration with live diff previews |
| [ACP](acp.md) | Run as an Agent Client Protocol server for editors like Zed |
| [MCP Server](mcp-server.md) | Expose Nanocoder's task and review tools over MCP stdio |
| [Tune](tune.md) | Runtime model tuning for tool profiles, parameters, and compaction |
| [Desktop Notifications](notifications.md) | Get notified when Nanocoder needs your attention |
| [Keyboard Shortcuts](keyboard-shortcuts.md) | Complete keyboard shortcut reference |
| [Swarm](swarm.md) | Parallel agents in separate Git worktrees, combined into verified patches (`nanocoder swarm`) |
| [Verify](verify.md) | Headless, read-only PR review from the command line (`nanocoder verify --pr <n>`) |
| [Shell Completions](shell-completions.md) | Tab completion for the `nanocoder` CLI in bash, zsh and fish |
| [Tool Output Conventions](tool-output-conventions.md) | What the file tools return to the model after reads and edits |
| [Edit Recovery](edit-recovery.md) | The evidence an edit tool returns when its search text does not match the file |
| [Browser Tool](browser.md) | Headless Chromium the model can navigate, click, type into and screenshot |
| [Voice Mode](voice-mode.md) | Push-to-talk or hands-free speech input and spoken replies |

## Additional working directories

Use trusted sibling repositories and read-only reference directories with `--add-dir`, `--add-dir-ro`, or `/add-dir`. See [Additional working directories](additional-directories.md).
