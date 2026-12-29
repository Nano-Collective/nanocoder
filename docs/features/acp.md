---
title: "ACP (Editor Integration)"
description: "Run Nanocoder as an Agent Client Protocol server for editors like Zed and the VS Code sidebar"
sidebar_order: 9
---

# ACP (Agent Client Protocol)

Nanocoder can run as an [Agent Client Protocol](https://agentclientprotocol.com) (ACP) server, letting ACP-compatible clients drive it as a native coding agent. Instead of the Ink terminal UI, Nanocoder speaks JSON-RPC over stdin/stdout, and the client renders the conversation, tool calls, diffs, and permission prompts in its own UI.

```bash
nanocoder --acp
```

You normally don't run this command yourself — the editor or extension spawns it for you (see [Setup in Zed](#setup-in-zed), [Xcode](#setup-in-xcode), [JetBrains IDEs](#setup-in-jetbrains-ides), [Neovim](#setup-in-neovim-codecompanion), [Emacs](#setup-in-emacs-agent-shell) and the [VS Code extension](vscode-extension.md)).

## ACP vs. the VS Code companion

ACP is the transport for both the **VS Code sidebar chat** and other ACP clients (Zed, etc.). The older `--vscode` WebSocket path is a separate, opt-in **legacy terminal companion** for Ink TUI sessions — not how the sidebar works.

| | Transport | Flag | Clients |
| --- | --- | --- | --- |
| **ACP** | JSON-RPC over stdin/stdout | `--acp` | VS Code sidebar, Zed, and other ACP clients |
| **Legacy companion** | WebSocket | `--vscode` | VS Code (opt-in terminal companion) |

With ACP the **client is the UI**: the agent runs headless and everything (streaming text, tool cards, diffs, approvals) is rendered by the editor or sidebar. The legacy `--vscode` companion keeps the Nanocoder terminal TUI in charge and adds diff previews and editor context on top — see [Legacy Companion Mode](vscode-extension.md#legacy-companion-mode).

## What works over ACP

- **Streaming responses** including reasoning/thinking, rendered in the editor's agent panel.
- **Tool calls with rich cards** - file tools report their kind and the files they touch, and edits (`string_replace`, `write_file`) include a **before/after diff** the editor can preview. A call that fails (a non-zero exit, a missing file, a validation error) settles with status `failed`. Every tool call a subagent makes is announced as well, not only the ones that need approval, and settles with its real status; a call the subagent is refused leaves a failed card.
- **Permission prompts** — tools that need approval surface as the editor's own allow/deny prompt, respecting the current [development mode](development-modes.md). When it is safe to, the prompt also offers an `allow_always` option ("Allow `pnpm test` for this session"): it approves the call and skips the prompt for the calls it covers for the rest of that ACP session only, on the same terms as [the terminal prompt](development-modes.md#answering-an-approval-prompt). There is no `reject_always`.
- **Approval policy** — tools in an [`alwaysAllow`](../configuration/index.md#tool-auto-approval) list (the top-level one, or an MCP server's) never prompt in `normal` mode. The `session/new`, `session/load` and `session/resume` responses list the offered tools that skip the prompt this way under `_meta["nanocoder/approval"].alwaysAllow`, so a client can show them. The report does not change how approvals are decided.
- **Development modes** - `normal`, `auto-accept`, `yolo`, `plan`, and `architect` are exposed as ACP session modes and selectable from the editor (sessions start in the `defaultMode` from `agents.config.json`, read for the session's folder and then your global config, or in `auto-accept` when none is set; `auto-accept` still asks before bash commands and before `file_op` deletes a file or overwrites one with a move or copy). Pass `--mode <mode>` in `args` to start every session in another mode, whatever `defaultMode` says. An unknown mode ID is rejected with an invalid-params error and leaves the mode unchanged, and each change is confirmed with a `current_mode_update` notification. A mode change sent while a prompt is running applies to that prompt straight away: the next model request is offered the new mode's tools, each call is approved under the new mode, and a call the new mode no longer offers (for example an edit after switching to `plan`) is refused. A call that is already running is not interrupted.
- **Model display and switching** — the editor shows the current model and lets you switch between the models configured for your active provider.
- **Per-session model** — the provider and model belong to each session. Changing them with `session/set_config_option` affects only that session: other sessions keep theirs, and a turn that is already running finishes on the model it started with, so the change applies from the next turn. The config options returned by `session/new`, `session/load`, `session/resume` and `session/set_config_option` are the session's own, and the saved session records them. `session/resume` and `session/load` put a session back on the provider and model it was saved with; if either is no longer available it stays on the default and the response carries `_meta["nanocoder/modelFallback"]` with the saved `{provider, model}`. A new session starts from the default, which is the model the agent started with or the most recent selection made in any session (a provider picked in another project counts only if the launch directory configures it the same way; a session in another project can start on that project's provider instead; see [Requirements](#requirements)). `agentCapabilities._meta.nanocoder.perSessionModel` is `true` when the agent works this way, so a client can offer per-thread model controls only then. A session only gets a client of its own once it picks a different provider or model, and the last-used model and auto-commit follow the most recent selection. The subagents a session starts use the provider and model the session is on. The provider's tune settings, including aggressive compaction, apply to that session only. A provider that lists no models leaves the session with no model, not the previous provider's.
- **`ask_user`** — when the agent asks a clarifying question, the options appear as selectable buttons in the editor. (Selection only; a free-form typed answer is not available over ACP.)
- **`@`-mentioned files** — files you reference in the editor are read and included in the prompt, using the editor's live buffer (including unsaved edits) when available.
- **Session persistence** - ACP sessions are saved to disk like TUI sessions (see [Session Management](session-management.md)). Loading or resuming a thread replays its history, even after the editor and agent restart. If the editor disconnects while a prompt is running, the turn is stopped and what it did so far is saved. Loading or resuming a session ID that is neither in memory nor on disk fails with `Session not found on disk: <id>` instead of creating an empty session; only `session/new` creates one.
- **Session management** - clients can list, resume, close and delete sessions. Nanocoder also answers a `_nanocoder/renameSession` extension method (`sessionId`, `title`; see [Extension methods](#extension-methods)), and new sessions get a generated title from the first message. `session/list` entries carry `_meta["nanocoder/pinned"]`, and the `initialize` response carries the effective `retentionDays` and `maxSessions` in `_meta["nanocoder/retention"]`. Replayed `user_message_chunk` and `agent_message_chunk` updates carry `_meta["nanocoder/sentAt"]`: the time the message was sent in epoch milliseconds, or `null` for a session saved before times were recorded.
- **MCP servers from the editor** - the `mcpServers` an editor sends on `session/new`, `session/load` and `session/resume` (stdio and HTTP) are connected for that session only, on top of your own MCP configuration. Their tools exist only in that session, and in any subagent it starts; other sessions and your config files are never touched. `session/load` and `session/resume` replace the session's previous set, and `session/close` disconnects it. A server that fails to connect, or one that uses SSE (not supported), is logged and skipped, and the request still succeeds. Their tools follow the same approval rules as MCP tools from your own config (they ask in `normal` mode, ask in `auto-accept` unless the server annotates them read-only, and run unprompted in `yolo`; a client cannot pre-approve them), and a tool whose name an existing tool already has is skipped. Because the editor launched the agent, its servers are trusted like the rest of what it sends and are not run through the project-config security check.
- **Turning tools off for a session** - an editor that provides its own version of a tool, such as a browser, can ask Nanocoder not to offer the built-in one: send `_meta: {"nanocoder/disabledTools": ["browser"]}` on `session/new`, `session/load` or `session/resume`. The names are added to your own [`disabledTools`](../configuration/index.md#disabling-tools), never replacing it, and apply to that session only: the tools are left out of the tool list and the prompt, a call the model makes to one anyway is refused with an error and nothing runs, and subagents the session starts respect the same list. Other sessions are unaffected, and your config files are never read or changed for this. The response `_meta` reports the list in effect under the same key (yours and the editor's), so an editor can check that it was honoured. It is not saved with the session, so send it on every new, load and resume (a load or resume without it turns nothing off). A name that is not a known tool is ignored, and left out of the reported list.
- **Images** - PNG, JPEG, GIF and WebP attachments are sent to the model as images.
- **Slash commands** - `/clear`, `/help` and your custom commands work in any client. The other built-in commands (`/copy`, `/model`, `/provider`, `/settings`, `/init`, `/theme`, `/compact`, `/context-max`, `/usage`) are answered with a short reply instead of running. The wording depends on `clientInfo` from `initialize`: the VS Code extension (`Nanocoder VS Code Extension`) gets replies that point at its sidebar and composer (the model picker and the Configuration popover; see [VS Code Extension](vscode-extension.md)), and every other client, including one that sends no `clientInfo`, gets neutral text that points at the client's own selectors and settings or at the interactive CLI. `/copy` is listed in `/help` only for the VS Code extension, and in other clients it replies that it isn't available. Replies already saved in a session keep the wording they were written with.

## Extension methods

ACP reserves method names starting with `_` for custom methods. Nanocoder's are:

| Method | Params | What it does |
|--------|--------|--------------|
| `_nanocoder/renameSession` | `sessionId`, `title` | Sets a session's title |
| `_nanocoder/pinSession` | `sessionId`, `pinned` | Marks a session as retained, or clears the mark, so retention skips it (see [Pinned sessions](session-management.md#retention-and-pinned-sessions)) |
| `_nanocoder/timeline/list` | `sessionId` | Lists the session's file-change checkpoints, including which `filesChanged` were `createdFiles` and the `turnId` of the prompt that made them |
| `_nanocoder/timeline/revert` | `sessionId`, `checkpointId`, optional `overwriteChanged` | Reverts the files and history to before a checkpoint. Returns `filesRestored`, `filesFailed` and `filesKept`, so a partial restore is visible to the client. `filesKept` lists files left alone because they changed since the agent last touched them, or because the checkpoint does not record how the agent left them; pass `overwriteChanged: true` to revert those too |
| `_nanocoder/timeline/read` | `sessionId`, `checkpointId`, `path` | Reads a file as it was just before a checkpoint's tool call (read-only; see [Reading before-images](#reading-before-images)) |
| `_nanocoder/retryTurn` | `sessionId`, optional `promptText` | Removes the last turn so the prompt can be sent again |
| `_nanocoder/cancelSubagent` | `sessionId`, `childRunId` | Cancels one running subagent; the turn and the other subagents carry on (see [Subagent events](#subagent-events)) |

The agent also sends two notifications: `_nanocoder/sessionTitleChanged` when it titles a session in the background, and `_nanocoder/subagent` as each subagent run progresses (see [Subagent events](#subagent-events)).

**Capability detection.** `initialize` lists the exact names under `agentCapabilities._meta.nanocoder`:

```json
{"nanocoder": {"extMethods": ["_nanocoder/renameSession", "..."], "extNotifications": ["_nanocoder/sessionTitleChanged", "_nanocoder/subagent"]}}
```

Take the names from that list as they are rather than building them from a prefix. An agent that doesn't list a method doesn't support it under that name.

**Deprecated aliases.** The first five methods are still answered under their bare names (`renameSession`, `pinSession`, `timeline/list`, `timeline/revert`, `retryTurn`) for clients that predate the prefix. Methods added since, such as `timeline/read` and `cancelSubagent`, have no bare name. The first use of each logs a deprecation notice. The aliases will be removed in a later release, announced in the changelog.

**Unknown methods.** A custom request the agent doesn't recognise fails with the standard JSON-RPC "Method not found" error (`-32601`), so "not supported" can be told apart from "failed".

### Reading before-images

`_nanocoder/timeline/read` returns the saved copy of one file from just before a checkpoint's tool call. It only reads: files, history and the checkpoint index are not touched. The result is one of:

- `{"kind": "text", "content": "..."}` - the file's contents before the call.
- `{"kind": "created"}` - the file did not exist before the call, so there is no before-image.
- `{"kind": "unavailable", "reason": "..."}` - there is nothing to return. This covers a checkpoint that was reverted or pruned, a path the checkpoint does not hold, a binary file, a saved copy that is not valid UTF-8 (returning it as text would lose the original bytes; a revert still restores it exactly), and a saved copy that is missing from disk.

`path` is relative to the session's working directory, or an absolute path inside it. A path outside the working directory fails with an error. The session must be loaded, as for `timeline/list`.

**Finding the baseline for a turn.** Each checkpoint is one tool call, and one prompt can make many of them over several model round-trips. `truncateToMessageIndex` does not mark a turn: it moves forward with every round-trip, so two edits the agent makes for one prompt can carry different values. Use `turnId` instead. Every checkpoint recorded while the agent works on one prompt has the same `turnId` in `timeline/list`.

The file as it was before the agent's turn is the before-image from the checkpoint with the lowest `seq` among those that share the turn's `turnId` and whose `filesChanged` contains the path. If that checkpoint also lists the path in `createdFiles`, the file did not exist before the turn. Checkpoints recorded by an older Nanocoder have no `turnId`, so their turns cannot be told apart. If the turn's earliest checkpoints were pruned (see the limits below), the earliest one left may already include the agent's own earlier edits.

Use `createdFiles` from `timeline/list` to tell a created file from an edited one without a read.

**Limits.**

- Binary files are never saved, so they always read as `unavailable`.
- A session keeps at most 50 checkpoints; older ones read as `unavailable`. Reverting deletes the reverted turn's checkpoints and every later one, so those read as `unavailable` too.
- Timelines of sessions untouched for 7 days, or beyond the 20 most recent, are pruned.
- A shell command or other tool whose targets are not known up front gets a checkpoint only when the Git scan of the workspace before and after the call is complete. A scan that hit its file cap, or that could not run, records none.
- There is no size cap: a large text file is returned whole.

### Subagent events

When the agent delegates to a subagent, the parent `agent` tool call's title is refreshed with progress, and the subagent's own tool calls appear as `subagent:` cards, as before. A client that wants each subagent as its own run can also read the `_nanocoder/subagent` notifications, which carry:

| Field | Meaning |
|-------|---------|
| `sessionId` | The session the run belongs to |
| `toolCallId` | The parent's `agent` tool call that started the run |
| `childRunId` | Identifies the run for as long as it lives |
| `parentRunId` | The run that started this one; empty for a child of the turn |
| `name` | The subagent's name |
| `status` | `started`, `progress`, `completed`, `failed` or `cancelled` |
| `tokenCount`, `toolCallCount`, `lastTool` | Progress, on `progress` and `completed` events |
| `result` | The subagent's final output, on `completed` |
| `error` | Why the run ended, on `failed` and `cancelled` |

Every run sends `started`, then any number of `progress`, then exactly one of `completed`, `failed` or `cancelled`. Runs that overlap each send their own events; tell them apart by `childRunId`. A client that ignores the notification sees nothing different.

**Cancelling one run.** `_nanocoder/cancelSubagent` with the `sessionId` and `childRunId` ends that run and returns `{"cancelled": true}`. The run reports `cancelled`, its parent `agent` call gets a "Subagent was cancelled" result, and the turn and the other subagents carry on. It returns `{"cancelled": false}` when there is nothing to cancel: the run already ended, or belongs to another session. Cancelling the turn with `session/cancel` still cancels every run.

**Approvals.** The permission request for a subagent's tool call (its tool call ID starts with `subagent:`) carries the run in the request's `_meta` as `nanocoder/childRunId`.

## Setup in Zed

[Zed](https://zed.dev) is the reference ACP client. Register Nanocoder as a custom agent in Zed's `settings.json` (`Cmd+,`, or **zed: open settings** from the command palette):

```json
{
  "agent_servers": {
    "Nanocoder": {
      "command": "nanocoder",
      "args": ["--acp"]
    }
  }
}
```

Then:

1. Open a project folder in Zed (one that has a Nanocoder provider configured — see [Requirements](#requirements)).
2. Open the **Agent Panel** and use the **New Thread** dropdown.
3. Choose **Nanocoder** and start prompting.

To pin a specific provider or model for the editor session, add them to `args`:

```json
{
  "agent_servers": {
    "Nanocoder": {
      "command": "nanocoder",
      "args": ["--acp", "--provider", "ollama", "--model", "qwen2.5-coder:7b"]
    }
  }
}
```

Otherwise Nanocoder uses your configured default provider and last-used model. You can switch models later from Zed's model selector.

## Setup in Xcode

Xcode versions that support custom agents in the coding assistant can run Nanocoder over ACP:

1. Find the full path to Nanocoder with `which nanocoder`. Xcode doesn't read your shell's `PATH` or expand `~`, so it needs the absolute path.
2. Trust your project folder once: open a terminal in it, run `nanocoder` and accept the trust prompt. `nanocoder --acp` refuses a folder you haven't trusted (see [Troubleshooting](#troubleshooting)).
3. In Xcode, choose **Xcode > Settings**, select **Intelligence**, and click **Add an Agent**. The section and field names vary between Xcode versions.
4. Set the agent's command (labelled **Command** or **Executable**) to the path from step 1 and **Arguments** to `--acp`. To pin a provider or model, add them after it, e.g. `--acp --provider ollama --model qwen2.5-coder:7b`.

The flag is `--acp`, not a bare `acp` (the form some other agents use).

If the agent fails to start because `node` can't be found, set the command to the output of `which node` and **Arguments** to the Nanocoder path followed by `--acp`.

## Setup in JetBrains IDEs

JetBrains IDEs run custom ACP agents from the AI Chat tool window. A JetBrains AI subscription is not needed for a custom agent.

1. Find the full path to Nanocoder with `which nanocoder` (`where nanocoder` on Windows). JetBrains recommends an absolute path in `command`.
2. Trust your project folder once: open a terminal in it, run `nanocoder` and accept the trust prompt (see [Trusting a folder from a client](#trusting-a-folder-from-a-client)).
3. In the **AI Chat** tool window, open the **⋯** menu and choose **Add Custom Agent**. This creates and opens `~/.jetbrains/acp.json`.
4. Add Nanocoder under `agent_servers`. The key is the name shown in AI Chat:

```json
{
  "agent_servers": {
    "Nanocoder": {
      "command": "/absolute/path/to/nanocoder",
      "args": ["--acp"]
    }
  }
}
```

5. Save the file, then pick **Nanocoder** from the agent selector in AI Chat.

Add `--provider` and `--model` to `args` to pin them, as in the [Zed example](#setup-in-zed). The **⋯** menu also has **Get ACP Logs** for startup errors. The JetBrains AI Assistant [ACP page](https://www.jetbrains.com/help/ai-assistant/acp.html) has the full `acp.json` format, including `default_mcp_settings` for the MCP servers the IDE passes to agents.

This is the supported way to use Nanocoder in JetBrains IDEs until a native plugin exists.

## Setup in Neovim (CodeCompanion)

[CodeCompanion.nvim](https://codecompanion.olimorris.dev) talks to ACP agents through adapters. Nanocoder has no built-in adapter, so define one under `adapters.acp` and make it the chat adapter:

```lua
require("codecompanion").setup({
  adapters = {
    acp = {
      nanocoder = function()
        local helpers = require("codecompanion.adapters.acp.helpers")
        return {
          name = "nanocoder",
          formatted_name = "Nanocoder",
          type = "acp",
          roles = {
            llm = "assistant",
            user = "user",
          },
          commands = {
            default = { "nanocoder", "--acp" },
          },
          defaults = {
            mcpServers = {},
            timeout = 20000, -- milliseconds
          },
          parameters = {
            protocolVersion = 1,
            clientCapabilities = {
              fs = { readTextFile = true, writeTextFile = true },
            },
            clientInfo = {
              name = "CodeCompanion.nvim",
              version = "1.0.0",
            },
          },
          handlers = {
            lifecycle = {
              setup = function(self)
                return true
              end,
              auth = function(self)
                return true
              end,
            },
            request = {
              build_messages = helpers.build_messages,
            },
          },
        }
      end,
    },
  },
  interactions = {
    chat = {
      adapter = "nanocoder",
    },
  },
})
```

This follows CodeCompanion's [custom ACP adapter example](https://codecompanion.olimorris.dev/configuration/adapters-acp#creating-custom-acp-adapters). Run `:CodeCompanionChat` in a trusted project folder to start a thread. To pin a provider or model, add them to `commands.default`, e.g. `{ "nanocoder", "--acp", "--provider", "ollama", "--model", "qwen2.5-coder:7b" }`.

## Setup in Emacs (agent-shell)

[agent-shell](https://github.com/xenodium/agent-shell) runs ACP agents in an Emacs buffer. Add a Nanocoder config and register it in `agent-shell-agent-configs`:

```elisp
(defun my/nanocoder-agent-config ()
  (agent-shell-make-agent-config
   :identifier 'nanocoder
   :mode-line-name "Nanocoder"
   :buffer-name "Nanocoder"
   :shell-prompt "Nanocoder> "
   :shell-prompt-regexp "Nanocoder> "
   :client-maker (lambda (buffer)
                   (acp-make-client :command "nanocoder"
                                    :command-params '("--acp")
                                    :context-buffer buffer))))

(add-to-list 'agent-shell-agent-configs #'my/nanocoder-agent-config)
```

Then run `M-x agent-shell` in a trusted project folder and pick **Nanocoder**. To start it directly, evaluate `(agent-shell-start :config (my/nanocoder-agent-config))`. To pin a provider or model, add them to `:command-params`, e.g. `'("--acp" "--provider" "ollama" "--model" "qwen2.5-coder:7b")`.

If you set `agent-shell-agent-configs` to a function instead of a list, add `#'my/nanocoder-agent-config` to the list that function returns.

## Requirements

- Nanocoder installed and on your `PATH` (a global install puts `nanocoder` on `PATH`).
- A configured provider. The ACP server resolves provider and model the same way the CLI does — from the project's `agents.config.json` (or your global config). See [Providers](../configuration/providers/index.md).
- Each session works in the directory the editor names for it (the `cwd` in `session/new` or `session/load`), even if the agent process was started somewhere else. `session/resume` is the exception: it ignores the client's `cwd` and puts the session back in the directory it was saved with. Relative paths, `execute_bash`, the git tools, the project boundary for file tools, the system prompt and `AGENTS.md` all follow that directory, and a `cd` in one session does not move another.
- Each session also reads the project `agents.config.json` of its own directory, layered over your global config as the CLI does: `alwaysAllow`, `disabledTools`, lifecycle hooks, formatters, `sandbox`, `firewall`, `autoCommit`, auto-compact, retry and turn limits, `systemPrompt`, tune and the providers the model picker offers all come from there, so two sessions in different projects keep their own settings. A session in the directory the agent started in shares its configuration. Each session also loads `.nanocoder/plugins/` from its own directory (see [Hooks](hooks.md)).
- A session in another directory starts on the provider and model nanocoder started there would pick (your last-used provider if that project configures it, else its first one), unless that project configures the agent's current provider exactly as the launch directory does. If none of its providers can be reached, it stays on the agent's current one.
- A session in another directory also gets that project's custom tools, custom commands, skills and the MCP servers of its `.mcp.json` (with your global ones), in place of the launch directory's. They are set up the first time a session opens there, shared by every session in that directory, and disconnected when the agent exits. The first session waits up to 10 seconds for those MCP servers; slower ones keep connecting in the background, and their tools are offered from the next prompt after they are ready.

## Limitations

- **`ask_user` is selection-only.** ACP permission options have no text input, so the model receives whichever option you pick rather than a typed answer.
- **Audio and other image types are not processed.** Audio, and images other than PNG, JPEG, GIF and WebP, are noted to the model but not sent.

## Trusting a folder from a client

Run these in the project folder. Neither loads the folder's config, `.env` or anything else it defines.

- `nanocoder trust --status [--json]` prints the folder, a `status` (`trusted`, `not-trusted`, `changed` or `needs-re-approval`), a `summary` of what the folder will run, and its `fingerprint`.
- `nanocoder trust --grant <fingerprint>` saves the folder only if its fingerprint still matches the one given. It exits `1` if the folder changed in the meantime, so the user can be asked about the new contents.

- `nanocoder trust --list [--json]` lists the folders that have saved trust, and `nanocoder trust --revoke [<path>]` removes the entry for the folder, or for `<path>`, so it is asked about again.

Each trust entry records which fingerprint version it was saved with. An entry from another version reads as `needs-re-approval` instead of `changed`.

A client that stays connected can do the same without starting a CLI process, with these requests. Each takes an absolute `cwd`, and none of them loads anything the folder defines. They are advertised in `agentCapabilities._meta.nanocoder.extMethods`.

- `_nanocoder/trust/status` returns `{path, status, summary, fingerprint}`, as `trust --status --json` does.
- `_nanocoder/trust/grant` takes `{cwd, fingerprint}` and saves the folder only if its fingerprint still matches. It fails if the folder changed in the meantime, and returns the new status when it succeeds.
- `_nanocoder/trust/revoke` removes the entry and returns `{path, revoked, closedSessions}`. It ends every session open in that folder, without running `session-end` hooks, and disconnects the MCP servers it set up for them. An agent that was started in that folder refuses new sessions there until the folder is trusted again (unless it runs with `--trust-directory`), and keeps what it loaded at startup until it restarts.

### Choosing a model before a session exists

A client can show the model picker on an empty thread without opening a session, which would otherwise create one per click.

- `_nanocoder/providers/add` takes `{cwd, preset, model}` and returns `{added}`. Ask the user before changing their global settings. The folder must be trusted. Ollama and LM Studio use their local endpoints. Google, Anthropic, OpenAI and OpenRouter require the corresponding environment variable (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY`). Only the variable reference is saved. Duplicate names and custom URLs are refused. Refresh the provider list before starting a session.
- `_nanocoder/providers/setup` accepts a trusted absolute `cwd` and an `action`. Use `templates` to read the CLI presets, defaults, required fields and available key references. For `discover` or `save`, include the template ID as `template`, a `scope` and string-valued `answers` keyed by field name. For example, a hosted preset with defaults can take just `apiKey`. The custom template accepts an HTTPS or loopback HTTP `baseUrl` and an optional `sdkProvider` of `openai-compatible`, `anthropic` or `google`.
  - Ask before discovery or saving. Discovery returns `{models}` without writing settings. If it returns an empty list, allow manual entry. Save accepts up to 100 comma-separated IDs in `answers.model` and returns `{added, models}` in selection order.
  - For a key or environment reference, check that `templates` reports `keyVerification: true`. Explain that testing the first selected model may count towards usage. After consent, send `verifyKey: true` with `save`. Nanocoder sends one short request with no conversation, project files or tools. Only a successful check permits the save. A `verificationError` of `credentials`, `permission`, `quota`, `model`, `connection` or `response` leaves the provider unchanged. Allow corrections and retry. Omit `verifyKey` for discovery, keyless servers and sign-in presets.
  - Use `session` for a pasted key. It stays in memory for that folder until the process exits. The `project` and `user` scopes save settings with no key or a reference to the preset's available environment variable, such as `$OPENROUTER_API_KEY`. Never log the answers.
  - When a trusted launch folder has no provider, `_nanocoder/models/list` returns `{needsProvider: true}`. Configure the first provider there and list models again before opening a session. A project-scoped endpoint changes the folder fingerprint, so handle a fresh trust request before continuing. Clients should check for the method in `extMethods` before offering setup.
- `_nanocoder/models/list` takes `{cwd, provider?}` and returns `{providers, provider, model, models}`: the providers configured for the folder, what a new session there would start on, and the models of that provider. With `provider` it returns that provider's models instead, which may ask the provider over the network. It opens no session, saves nothing and does not change the last used provider or model. It needs the folder to be trusted, like `session/new`.
- `session/new` reads `_meta["nanocoder/startWith"]` as `{provider?, model?}` and starts the session on that choice. It applies to that session only: later sessions still start on the last used model. A choice Nanocoder cannot use is logged and skipped, and the response's config options show what is in effect.

A session's `cwd` is checked too. `session/new`, `session/load` and `session/resume` for a folder other than the one `nanocoder --acp` started in fail unless that folder is trusted on its own. The error has code `-32003` and `data["nanocoder/trustRequired"]` = `{cwd, status}` (status as in `trust --status`), so a client can run the two commands above in that folder and retry.

### Waiting for trust

By default `nanocoder --acp` exits with code `3` when the folder it starts in is not trusted, so a client has to start it once just to find that out. With `--wait-for-trust` it stays running instead, so a client that stays connected can use the requests above and then open a session without restarting it.

- Until the folder is trusted, nothing it defines is loaded: no `.env`, `agents.config.json`, hooks, plugins, MCP servers or LSP servers. `initialize` and the `_nanocoder/trust/*` requests answer as usual, and `initialize` leaves out `nanocoder/retention`.
- Requests that would read the folder's config fail with the `-32003` error above. They are opening a session, listing, resuming or deleting saved sessions, and `_nanocoder/renameSession` and `_nanocoder/pinSession`. The error's `cwd` is the folder `nanocoder --acp` started in, whatever folder the request named.
- The first such request after the folder is trusted, by `_nanocoder/trust/grant` or by `nanocoder trust --grant` in another terminal, loads the folder's config and then runs. If loading fails, the error is returned and the next request tries again.

Without the flag nothing changes, and `--wait-for-trust` is refused without `--acp`. Keep it off for clients that rely on exit code `3`, such as the VS Code extension.

## Troubleshooting

**Nanocoder doesn't appear / the thread fails to start**

- Confirm `nanocoder --acp` runs from your shell. If the editor was launched from the desktop (not a terminal), it may not see your shell's `PATH` — use an absolute path to the binary, or to the Node runtime, in the `command`/`args`.
- Check the editor's agent/log output for the spawn error.

**"Directory ... is not trusted" and it exits immediately**

- `nanocoder --acp` refuses a directory you haven't trusted, because it loads that directory's `agents.config.json`, hooks and MCP servers. Trust the folder by running `nanocoder` there once, set `NANOCODER_TRUST_DIRECTORY=1`, or add `--trust-directory` to the editor's `args` for a one-off. The VS Code extension adds it for you when the workspace is trusted in VS Code.
- A trust refusal exits with code `3`; every other startup failure exits with `1`. A client can use that to show its own trust prompt, then check the folder with `nanocoder trust --status --json` and save exactly what it showed with `nanocoder trust --grant <fingerprint>`. See [Trusting a folder from a client](#trusting-a-folder-from-a-client) above.

**"No provider configured" or it exits immediately**

- The open folder has no resolvable provider/model. Add an `agents.config.json` to the project (or your global config), or pass `--provider`/`--model` in `args`. See [Configuration](../configuration/index.md).

**Tagged files aren't seen by the model**

- Make sure you reference the file through the editor's own file-mention UI so it sends the file as a resource. Plain text that merely names a path is not read automatically.
