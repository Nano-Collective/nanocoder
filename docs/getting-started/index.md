---
title: "Getting Started"
description: "Get up and running with Nanocoder quickly"
sidebar_order: 3
---

# Getting Started

Welcome to Nanocoder! This section covers everything you need to install, configure, and start using Nanocoder.

## Quick Start

1. **Install** Nanocoder via npm:

   ```bash
   npm install -g @nanocollective/nanocoder
   ```

2. **Run** in any project directory:

   ```bash
   nanocoder
   ```

3. **Configure** a provider when prompted, or run `/settings providers` for the interactive wizard.

### First-run provider detection

On the first interactive setup, Nanocoder checks for local model servers on loopback ports 11434, 1234, and 8080. It also checks whether `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, or `GROQ_API_KEY` is set in the launch environment.

Apply the detected providers to your user config or the current project, or choose **Configure manually**. First-run setup filters out known embedding and reranking models and Ollama `:cloud` models, which run on ollama.com, and skips local servers with no models left. Hosted providers use the template's default models. Setup detects API keys by their environment variables and saves references to those variables. The keys are unverified, so keep valid values in the environment when you launch Nanocoder.

## CLI Options

Nanocoder supports standard CLI arguments for quick information and help:

```bash
# Show version information
nanocoder --version
nanocoder -v

# Show help and available options
nanocoder --help
nanocoder -h
```

**CLI Options Reference:**

| Option | Short | Description |
|--------|-------|-------------|
| `--version` | `-v` | Display the installed version number |
| `--help` | `-h` | Show usage information and available options |
| `--profile <name>` | | Use a named configuration profile from agents.config.json (e.g. `--profile fast`) |
| `--vscode` | | **Deprecated.** Start the legacy VS Code companion (WebSocket). It will be removed in a future release; the [VS Code extension](../features/vscode-extension.md) now runs the agent itself over ACP |
| `--vscode-port` | | Ask for a specific VS Code server port. By default it binds an ephemeral port and publishes it to a discovery file the extension reads, so this is only needed when you want a known port (e.g. for port forwarding). If the requested port is busy, the next 10 ports are tried in turn and the one actually bound is written to the discovery file and the log |
| `--acp` | | Run as an [ACP server](../features/acp.md) for editor integration (Zed, etc.) |
| `--wait-for-trust` | | With `--acp`, keep running in an untrusted folder instead of exiting with code 3, and load nothing from it until it is trusted. See [Waiting for trust](../features/acp.md#waiting-for-trust) |
| `--provider` | | Specify AI provider by its configured name (must be configured in agents.config.json). Quote names with spaces, e.g. `--provider "GitHub Copilot"` |
| `--model` | | Specify AI model (must be available for the provider) |
| `--plain` | | Use the lightweight, Ink-free runtime for non-interactive runs. Requires `run`; auto-enables in CI (a `CI` variable set to anything but `false` or `0`) and non-TTY environments |
| `--no-plain` | | Force the Ink runtime even in CI and non-TTY environments |
| `--json` | | Emit a single structured JSON object to `stdout` on completion instead of streamed text. Supported by `run` and `review`, even in a terminal: `run` uses the plain runtime and `review` runs headless. Incompatible with `--acp` and `--vscode`; `run --json` is also incompatible with `--no-plain` |
| `--output-format` | | Set the `stdout` format, `text` or `json`. Synonym for `--json` |
| `--json-schema <file\|JSON>` | | Validate the final answer from `run` against a JSON Schema file or inline JSON. Invalid answers are retried; always uses the plain runtime |
| `--context-max` | | Set maximum context length in tokens (supports positive integer or decimal values, k/K, and m/M suffixes) |
| `--mode` | | Start in a specific [development mode](../features/development-modes.md) - `normal`, `auto-accept`, `yolo`, `plan`, or `architect`. Defaults to `auto-accept` for `run` mode; interactive sessions use `defaultMode` from `agents.config.json` if set, otherwise `normal`. |
| `--trust-directory` | | Skip the first-run directory trust prompt for this run only. Valid with `run`, `review`, `nanocoder daemon start`, `nanocoder verify` and `--acp`; ignored (with a warning) in interactive mode. The trust is ephemeral - `trustedDirectories` in your preferences file is not modified. See [Directory trust](#directory-trust) |
| `--alt-screen` | | Start in fullscreen mode: a fixed-height layout on the alternate screen buffer with in-app scrolling (enabled by default). |
| `--no-alt-screen` | | Disable fullscreen mode and force inline mode (main screen, chat history in the terminal's native scrollback). |
| `--mouse` | | In fullscreen mode, the mouse wheel scrolls the chat viewport; select text with Shift+drag (Option+drag in iTerm2). Enabled by default. |
| `--no-mouse` | | Disable mouse reporting in fullscreen mode: native text selection works directly, but the wheel no longer scrolls chat history. |
| `--no-title` | | Leave the terminal window/tab title untouched. By default the interactive TUI shows `nanocoder: <project> (<state>)` and restores the previous title on exit. See [Terminal Title](../configuration/index.md#terminal-title). |
| `--prompt-file <path>` | | Read the `run` prompt from a file instead of the command line. Takes precedence over a positional prompt. Pass `-` to read it from stdin (`git diff \| nanocoder run --prompt-file -`). Use it for large prompts: Linux caps a single argument at 128 KiB, and anything bigger fails to launch with `E2BIG`. Only valid with `run`. |
| `--allowed-tools <names>` | | Offer only these tools for this run, comma-separated. Accepts built-in, custom and MCP tool names, plus `*` globs (`read_file,search_*`). Unknown names are an error listing the valid tools. See Tool Access Flags below. |
| `--disallowed-tools <names>` | | Remove these tools for this run, comma-separated. Deny wins over `--allowed-tools`. Unknown names are an error. See Tool Access Flags below. |
| `--continue` | `-c` | Resume the most recent [saved session](../features/session-management.md) for the current directory; starts a fresh session if none exists. Works with `run`. Mutually exclusive with `--resume`. |
| `--resume [id]` | `-r` | Resume a [saved session](../features/session-management.md) by session ID, 1-based list index, or `last`. With no ID, opens the picker in interactive mode; `run` requires an ID. Errors if the session is not found. |
| `--save-session` | | Save a new `run` session so a later run can resume it. Plain runs are ephemeral without this or a resume flag. |
| `init [--preset <type>] [-f\|--force] [--lean]` | | Initialize the current project. Bundled presets: `react`, `nextjs`, and `rust`. `--force` regenerates an existing `AGENTS.md`; `--lean` skips `CLAUDE.md` when merging existing project guidance |
| `run` | | Run in non-interactive mode |
| `review` | | Grounded review of a branch or PR: findings must cite lines on or near the change (within three lines, or at a deletion boundary) and pass an independent verifier. See [code review](../features/review.md) |
| `worktree <PR-number>` | | Start an interactive session in a new Git worktree at a PR's head |
| `daemon <start\|stop\|status\|logs\|install\|uninstall>` | | Manage the per-project [skill daemon](../features/skills.md#the-daemon). `start` refuses an untrusted directory unless `--trust-directory` is passed |
| `skills add <target>` | | Install a skill bundle from an index name, `owner/repo`, a git URL or a local path. Flags: `--ref`, `--subdir`, `--global`, `--force`, `--yes`, `--index` |
| `trust --status [--json]` | | Show whether this folder is trusted (`trusted`, `not-trusted`, `changed` or `needs-re-approval`), what it will run, and its fingerprint. Runs nothing from the folder |
| `trust --grant <fingerprint>` | | Trust this folder only if its fingerprint still matches `<fingerprint>` |
| `trust --revoke [<path>]` | | Remove the saved trust for this folder, or for `<path>` (which can be a folder that no longer exists), so it is asked about again |
| `trust --list [--json]` | | List the folders that have saved trust |
| `verify --pr <n> [--post-review]` | | Headless, read-only review of a GitHub PR: runs the `verify-pr-review` subagent plus a semgrep pass and prints the review, or posts it as a PR comment with `--post-review`. Also accepts `--provider`, `--model` and `--trust-directory`. Refuses an untrusted directory. See [Verify](../features/verify.md) |
| `storage [--format json]` | | Read-only inspector for saved sessions, artifacts and checkpoint data. Interactive by default; `--format json` prints a report without a TTY. See [Storage Diagnostics](../features/storage-diagnostics.md) |
| `config <list\|show [key]\|diff>` | | Inspect the resolved configuration and where each value came from. Add `--json` for machine output |
| `completion <bash\|zsh\|fish>` | | Print a [shell completion](../features/shell-completions.md) script |
| `copilot login [provider-name]` | | Log in to GitHub Copilot with the device-code flow. Credentials are saved for the named provider (default `GitHub Copilot`) and must match the provider's `name` in your config |
| `codex login [provider-name]` | | Log in to ChatGPT/Codex with the device-code flow. Credentials are saved for the named provider and must match the provider's `name` in your config |

**Provider/Model Flags:**

The `--provider` and `--model` flags allow you to specify the AI provider and model directly from the CLI, bypassing the need to use slash commands or edit configuration files. Providers must be pre-configured in your `agents.config.json` file.

If an invalid provider or model is specified, nanocoder will show an error message indicating the issue. Provider names are matched case-insensitively against the `name` field in your config.

**Mode Flag:**

`--mode` sets the starting [development mode](../features/development-modes.md) for both interactive and non-interactive sessions. Accepts `normal`, `auto-accept`, `yolo`, `plan`, or `architect` (and the fused `--mode=<value>` form). Invalid or missing values exit with an error.

```bash
# Interactive, yolo from the start
nanocoder --mode yolo

# Non-interactive, plan only — produce a plan without executing changes
nanocoder --mode plan run "analyze the auth module"

# Non-interactive, normal — will exit on the first tool that requires approval
nanocoder --mode normal run "refactor db module"
```

If `--mode` is omitted, `run` mode starts in `auto-accept`. Interactive mode starts in the `defaultMode` set in `agents.config.json` (see [Default Development Mode](../configuration/index.md#default-development-mode)), or `normal` if none is set.

**Tool Access Flags:**

`--allowed-tools` and `--disallowed-tools` narrow what the model can use for one run, in every mode (including `plan`, `auto-accept` and headless `run`):

```bash
# Read-only analysis: only read and search tools are offered
nanocoder --allowed-tools read_file,search_file_contents,list_directory run "summarize the auth module"

# Everything except shell access, including delegated subagents
nanocoder --disallowed-tools execute_bash run "fix the failing test"

# Globs match a family of tools; deny wins over allow. MCP tools use their bare names.
nanocoder --allowed-tools "read_file,github_*" --disallowed-tools "github_delete_repo" run "inspect the issues"
```

- Filtered tools are removed from the tool list the model sees, not merely blocked when called.
- Names are built-in tools, custom tools, skill tools and MCP tool names. MCP tools are matched by the bare name their server registers (for example `github_list_issues`), not by a server prefix; `*` is a simple glob (`search_*`, `github_*`).
- These flags only narrow which tools are offered; they never auto-approve a call. A named tool can still need approval under the active mode and permission rules.
- An unknown name fails the run with an error listing the valid tools, so a typo cannot silently widen access.
- The filter also applies to subagents, and to `tools` / `disallowedTools` in a subagent's frontmatter.
- `/status`, the boot summary and the `--json` report show the active filter.
- Not supported with `--acp`; an ACP client restricts tools per session instead.

## Project Initialization Presets

Initialize a project from the terminal with automatic project analysis:

```bash
nanocoder init
```

Add `--preset` to seed stack-specific guidance, context ignore patterns, and a
`/check` command skill:

```bash
nanocoder init --preset react
nanocoder init --preset nextjs
nanocoder init --preset rust
```

Every preset creates an analyzed `AGENTS.md`, a `.nanocoderignore`, and
`.nanocoder/commands/check.md`. The selected preset supplies the project type
and fills in stack defaults while detected languages, package scripts, and
commands remain authoritative where applicable. Existing files are never
silently replaced: an already initialized project is refused unless `--force`
is passed, `--force` only regenerates `AGENTS.md`, and existing preset files are
preserved.

The interactive `/init` command accepts the same options, including
`/init --preset nextjs`, `/init --force`, and `/init --lean`.

## Interactive Mode

To start Nanocoder in interactive mode (the default), simply run:

```bash
nanocoder
```

This will open an interactive chat session where you can:

- Chat with the AI about your code
- Use slash commands (e.g., `/help`, `/model`, `/status`)
- Execute bash commands with `!`
- Tag files with `@`
- Review and approve tool executions
- Switch between different models and providers

**Starting with Specific Provider/Model:**

You can launch interactive mode with a specific provider and model using CLI flags:

```bash
# Start with specific provider
nanocoder --provider ollama

# Start with specific provider and model
nanocoder --provider openrouter --model google/gemini-3.1-flash
```

This bypasses the need to use the `/model` slash command on startup.

## Non-Interactive Mode

For automated tasks, scripting, or CI/CD pipelines, use the `run` command:

```bash
nanocoder run "your prompt here"
```

**Examples:**

```bash
# Simple task
nanocoder run "analyze the code in src/app.ts"

# Code generation
nanocoder run "create a new React component for user login"

# Testing
nanocoder run "write unit tests for all functions in utils.js"

# Refactoring
nanocoder run "refactor the database connection to use a connection pool"

# With specific provider and model
nanocoder --provider openrouter --model google/gemini-3.1-flash run "analyze src/app.ts"

# With context limit override (useful when model context isn't auto-detected)
nanocoder --provider ollama --model llama3.1 --context-max 128k run "analyze src/app.ts"
nanocoder --provider ollama --model llama3.1 --context-max 1m run "analyze src/app.ts"

# Flags after 'run' command
nanocoder run --provider openrouter --model anthropic/claude-sonnet-4-20250514 "refactor database module"
```

## Code Review

Nanocoder provides AI-powered code review for branches and pull requests:

```bash
# Review a branch
nanocoder review main
nanocoder review feature/auth

# Review a PR (requires gh CLI)
nanocoder review 42
```

This runs a grounded review of the target against the default branch: an agent inspects the pinned revision with read-only tools, and only issues that cite lines on or near the change (within three lines, or at a deletion boundary) and pass an independent verifier are reported. You can also use `/review <target>` inside the interactive TUI, or `/review quick <target>` for the one-shot diff review. See [code review](../features/review.md).

**Note:** On a terminal, `nanocoder review` opens the interactive session. Piped, redirected, or CI runs print the report on stdout and progress on stderr (`nanocoder review main > review.md`). Add `--output-format json` for the structured result. The exit code is `0` for a completed review, `2` for an incomplete one, and `1` when no review was produced. Headless review uses the same directory trust check as `nanocoder run`: pass `--trust-directory` or set `NANOCODER_TRUST_DIRECTORY=1` in a directory you have not trusted yet. See [code review](../features/review.md).

### Work on a pull request

```bash
nanocoder worktree 42
```

This starts an interactive Nanocoder session at PR #42's head in a new Git worktree. Git and an authenticated GitHub CLI (`gh auth login`) are required. When `origin` is your fork and `upstream` is the project repository, Nanocoder looks up and fetches the PR from `upstream`; this also works for PRs submitted from contributor forks. The worktree is a sibling of the repository, named `<repository>-pr-42`, with local branch `nanocoder/pr-42`. The launching repository's branch, index, and files are left alone.

Global options such as `--provider`, `--model`, `--context-max` and `--mode` can follow the PR number and apply to the new session, for example `nanocoder worktree 42 --provider openrouter --mode plan`.

An existing directory or local branch causes an error; Nanocoder never overwrites or reuses it. The worktree and branch remain after the session ends, so you can return to your changes. When finished, remove them from the original repository with `git worktree remove <path>` and `git branch -d nanocoder/pr-42`. If setup fails, Nanocoder removes only the directory and branch it created for that attempt.

**Non-interactive mode behavior:**

- Automatically executes the given prompt
- Defaults to auto-accept (tools execute without confirmation); override with `--mode` (e.g. `--mode yolo` or `--mode plan`)
- In CI, non-TTY environments, or with `--plain` / `--json`, renders through the lightweight plain shell - no welcome banner, no boxed user echo, no "ctrl+n to expand" hints. A single boot line shows the provider, model and mode, assistant text prints as plain markdown, and a single spinner status line shows progress below the transcript. In an interactive terminal without `--plain`, `run` uses the regular Ink UI with the welcome banner hidden.
- Tools render chronologically as they run (e.g. `⚒ Read 1 file`) and appear in stdout before the assistant's next response
- If a tool requires approval that auto-accept won't grant (e.g. bash or a `file_op` delete in `--mode auto-accept`, or any approval-gated tool in `--mode normal`), nanocoder prints `Tool approval required for: ...` and exits with status code `1` (`2` under `--plain`, including JSON output). This means a `run` will not execute shell commands by default: pass `--mode yolo`, or pre-approve the tool in `agents.config.json` with `{"nanocoder": {"alwaysAllow": ["execute_bash"]}}`. The `alwaysAllow` key must be inside the `nanocoder` object; a top-level `alwaysAllow` is ignored
- Exits with status code `1` when the run fails: a provider or connection error, a retry limit being hit (e.g. malformed tool calls the model cannot self-correct), or the run timing out
- Reads piped stdin (up to 100,000 characters) into the prompt: appended to a positional prompt, or used as the prompt when there is none. See [Piping Input](../features/commands.md#piping-input)
- Exits with status code `1` with a usage message if `run` is given no prompt and nothing is piped (or an empty `--prompt-file`)
- Exits automatically when the task is complete
- Uses specified provider/model if `--provider` and `--model` flags are provided
- Respects `--context-max` flag or `NANOCODER_CONTEXT_LIMIT` env var for context limit override

**Error Handling:**

If you specify an invalid provider or model, nanocoder will show an error:
- Provider not found in `agents.config.json`: Shows available providers
- Model not available for provider: Shows available models for that provider

**Note:** When using non-interactive mode with VS Code integration, place any flags (like `--vscode` or `--vscode-port`) before the `run` command:

```bash
nanocoder --vscode run "your prompt"
```

## Directory Trust

The first time Nanocoder runs in a new directory, it shows a security disclaimer listing what the folder will run (MCP servers, hooks, formatters, plugins, LSP servers, custom tools and triggered skills) and asks you to confirm you trust it. Your answer is saved to `trustedDirectories` in your global [preferences file](../configuration/preferences.md) together with a fingerprint of those files, and you are asked again if they change.

In CI/CD or scripted contexts there's no one to confirm, so non-interactive runs would hang on the prompt. There are three ways around it:

- **`--trust-directory`** trusts the folder for one run only and saves nothing. It applies to `run`, `nanocoder review`, `nanocoder daemon start`, `nanocoder verify` and `--acp`; in interactive mode it prints a warning and is ignored.

  ```bash
  nanocoder --trust-directory run "your prompt here"
  ```

- **`NANOCODER_TRUST_DIRECTORY=1`** trusts the folder and saves it to `trustedDirectories`, so later runs no longer need it. It is honoured by the interactive TUI, `run` (including `--plain`), headless `nanocoder review`, `nanocoder daemon start`, `nanocoder verify` and `--acp`. Set it in your shell: a project `.env` cannot set it.
- **`nanocoder trust`** checks, grants or removes trust without starting anything from the folder. `nanocoder trust --status` (add `--json` for machine output) prints the status (`trusted`, `not-trusted`, `changed` or `needs-re-approval`), what the folder will run, and its fingerprint. After reviewing that, `nanocoder trust --grant <fingerprint>` saves trust, and fails if the folder changed since the fingerprint was taken. `nanocoder trust --list` (add `--json` for machine output) shows the folders with saved trust, and `nanocoder trust --revoke` removes this folder's entry so it is asked about again. Give `--revoke` a path to remove the entry for another folder, including one that no longer exists.

## Next Steps

- [Installation](installation.md) - Full installation options (npm, Homebrew, Nix, development setup)
- [Uninstalling](uninstalling.md) - How to remove Nanocoder and clean up
- [Configuration](../configuration/index.md) - Set up AI providers, MCP servers, and preferences
- [Features](../features/index.md) - Custom commands, checkpointing, development modes, and more
