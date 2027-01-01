---
title: "Commands"
description: "Complete reference of built-in slash commands and special input syntax"
sidebar_order: 5
---

# Commands Reference

Type `/` in the chat input to see available commands. All commands start with `/` and can be invoked at any point during a session.

## Built-in Commands

| Command | Description |
|---------|-------------|
| `/help [command]` | Show available commands by category. `/help <command>` shows that command's usage, options, subcommands, aliases and examples |
| `/init` | Initialize the project with intelligent analysis and create `AGENTS.md`. Use `/init --preset <react\|nextjs\|rust>` for bundled stack guidance, ignore patterns, and a `/check` command skill; `/init --force` regenerates `AGENTS.md`, and `/init --lean` skips merging `CLAUDE.md` |
| `/setup-config` | Open a config file (`agents.config.json`, `.mcp.json`, preferences) in your `$EDITOR`; lists the project and global copies to pick from |
| `/clear` | Clear chat history |
| `/model [browse]` | Switch between available models from any configured provider. `/model browse` opens the OpenRouter model browser (searchable, filterable by open/proprietary): Enter copies the highlighted model's ID to the clipboard and, when the active provider is OpenRouter, also switches the session to that model |
| `/profile [name\|--clear]` | List configuration profiles, switch to a named profile, or clear the active profile (`/profile --clear`) (see [Named Configuration Profiles](../configuration/index.md#named-configuration-profiles)) |
| `/status` | Display current status (CWD, provider, model, theme, available updates, AGENTS setup) |
| `/tasks` | Manage task list for tracking complex work (see [Task Management](task-management.md)) |
| `/jobs` | Inspect and stop background bash jobs started with `execute_bash` `run_in_background: true`: `/jobs` lists them (id, status, runtime, command), `/jobs <id>` shows a bounded tail of the job's retained output — including text the model already read — without moving its `bash_output` cursor, `/jobs kill <id>` stops one and `/jobs kill all` stops every running job. A running-jobs count also appears in the status bar |
| `/plans` | View and manage persistent plan graphs: `/plans` (list), `/plans show [id]`, `/plans use <id\|none>`, `/plans delete <id>` (see [Persistent Plan Graphs](persistent-plans.md)) |
| `/settings` | Interactive settings menu. Accepts a tab name to jump straight there: `/settings providers`, `/settings mcp`, `/settings appearance`, `/settings input`, `/settings behavior`, `/settings advanced` |
| `/firewall` | Guard file edits made by the model: in `strict` mode block, in `lenient` mode only warn about, edits that delete existing tests, change exported signatures, add explicit `any` types, or touch protected paths. Off by default. Subcommands: `status`, `enable` (same as `mode strict`), `disable` (same as `mode disabled`), `mode <strict\|lenient\|disabled>`, `toggle <any\|tests\|exports>`, `protect <pattern>`, `unprotect <pattern>`, `reset`. Changes last for the session; set defaults under `nanocoder.firewall` (see [Mutation Firewall](../configuration/index.md#mutation-firewall)) |
| `/mcp` | Show connected MCP servers and their tools |
| `/commands` | List custom commands. Subcommands: `show <name>`, `create <name>` (see [Custom Commands](custom-commands.md)) |
| `/tools` | List available tools grouped by source (built-in, MCP, custom). Subcommand: `create <name>` (see [Custom Tools](custom-tools.md)) |
| `/agents` | List subagents. `/agents show <name>` for details, `/agents copy <name>` to customize, `/agents create <name>` to scaffold a new one (see [Subagents](subagents.md)) |
| `/checkpoint` | Save and restore file snapshots. Subcommands: `create`/`save [name]` (name optional, auto-generated when omitted), `list`/`ls`, `load`/`restore`, `delete`/`remove`/`rm`, `help` (see [Checkpointing](checkpointing.md)) |
| `/compact` | Compress message history to reduce context usage. Flags include `--llm`, `--mechanical`, `--default`, `--conservative`, `--aggressive`, `--preview` and `--restore`; `--strategy`, `--threshold`, `--auto-on` and `--auto-off` only change session settings (see [Context Compression](context-compression.md)) |
| `/context-max` | Set maximum context length for the current session (supports positive integer or decimal values, k/K and m/M suffixes), or inspect the resolved context source. `/context-max --reset` clears the session override. Also available as `--context-max` CLI flag |
| `/exit` | Exit the application |
| `/export` | Export the current session to a markdown file, or to JSON with `/export --json` or a `.json` filename. `/export --chat` writes markdown with only your prompts and the replies (see [Exporting a Session](#exporting-a-session)) |
| `/share` | Write the current session to a single, self-contained HTML page you can open in any browser or send to someone, with secrets redacted. `/share --json` writes the same content as deterministic JSON (see [Sharing a Session](#sharing-a-session)) |
| `/copy` | Copy the last assistant response to the system clipboard. Use `/copy code` to copy just the last fenced code block from the last response. When the system clipboard fails, and always over SSH, the text is also sent to the terminal clipboard through OSC 52; the terminal does not confirm receipt, and inside tmux you need `set -g allow-passthrough on` (and `set -g set-clipboard on` for bare sequences) |
| `/expand [n]` | Print tool result `n` in full. Long tool output is cut to 20 lines with a `/expand n` hint; run `/expand` without a number to list recent results |
| `/commit` | Generate a Conventional Commit message from staged Git changes. Add `--copy` (or `-c`) to also copy the message to the system clipboard (with the same OSC 52 fallback as `/copy`). A spinner shows while the model is working |
| `/review` | Grounded review of the current branch or one target: a read-only agent investigates the pinned revision, every issue must cite `file:line` on or near a changed line (within three lines, or at a deletion boundary), and an independent verifier re-checks it. Targets: a branch, PR number or GitHub PR URL, `last N commits`, or `working tree` (e.g. `/review`, `/review main`, `/review 42`, `/review last 3 commits`). Bare PR numbers are resolved across configured GitHub remotes and their fork parents; ambiguous numbers require a full PR URL. `/review deep [target]` adds specialist finders; `/review quick [<target>]` runs the one-shot diff review; `/review activity` shows the latest review's activity trace. Press `d` for details and `Esc` to cancel while it runs. See [code review](review.md) |
| `/doctor` | Show environment health report for bug reports; add `--probe` to check provider APIs, configured models, bundled `rg`, `git`, and Node support |
| `/btw <question>` | Ask a quick side question about the current conversation, even while the agent is working. It runs as a separate request with no tools, shows the answer in a panel (`Esc` closes or cancels it) and never enters the conversation history. The tokens still count towards `/usage` and `/stats` |
| `/whoami` | Show the active provider, model, base URL, and API key. The key keeps its first 3 and last 4 characters and hides the rest (keys under 20 characters are fully hidden), so the output is safe to screenshot |
| `/update` | Update Nanocoder to the latest version |
| `/usage` | Get current model context usage visually. Accepts `?context-max=<n>` to preview usage against a different limit (see [Inline Overrides](#inline-overrides)) |
| `/stats` | Lifetime usage (sessions, prompts, tokens). Ranges: `today` / `7d` / `3m` / `all-time` (default `7d`), either as an argument (`/stats today`) or with `←`/`→` in the view; `Esc`/`Enter` to close. `today` shows usage since local midnight across sessions with no cumulative chart. Use `/stats reset` to clear the ledger |
| `/tip [text]` | Show a random usage tip, shortcut, or slash command; pass text to pick from tips mentioning it |
| `/lsp` | List connected LSP servers |
| `/repomap` | Show a PageRank-ordered map of the codebase - the most-referenced files and the symbols they define. Use `/repomap --tokens <n>` to widen the map beyond its default 1024-token budget |
| `/skills` | List and inspect loaded skills. Subcommands: `show <name>`, `create <name>` (scaffold a bundle with AI assistance), `check <name>` (validate a bundle), `promote <name>` (copy a project skill to your personal config) and `demote <name>` (copy a personal skill into the project); `promote`/`demote` accept `--force` and `--move`. `/skills schedule` is a read-only view of the cron subscriptions skills declare (see [Skills → Event subscriptions](skills.md#event-subscriptions)) |
| `/resume` | Resume a previous chat session (aliases: `/sessions`, `/history`). Also available at launch via the `--resume`/`--continue` CLI flags. See [Session Management](session-management.md) |
| `/retry` | Re-run your last prompt and replace its previous attempt in conversation history. Use `/retry --model <id>` or `/retry --provider <name> --model <id>` to switch models first. Both flags also accept `=` (`--model=<id>` and `--provider=<name>`). Invalid arguments stop the retry. |
| `/rename` | Rename the current session. Name must be non-empty and 100 characters or less. See [Session Management](session-management.md) |
| `/fork` | Copy the current conversation into a new session and continue there. `/fork <title>` sets the fork's title; the original stays available in `/resume`. See [Session Management](session-management.md#forking-a-session) |
| `/explorer` | Interactive file browser to navigate, preview, and select files for context |
| `/tune` | Configure runtime model behaviour — tool profiles, compaction, native tools, model parameters (see [Tune](tune.md)) |
| `/ide` | Connect to an IDE for live integration (e.g., VS Code diff previews) |
| `/memory` | List, add, delete, propose, and accept project memories. `/memory add [--category <name>] <text>` saves one directly (see [Semantic Memory](semantic-memory.md)) |
| `/privacy` | Inspect what the prompt scrubber would remove from some text: `/privacy inspect <text>`. Scrubbing itself is switched on with the [`enablePromptScrubbing`](../configuration/preferences.md#what-gets-saved-automatically) preference (`/settings` → **Advanced** → **Privacy**) |
| `/credits` | Show project contributors and dependencies |
| `/login <codex\|copilot> [providerName]` | Log in via device flow. `/login codex` saves credentials for the "ChatGPT" provider and `/login copilot` for "GitHub Copilot", unless you name another provider |
| `/voice` | Configure [Voice Mode](voice-mode.md) (`/voice [on\|off\|hands-free\|ptt\|stt <local\|cloud>\|tts <local\|cloud>\|status\|mode <push-to-talk\|hands-free>]`) |

`/tip`, `/privacy` and `/credits` work as listed but are left out of the `/help` overview; `/help <command>` still shows their details.

After you approve a plan, `/retry` reruns the implementation. Any `!cmd` output after the retried prompt is dropped from conversation history. File edits from the previous attempt remain on disk.

### Renamed Commands

These older names were folded into other commands. They still work exactly as before, but are no longer listed in `/help` or offered as completions. `/help <old name>` opens the help for the command it now runs.

| Old name | Now |
|----------|-----|
| `/quit` | `/exit` |
| `/remember <text>` | `/memory add <text>` |
| `/codex-login [provider]` | `/login codex [provider]` |
| `/copilot-login [provider]` | `/login copilot [provider]` |
| `/model-database` | `/model browse` |
| `/schedule` | `/skills schedule` |

## Voice Mode

Nanocoder includes a local-first Realtime Voice Mode supporting push-to-talk, hands-free voice activity detection (VAD), barge-in interruption, and optional cloud STT/TTS. See [Voice Mode](voice-mode.md) for setup, the audio tools it installs, and its preferences.

| Command | Description |
|---------|-------------|
| `/voice` | Toggle voice mode on/off |
| `/voice on` / `/voice off` | Turn voice mode on or off explicitly |
| `/voice ptt` or `/voice push-to-talk` | Switch to push-to-talk mode (use `Ctrl+G` to record/submit) |
| `/voice hands-free` | Switch to hands-free mode (automatic VAD speech detection) |
| `/voice stt [local\|cloud]` | Configure speech-to-text backend (local Whisper or opt-in cloud) |
| `/voice tts [local\|cloud]` | Configure text-to-speech backend (local Piper or opt-in cloud; cloud sends generated text to OpenAI) |
| `/voice status` | Display current voice configuration and backend status |
| `/voice mode <push-to-talk\|hands-free>` | Set specific activation mode |

Push-to-talk (`Ctrl+G`) can interrupt a response at any point, including while it is being spoken. In hands-free mode, speech has to last about 300 ms before it counts, so a cough or a door does not cancel a run. Speech that starts while a response is being spoken is ignored, so the speakers cannot interrupt themselves; use `Ctrl+G` to cut playback short. Hands-free speech is also ignored while a typed prompt is running or a confirmation is on screen.

Hands-free mode is paused in yolo mode, so ambient speech cannot trigger unconfirmed tool calls. Cloud STT sends microphone audio to OpenAI, and cloud TTS sends the response text; both are opt-in and local is the default.

### Exporting a Session

```bash
/export                     # markdown, filename generated from your first prompt and the date
/export notes/auth.md       # markdown, your filename
/export --chat              # markdown, prompts and replies only
/export --chat "debug notes.md"
/export --json              # JSON, generated filename
/export --json run.json     # JSON, your filename
/export run.json            # a .json filename also selects JSON
```

`--chat` keeps your prompts and the assistant's text, code examples included. It leaves out tool calls, tool output and the messages Nanocoder generates itself. It cannot be combined with `--json` or a `.json` filename. It does not redact anything: a reply that quotes a secret still contains it.

JSON exports keep full message content and session metadata, for replay or evaluation. The file is written relative to the current directory and must stay inside the project: `~` is not expanded, `..` segments are refused, and absolute paths outside the project root are rejected. A generated filename gets a numeric suffix rather than overwriting an earlier export; a filename you type overwrites an existing file.

### Sharing a Session

```bash
/share                          # HTML page, filename generated from your first prompt and the date
/share notes/debug-session.html # HTML page, your filename
/share --json                   # the same content as deterministic JSON
/share run.json                 # a .json filename also selects JSON
/share --no-redact              # keep secrets in (read the file before you send it)
```

`/share` writes one HTML file that shows the conversation in order: your prompts, the assistant's replies and reasoning, and each tool call with its arguments and result (collapsed until you click it). Nothing is uploaded. The page is static: it runs no JavaScript and its Content-Security-Policy blocks every network request, so it is safe to open from an email or a chat attachment and works offline.

What is left out: the system prompt, and image data (an attached image is noted by its type only).

Secrets are redacted by default: common token formats (GitHub, OpenAI/Anthropic-style `sk-` keys, AWS access key IDs, Slack tokens, private key blocks), the values of environment variables whose names contain `TOKEN`, `KEY`, `SECRET` or `PASSWORD`, the `apiKey` of every configured provider, and values written next to a secret-looking name (`DB_PASSWORD=…`, `"password": "…"`, `Authorization: Basic …`, `X-Api-Key: …`). The message says how many were redacted. Only those known shapes are caught, and file paths, file contents and command output are kept as they are, so read the page before you send it.

`--json` writes the same content as JSON: no timestamps, a fixed key order and sorted tool-argument keys, so sharing the same session twice gives the same bytes and two shares diff cleanly. File paths follow the same rules as `/export`: relative to the current directory, inside the project, a generated name never overwrites an earlier file, and a name you type does.

## Special Input Syntax
These shortcuts work directly in the chat input — no `/` prefix needed.

| Syntax | Description |
|--------|-------------|
| `!command` | Execute bash commands directly without leaving Nanocoder (output becomes context for the LLM) |
| `@file` / `@dir/` | Include file contents or directory structure in messages via fuzzy search — press Tab or Enter to select from suggestions |
| `@file:10-20` | Include specific line range from a file (line 10 to 20) |
| `@file:10` | Include a single line from a file |

### File and Directory Mentions

The `@` syntax triggers real-time fuzzy matching as you type. Nanocoder searches your project files and directories (respecting `.gitignore` and `.nanocoderignore`) and shows autocomplete suggestions, marking directory entries with a trailing `/`. Press **Tab** to accept a suggestion.

Mentioning a directory attaches a compact tree listing of its contents up to 4 levels deep, bounded by a 200-entry limit. If a directory listing hits the cap, Nanocoder suggests using the `list_directory` tool for the full listing.

You can narrow the context for files by specifying line ranges:

```
What does this function do? @src/utils.ts:45-80
Explain the error on @src/app.tsx:23
What does the layout of @src/ look like?
```

### Shell Commands

The `!` prefix runs a command in your shell and includes the output as context for the AI:

```
!git log --oneline -10
!npm test -- --filter auth
```

### Inline Overrides

`/compact` and `/usage` accept `?key=value` tokens that change a setting for that one command only. The previous value is restored as soon as the command finishes, so nothing carries over to the rest of the session.

```
/usage ?context-max=200k       # Show usage as if the context limit were 200k
/compact ?threshold=80         # Compact only if usage is at or above 80%
/compact ?preview              # Same as /compact --preview
```

Supported keys:

- `?context-max=<n>` - context limit for this command (accepts positive integer or decimal values, k/K and m/M suffixes, e.g. `128k` or `1m`)
- `?threshold=<50-95>` - on `/compact`, skip compaction when usage is below this percentage
- `?auto-compact=<on|off>` - auto-compact enabled state for this command
- `?preview`, `?llm`, `?mechanical`, `?aggressive`, `?conservative` - shorthand for the matching `/compact` flag

Unknown keys are passed to the command unchanged and trigger a warning. Other commands do not parse `?` tokens, so text like `/memory add ?important use tabs` is kept exactly as typed. To change a setting for the whole session, use the regular flags instead (for example `/compact --auto-on` or `/context-max 128k`).

## Non-Interactive Mode

Run Nanocoder without an interactive session for scripting and automation:

```bash
nanocoder run "Add error handling to src/api.ts"
```

This submits the prompt and exits when complete. Useful for CI pipelines, git hooks, or chaining with other tools.

Run mode renders through a dedicated minimal shell: no welcome banner, no boxed "You:" echo, no trailing token counts, no `ctrl+n to expand` hints. Assistant text streams as plain markdown, tools render chronologically as one-liners (e.g. `⚒ Read 1 file`), and a single status line below the transcript shows progress.

By default, `run` uses auto-accept. Override with `--mode` to boot into a different [development mode](development-modes.md):

```bash
# Plan only — no changes executed
nanocoder --mode plan run "analyze the auth module"

# No safety rails — auto-accepts every tool including bash
nanocoder --mode yolo run "update README and push"
```

For long prompts, use `--prompt-file <path>` to read the prompt from a file instead of the command line. It takes precedence over a positional prompt, and avoids the Linux limit of 128 KiB per command-line argument, which makes large prompts (for example ones that embed file contents) fail to launch with `E2BIG`:

```bash
nanocoder run --prompt-file prompt.md
```

### Piping Input

`run` reads piped stdin, so command output can go straight into the prompt:

```bash
git diff | nanocoder run "write a commit message for this change"
npm test 2>&1 | nanocoder run "why did this fail"
```

- The piped text is appended to the prompt inside a `<stdin>` block.
- With no prompt argument, the piped text is the prompt.
- `--prompt-file -` names stdin as the prompt explicitly. Like any `--prompt-file`, it replaces a positional prompt. It also works on Windows, where `/dev/stdin` does not exist, and exits with an error if stdin is a terminal.
- Whitespace-only input is ignored, so `run` with no prompt and an empty pipe still exits with the usage error.
- At most **100,000 characters** are read. This is a character count, not a byte count, so text that is not ASCII can be larger than 100 KB. Longer input is cut at the limit and the prompt ends with `[stdin truncated - kept the first N characters]`, so the model knows it did not see everything.
- Only `run` reads stdin. `nanocoder review` and the interactive session are unaffected.

> **Note - scripts that launch `run`:** whenever stdin is not a terminal, `run` waits for it to close before starting. A parent process that leaves the pipe open without writing to it makes `run` wait indefinitely. Close it or point it at nothing: `nanocoder run "..." < /dev/null` in a shell, `stdio: ['ignore', 'pipe', 'pipe']` with `spawn`, or `child.stdin.end()` with `execFile`, which always opens a stdin pipe.

If a tool requires approval that the active mode won't grant, nanocoder prints `Tool approval required for: ...` and exits with status code `1` in the Ink runtime, or `2` under the `--plain` runtime (used automatically in CI and non-TTY environments, and always with `--json`).

Because there is nobody to answer a prompt in a `run`, the agent-loop [retry limits](../configuration/index.md#retry-limits) hard-stop instead of pausing: a model that repeats the same tool call, returns empty responses, or keeps emitting malformed tool calls past its configured cap ends the run with an error. The run exits with status code `1` in this case, and also when it fails on a provider or connection error or times out, so CI can tell a failed run from a finished one. Under the `--plain` runtime (used automatically in CI and non-TTY environments) the error also names the limit that fired.

> **Warning - CI polling patterns:** the repeated-call hard stop triggers on *legitimate* repetition too. If your workflow's model is expected to run the identical command repeatedly - polling a deploy, waiting on a slow job by re-running the same check - the run aborts once `maxRepeatedToolCalls` consecutive identical calls are emitted (default 3). Raise `nanocoder.retries.maxRepeatedToolCalls` in that project's `agents.config.json` before relying on such a pattern in CI. The cycle guard (`maxCycleTurns`, default 6) covers the rotating version of the same pattern - three jobs checked in a loop - but only when the same calls come back with the same *results*, so a poll whose output keeps changing is left alone; raise `maxCycleTurns` or set it to `0` if your loop is legitimately that regular.

### JSON Output

For CI pipelines, scripting, and tool chaining, pass `--json` (alias `--output-format json`) alongside `run` to get a single structured JSON object on `stdout` instead of streamed markdown:

```bash
nanocoder --plain --json run "Add error handling to src/api.ts"
```

With `--json` set, all human-readable output — boot banners, streamed tokens, tool one-liners, status lines — is suppressed from `stdout`. Anything nanocoder would otherwise print is instead routed to `stderr`, so `stdout` stays clean for piping:

```bash
nanocoder --plain --json run "refactor the auth module" | jq .finalText
```

`--json` requires `run` and is incompatible with `--acp` and `--vscode` — combining them exits with an error before the session starts.

#### Validated Structured Output

Use `--json-schema <file|inline JSON>` with `run` to require that the final answer is a single JSON document matching a schema. The flag accepts a schema file path or inline JSON (quote inline schemas so the shell passes them as one argument). It always uses the plain runtime, and cannot be combined with `--no-plain`, `--acp`, `--vscode`, or `review`.

```bash
nanocoder run --json-schema ./review.schema.json "Review the working tree changes"
nanocoder run --json-schema '{"type":"object","required":["verdict"],"properties":{"verdict":{"type":"string","enum":["pass","fail"]}}}' "Classify this change"
```

The schema is included in the model instructions. The final answer is parsed and validated locally; if it is invalid, the validator's errors are sent back to the model for another attempt, using the configured `nanocoder.retries.maxMalformedRetries` limit. If the answer still fails validation, the run exits non-zero and reports the validation errors to `stderr` (or in the JSON report's `message`). A single surrounding JSON markdown fence is tolerated, but prose around the document is not.

Without `--output-format json`, the validated JSON value alone is written to `stdout`, so it can be piped directly to `jq`. With JSON report mode, the validated value is available at `.structured`:

```bash
nanocoder run --json-schema ./review.schema.json "Review the working tree changes" | jq .verdict
nanocoder run --output-format json --json-schema ./review.schema.json "Review the working tree changes" | jq .structured.verdict
```

Schemas are compiled and documents are validated with Ajv. Invalid schemas fail before the run session starts. Ajv's supported JSON Schema keywords, including conditional schemas such as `if`/`then`, `propertyNames`, and `contains`, are enforced. Schemas may declare draft-07, 2019-09 or 2020-12 as their `$schema`. `format` keywords such as `date-time` and `uri` are accepted but not enforced. The schema validation uses prompt-and-validate retries; native provider structured-output modes are not currently wired and may be considered as a follow-up.

#### Output Shape

The emitted object looks like:

```json
{
  "kind": "success",
  "exitCode": 0,
  "finalText": "...",
  "reasoning": "...",
  "toolCalls": [
    {
      "name": "string_replace",
      "arguments": { "path": "src/api.ts" },
      "result": "...",
      "error": null
    }
  ],
  "steps": 2,
  "filesChanged": ["src/api.ts"],
  "usage": {
    "inputTokens": 4520,
    "outputTokens": 850,
    "totalTokens": 5370
  },
  "warnings": []
}
```

- `kind` — `"success"`, `"tool-approval-required"`, or `"error"`, matching the underlying conversation result
- `exitCode` — `0` for success, `1` for error, `2` for tool-approval-required; mirrors the process exit code
- `finalText` — the model's final response text
- `reasoning` — accumulated reasoning/thinking content, or `null` if the model didn't emit any
- `toolCalls` — every tool call made during the run, each with its arguments and either a `result` or an `error` (never both)
- `steps` — how many times the model was called during the run, including retried turns. One step can make zero or several tool calls, so this is not the same as the length of `toolCalls`. `0` when the run stopped before calling the model
- `filesChanged` - deduplicated list of file paths touched by file-mutating tools (`write_file`, `string_replace`, `diff_edit`, `edit_notebook`, `lsp_format_document`, `file_op`)
- `usage` — provider-reported token counts summed across every turn of the run. Omitted entirely when the provider reports no token telemetry (common with local models), so an absent block means "unknown", never "zero". When a provider reports input and output counts but no total, `totalTokens` is derived as their sum.
- `warnings` — array containing configuration, hook, formatter, plugin, and runtime error/warning messages (the same diagnostic messages streamed to stderr)
- `toolAccess` — present when `--allowed-tools` or `--disallowed-tools` narrowed the run, with the `allowed` and `disallowed` patterns as given

A few more fields appear conditionally: `message` (the error text, when `kind` is `"error"`), and, when `kind` is `"tool-approval-required"`, `toolNames` (the tools awaiting approval) and `autoAcceptWouldRun` (whether `--mode auto-accept` would have run every blocked call; when false, only `--mode yolo` or `alwaysAllow` unblocks it).

On error (e.g. an untrusted workspace directory, a provider request that fails with an HTTP error or a dropped connection, the turn limit being hit without a final answer, or an agent-loop [retry limit](../configuration/index.md#retry-limits) being hit), `kind` is `"error"` and the object still includes whatever `toolCalls` were captured before the failure, so partial progress isn't silently dropped.

### `/add-dir [--read-only] <path>`

Add another working directory for this session, after its directory trust check. Use `--read-only` for reference material and quote paths containing spaces. `/status` lists active roots and their access modes. See [Additional working directories](additional-directories.md).
