---
title: "Configuration"
description: "Configure Nanocoder providers, preferences, and settings"
sidebar_order: 5
---

# Configuration

Nanocoder is configured through JSON files that control AI providers, MCP servers, user preferences, and more.

## JSON Schema (editors)

A JSON Schema for `agents.config.json` is published as `schemas/agents.config.schema.json`. It is generated deterministically from the on-disk config shape (see `scripts/generate-config-schema.ts`) and validated in CI to prevent drift.

To enable autocompletion and inline validation, add the `$schema` key at the top of your config:

```json
{
  "$schema": "https://raw.githubusercontent.com/Nano-Collective/nanocoder/main/schemas/agents.config.schema.json"
}
```

The schema only describes keys the loader actually reads from `agents.config.json`. Settings read from `nanocoder-preferences.json` (`notifications`, `sessions`, `paste`, `ui` such as `maxFps`, `ciWatch` and `voice`) are deliberately not advertised on this schema. MCP servers are described by this schema only inside named profiles; standalone MCP servers live in `.mcp.json` (see [MCP Configuration](mcp-configuration.md)).

You can also wire it up without the `$schema` key:

- **VS Code**: add a `jsonValidation` rule for `**/agents.config.json` pointing at the schema file.
- **JetBrains IDEs**: under *Settings → Languages & Frameworks → Schemas and DTDs → JSON Schema Mappings*, add a mapping for `agents.config.json` to the schema file.
- **CLI validation** (any editor): `ajv validate -s schemas/agents.config.schema.json -d <your config>`.

## Configuration File Locations

Nanocoder reads `agents.config.json` from two layers:

1. **Project-level** (highest priority): `agents.config.json` in your current working directory
   - Use this for project-specific providers, models, or API keys
   - Perfect for team sharing or repository-specific configurations

2. **User-level**: Platform-specific configuration directory
   - **macOS**: `~/Library/Preferences/nanocoder/agents.config.json`
   - **Linux/Unix**: `~/.config/nanocoder/agents.config.json` (respects `XDG_CONFIG_HOME`)
   - **Windows**: `%APPDATA%\nanocoder\agents.config.json`
   - Your global default configuration

How the layers combine depends on the setting:

- **Providers** are merged by name. Providers from the global file, the project file and the `NANOCODER_PROVIDERS` environment variable are all loaded; when two layers define a provider with the same name (case-insensitive), the higher-priority layer's entry replaces it (environment variable, then project, then global).
- **Every `nanocoder.*` block** (`autoCompact`, `hooks`, `retries`, `modeProviders` and so on) is resolved block by block: the project file's block wins as a whole if it exists, otherwise the global file's block is used. See the note under [Inspecting the Effective Configuration](#inspecting-the-effective-configuration).
  A top-level `providers` array outside the `nanocoder` key is still accepted as a legacy form. It is used only when the file has no `nanocoder.providers` array.
- **MCP servers** are merged by name from `.mcp.json` files, the active named profile, and environment overrides. Within `agents.config.json`, declare them only under `nanocoder.profiles.<name>.mcpServers`; see [MCP Configuration](mcp-configuration.md).

> **Note:** `NANOCODER_CONFIG_DIR` replaces the platform-specific user-level directory above. It does not turn off the project layer for `agents.config.json` or `.mcp.json`: a project file in the working directory still applies. It does skip the project-level `nanocoder-preferences.json` for top-level preferences (see [Preferences](preferences.md) for the exceptions).

`AGENTS.md` uses the same user-level directory: an `AGENTS.md` there applies to every project, the project-root file applies to that repository, and nested `AGENTS.md` files are picked up from subdirectories the AI works in. See [Include AGENTS.md](../features/tune.md#include-agentsmd) for ordering and size limits.

If no user-level `agents.config.json` or `nanocoder-preferences.json` exists yet, Nanocoder creates an empty (`{}`) one in the user-level directory the first time it resolves that file.

> **Tip:** Use `/setup-config` to list all available configuration files and open any of them in your `$EDITOR`.

## Inspecting the Effective Configuration

When a setting is not behaving the way you expect, the hard question is not
what the value is but which file set it. `nanocoder config` answers both
without booting the interactive app.

```bash
nanocoder config list                                   # every resolved key and its layer
nanocoder config show nanocoder.autoCompact.threshold   # one key, in detail
nanocoder config show autoCompact                       # a whole block
nanocoder config diff                                   # only what your files change
nanocoder config diff --json                            # machine-readable output
```

`config list` prints the layers in play — built-in defaults, the global config
directory, the project directory, and `NANOCODER_*` environment variables —
along with whether each file is present, missing, or unreadable. A `*` beside a
key means a lower-precedence layer also sets it.

`config show <key>` adds the built-in default, the values that lost, and a line
explaining the rule that decided the winner. The key can be given in full
(`nanocoder.autoCompact.threshold`), without the `nanocoder.` prefix
(`autoCompact.threshold`), or as a block name to print every field under it.

`config diff` is the debugging view: everything your config files change
relative to the defaults, followed by every value that is set somewhere but is
not in effect, with the reason it lost.

> **Note:** Most settings are resolved **block by block**, not key by key. The
> highest-precedence file that defines a block — say `nanocoder.autoCompact` —
> supplies the whole block, and the fields it omits fall back to built-in
> defaults rather than to a lower-precedence file. A project file setting one
> field therefore discards the global file's other fields for that block.
> `config diff` lists exactly those discarded values.

API keys and other credentials are replaced with `<redacted>` in every output
format. An unsubstituted `${VAR}` reference is shown verbatim, since naming the
variable is the point of the output and the reference is not itself a secret.

## Environment Variables

Keep API keys out of version control using environment variables. Variables are loaded from shell environment (`.bashrc`, `.zshrc`) or `.env` file in your working directory. Shell variables win over `.env` values. A project `.env` is loaded before the directory trust check, so it cannot set variables that would act before you trust the folder; set those in your shell instead. It cannot set:

- any `NANOCODER_*` variable except `NANOCODER_LOG_LEVEL`, `NANOCODER_CONTEXT_LIMIT`, `NANOCODER_MAX_TURNS` and `NANOCODER_NO_UPDATE_CHECK`
- variables that make child processes run code at start-up (`NODE_OPTIONS`, `NODE_PATH`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `PROMPT_COMMAND`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `IFS`, `PYTHONPATH`, `PYTHONSTARTUP`, `PERL5OPT`, `PERL5LIB`, `RUBYOPT`, `RUBYLIB`, `PYTHONHOME`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `_JAVA_OPTIONS`, `RUSTC_WRAPPER`, `RUSTC_WORKSPACE_WRAPPER`, `SSH_ASKPASS`, `SUDO_ASKPASS`, and anything starting `LD_`, `DYLD_`, `GIT_`, `npm_config_` or `pnpm_config_`)
- `PATH`, `SHELL`, `EDITOR`, `VISUAL`, `PAGER`, `HOME`, `APPDATA`, `LOCALAPPDATA`, `USERPROFILE` and the `XDG_*` directories
- TLS and proxy settings (`NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`)
- where AI SDKs send your API key (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, `GOOGLE_GEMINI_BASE_URL`); an app's own `API_BASE_URL` still loads

Names are matched case-insensitively. A key that is skipped is reported in a warning at startup.

### General

| Variable | Description |
|----------|-------------|
| `NANOCODER_CONFIG_DIR` | Override the user-level configuration directory. Project-level `agents.config.json` and `.mcp.json` still apply; the project-level `nanocoder-preferences.json` is skipped for top-level preferences |
| `NANOCODER_CONTEXT_LIMIT` | Default context limit (tokens) used when no session override or provider `contextWindow`/`contextWindows` applies. Accepts positive integer or decimal strings, plus k/K or m/M suffixes. It is checked before models.dev metadata (see [Context Limit Resolution Order](#context-limit-resolution-order)). Enables auto-compact and `/usage` to work correctly. The `--context-max` CLI flag takes priority |
| `NANOCODER_DATA_DIR` | Override the application data directory for internal data like usage statistics |
| `NANOCODER_INSTALL_METHOD` | Override installation detection (`npm`, `pnpm`, `bun`, `homebrew`, `nix`, `unknown`) |
| `NANOCODER_NO_UPDATE_CHECK` | Set to `1` to disable automatic update checks at startup. Running `/update` still performs an explicit check |
| `NANOCODER_PROFILE` | Default profile name to activate (overridden by `--profile`; overrides `nanocoder.defaultProfile`). See [Named Configuration Profiles](#named-configuration-profiles) |
| `NANOCODER_DEFAULT_SHUTDOWN_TIMEOUT` | Graceful shutdown timeout in milliseconds (default: 5000) |
| `NO_COLOR` | Any non-empty value turns colour off in the TUI (see [no-color.org](https://no-color.org)), unless `FORCE_COLOR` is set. `--no-color` does the same and overrides `FORCE_COLOR` |
| `NANOCODER_MAX_TURNS` | Maximum LLM turns for headless runs (`--plain`, ACP, and subagents unless `subagentMaxTurns` is set). Overrides `nanocoder.headless.maxTurns`; default 200. See [Headless](#headless) |
| `NANOCODER_TERMINAL_TITLE` | Set to `0` to stop the TUI from changing the terminal window/tab title; set to `1` to force it on, including inside tmux or GNU screen, which are skipped by default. `--no-title` wins over both. See [Terminal Title](#terminal-title) |
| `NANOCODER_TRUST_DIRECTORY` | Set to `1` to trust the working directory and save it to `trustedDirectories` for later runs. Honoured by the interactive TUI, `run` (Ink and `--plain`), headless `nanocoder review`, `nanocoder daemon start`, `nanocoder verify` and `--acp`. Must come from your shell: a project `.env` cannot set it. See [Directory trust](../getting-started/index.md#directory-trust) |
| `NANOCODER_SKILLS_INDEX` | URL or local path of the skills index used by `nanocoder skills add` (same as `--index`). See [Skills](../features/skills.md) |
| `NANOCODER_DOCTOR_PROBE` | Set to `0` to stop `/doctor` from probing local provider ports |

### Provider & MCP Overrides

Add or override provider and MCP server configurations via environment variables. Entries are merged by name with the config files: an entry here replaces the file entry with the same name, and every other file entry stays in place.

| Variable | Description |
|----------|-------------|
| `NANOCODER_PROVIDERS` | JSON string of provider configurations (replaces same-named providers from config files) |
| `NANOCODER_PROVIDERS_FILE` | Path to a JSON file containing provider configurations (used if `NANOCODER_PROVIDERS` is not set) |
| `NANOCODER_MCPSERVERS` | JSON string of MCP server configurations (replaces same-named servers from `.mcp.json` files) |
| `NANOCODER_MCPSERVERS_FILE` | Path to a JSON file containing MCP server configurations (used if `NANOCODER_MCPSERVERS` is not set) |

See [Providers](providers/index.md) and [MCP Configuration](mcp-configuration.md) for format details and examples.

### Logging

These are covered in detail on the [Logging](logging.md) page.

| Variable | Description |
|----------|-------------|
| `NANOCODER_LOG_LEVEL` | Log level: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent` |
| `NANOCODER_LOG_DISABLE_FILE` | Disable file logging (`true` to disable; overrides `NANOCODER_LOG_LEVEL`) |
| `NANOCODER_LOG_DIR` | Override log directory |

### Environment Variable Substitution

You can reference environment variables in your configuration files using substitution syntax:

**Syntax:** `$VAR_NAME`, `${VAR_NAME}`, or `${VAR_NAME:-default}` (use `$$` to escape a literal `$`, e.g. `pa$$WORD`)

As in the shell, `${VAR_NAME:-default}` uses the default when the variable is unset or set to an empty value. `$VAR_NAME` and `${VAR_NAME}` substitute an empty value as is.

Substitution is applied recursively to all string fields in provider and MCP server configurations — any string value can reference environment variables, not just specific fields.

Variable names must be uppercase (letters, digits and underscores, not starting with a digit). A lowercase reference such as `$myVar` or `${api_key}` is not substituted and is left in the value as literal text.

See `.env.example` for setup instructions.

## Context Limit Resolution Order

Nanocoder resolves a model's context limit in this order:

1. Session override from `/context-max` or `--context-max`
2. Provider `contextWindows[model]` in `agents.config.json`
3. Provider `contextWindow` in `agents.config.json`
4. `NANOCODER_CONTEXT_LIMIT`
5. models.dev metadata
6. Built-in Ollama fallback map

This lets you persist context limits for unknown or local models without reapplying `/context-max` every session.

String-valued context-limit overrides (`/context-max`, `--context-max`, `?context-max=`, and `NANOCODER_CONTEXT_LIMIT`) accept positive integers or decimal values with a `k`/`K` (1,000) or `m`/`M` (1,000,000) suffix. Bare positive decimal strings remain supported and are rounded to whole tokens for compatibility. Values must remain within JavaScript's safe integer range so token counts are not silently changed. The `contextWindows` and `contextWindow` fields in `agents.config.json` remain numeric JSON values and do not accept suffix strings.

## Application Settings

Beyond providers and MCP servers, `agents.config.json` supports application-level settings under the `nanocoder` key.

### Language servers

Nanocoder discovers installed language servers by scanning `PATH` when the LSP manager starts. Discovery is asynchronous and enabled by default. If you install a server while Nanocoder is running, restart it to discover the new server; each new discovery pass takes a fresh `PATH` snapshot. To turn auto-discovery off while still using explicitly configured servers, set `nanocoder.lsp.autoDiscover` to `false`:

```json
{
  "nanocoder": {
    "lsp": {
      "autoDiscover": false
    },
    "lspServers": [
      {
        "name": "typescript-language-server",
        "command": "typescript-language-server",
        "args": ["--stdio"],
        "languages": ["ts", "tsx", "js", "jsx"]
      }
    ]
  }
}
```

Project-level configuration takes precedence over the user-level setting. With auto-discovery disabled, `/lsp` reports that state; any entries in `lspServers` are still started.

The `NANOCODER_LSP=off` environment variable also disables automatic discovery for that process, overriding the config value.

### Named Configuration Profiles

Named configuration profiles bundle complete setups — including provider, model, mode, tool configuration, hooks, formatters, and security settings — under a name in `agents.config.json`. This allows switching easily between tasks such as fast local edits, heavy refactoring, or read-only code review.

#### Defining Profiles

Profiles are defined in the `nanocoder.profiles` object within `agents.config.json` (at user or project level):

```json
{
  "nanocoder": {
    "defaultProfile": "fast",
    "profiles": {
      "fast": {
        "provider": "ollama",
        "model": "qwen2.5-coder:7b",
        "mode": "auto-accept"
      },
      "deep": {
        "provider": "anthropic",
        "model": "claude-3-7-sonnet-20250219",
        "mode": "normal",
        "retries": {"maxEmptyTurns": 3}
      },
      "review": {
        "provider": "openrouter",
        "model": "deepseek/deepseek-r1",
        "mode": "plan",
        "disabledTools": ["write_file", "string_replace", "diff_edit", "execute_bash"]
      }
    }
  }
}
```

Each profile can specify:
- `provider` (string): AI provider name (from configured providers)
- `model` (string): Model ID for the provider
- `mode` (string): Starting development mode (`normal`, `auto-accept`, `yolo`, `plan`, `architect`)
- Any `nanocoder.*` settings: `autoCompact`, `hooks`, `formatters`, `alwaysAllow`, `disabledTools`, `sandbox`, `firewall`, `retries`, `tune`, `systemPrompt`, etc. (`instructionFiles` is user-level only.)
- Profile-specific `providers` array, merged into the available providers when the profile is active
- Profile-specific `mcpServers` object keyed by server name, with the same server fields as [`.mcp.json`](mcp-configuration.md#named-profiles). Only servers in the active profile are loaded from `agents.config.json`.

To set a context window in a profile, use `contextWindow` or `contextWindows` on an entry in the profile's `providers` array. See [Context Limit Resolution Order](#context-limit-resolution-order).

#### Profile Selection Precedence

Nanocoder resolves the active profile in this order:

1. `--profile <name>` CLI flag (or `--profile=<name>`)
2. `NANOCODER_PROFILE` environment variable
3. `nanocoder.defaultProfile` in `agents.config.json` (project layer wins over global)
4. No profile active (base configuration)

Specifying an unknown profile name at startup fails fast with an error listing available profiles. If the selected profile disappears while a session is running, reloading the configuration falls back to the base settings.

#### Using Profiles

Run with a profile from the command line:

```bash
# Interactive session with the "fast" profile
nanocoder --profile fast

# Non-interactive run with the "review" profile
nanocoder run --profile review "review src/auth.ts for edge cases"

# Using the fused syntax
nanocoder --profile=deep
```

Within the interactive TUI, use the `/profile` slash command:

```bash
/profile           # List configured profiles and see which one is active
/profile fast      # Switch to the "fast" profile (applies mode, model, and reloads config)
/profile --clear   # Clear active profile and revert to base configuration
```

#### Inspecting Effective Configuration

Profile overrides layer on top of project and global configurations. You can inspect how profile settings merge using the `config` CLI command:

```bash
nanocoder config show           # Displays active profile and its origin in header
nanocoder config diff           # Shows profile overrides in effect
nanocoder config list           # Lists all configuration keys across layers
```

### Auto-Compact

Automatically compress context when it reaches a percentage of the model's context limit. See [Context Compression](../features/context-compression.md) for full details on how compression works.

```json
{
  "nanocoder": {
    "autoCompact": {
      "enabled": true,
      "threshold": 60,
      "strategy": "llm",
      "mode": "conservative",
      "notifyUser": true,
      "clearToolResults": true
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `enabled` | boolean | `true` | Enable/disable automatic compression |
| `threshold` | number | `60` | Context usage percentage to trigger compression (50–95) |
| `strategy` | string | `"llm"` | Compaction strategy: `"llm"` (model writes a structured summary) or `"mechanical"` (regex truncation) |
| `mode` | string | `"conservative"` | Mechanical compression mode: `"default"`, `"conservative"`, `"aggressive"` (ignored when strategy is `"llm"`) |
| `notifyUser` | boolean | `true` | Show a notification when auto-compact runs |
| `clearToolResults` | boolean | `true` | Before summarising, replace tool-result bodies older than the last 6 model turns with one-line stubs, and skip the summary when that frees enough context |

You can also override these per-session with `/compact --auto-on`, `/compact --auto-off`, `/compact --threshold <n>`, and `/compact --strategy llm|mechanical`.

### Sessions

Configure automatic session saving and retention. See [Session Management](../features/session-management.md) for usage details.

This setting is stored in `nanocoder-preferences.json` (see [Preferences](preferences.md) for file locations) — not in `agents.config.json`.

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

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `autoSave` | boolean | `true` | Enable/disable automatic session saving |
| `saveInterval` | number | `30000` | Milliseconds between saves (minimum 1000) |
| `maxSessions` | number | `100` | Maximum sessions to keep (minimum 1) |
| `maxMessages` | number | `1000` | Maximum messages sent to the model in interactive/headless chat and by [subagents](../features/subagents.md) (minimum 1). Preserves on-disk history and system messages, capping only the context window. |
| `retentionDays` | number | `30` | Auto-delete sessions older than this (minimum 1) |
| `directory` | string | (platform default) | Custom storage directory for session files |
| `smartTitles` | boolean | `true` | Generate a short title once per session (ACP clients only). See [Session Management](../features/session-management.md) |
| `titleModel` | string | (session model) | Model used for title generation |
| `titleProvider` | string | (session provider) | Provider used for title generation |

### Headless

Limits for non-interactive runs — the `--plain` shell (used in CI and non-TTY environments), the ACP loop, and delegated [subagent](../features/subagents.md) runs. There is no human to stop a wedged model in these runs, so the conversation loop caps the number of LLM turns.

When the cap is reached, the loop does **not** error out and discard work. On the final turn it strips all tools and asks the model to produce its answer using only the information it already has, so the run ends with a usable result.

```json
{
  "nanocoder": {
    "headless": {
      "maxTurns": 200,
      "subagentMaxTurns": 200
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `maxTurns` | number | `200` | Maximum LLM turns before the loop forces a final, tool-free answer (minimum 1). Raise it for long iterative jobs; the `NANOCODER_MAX_TURNS` env var takes precedence over this setting. |
| `subagentMaxTurns` | number | `maxTurns` | The same ceiling for each delegated subagent run (minimum 1). Unset, a subagent uses `maxTurns` (including a `NANOCODER_MAX_TURNS` override); set it to give subagents their own limit. A subagent that still calls tools on its final, tool-free turn stops with an error, and its partial output is handed to the main agent. |

One turn is a single LLM response plus its batch of tool executions. The default of 200 is high enough for long iterative jobs to finish while still bounding cost and wall-clock time for an unattended run that gets stuck.

### OS sandbox

File tools already refuse paths outside the project. `execute_bash` and `!command` did not: they spawn `sh` with your full user privileges. Set `nanocoder.sandbox` to `true` (boolean; a string like `"true"` is ignored and treated as off, with a warning) to wrap those two in an OS jail. Default is off.

```json
{
  "nanocoder": {
    "sandbox": true
  }
}
```

When on:

- **macOS** — `sandbox-exec` (deprecated by Apple, still present): no network; writes allowed in the project root, a per-command temp dir (`TMPDIR`), the Darwin user temp dir (bare `mktemp` ignores `TMPDIR`), and `/tmp` / `/private/tmp`. Apple Events, LaunchServices and launchd jobs are denied, so `open`, `osascript` and `launchctl` cannot start apps outside the jail. Reads are not restricted (`allow default`), so `cat ~/.ssh/id_rsa` still works and stdout still reaches the model. Other system services reachable over Mach IPC are not filtered.
- **Linux** — `bwrap` from `PATH` (bubblewrap): no network; `--ro-bind / /` plus a writable bind of the project and a per-command temp dir, plus `--tmpfs /tmp`. The per-user runtime dir (`/run/user/<uid>`: session D-Bus, systemd user manager, rootless Docker/Podman) is hidden, and the Docker, Podman and system D-Bus sockets under `/run` are masked. Same read caveat as macOS. If `bwrap` is missing, or present but cannot create a user namespace (`--unshare-net`), the tool returns an error and does **not** fall through to unsandboxed bash.
- **Windows** — not supported in this version. The tool returns an error if the flag is on.

Inside the project, `.git`, `.nanocoder/`, `agents.config.json` and `.mcp.json` stay read-only, and can't be created if missing. Git runs hooks and config-named programs (such as `core.fsmonitor`) from `.git`, and nanocoder loads plugins, tools, lifecycle hooks and MCP server commands from the others, all outside the jail. So `git add`, `git commit`, `git checkout` and similar fail inside sandboxed `execute_bash`; use the git tools, which run outside it and ask for approval. On Linux a missing entry is covered by an empty placeholder that bwrap creates in the project and nanocoder removes once the command, and anything it left running in the background, has exited.

This is not a full confinement or a secrets boundary. Network is blocked and writes outside the project and the jail temp dir are blocked, but the command can still read the rest of the filesystem (including files listed in [`denyRead`](#read-deny-rules)) and print it into the conversation, and it can still reach any host service that listens on a socket or IPC endpoint not listed above. A program that detaches into a new session (`setsid`) and outlives its command can create the protected entries on Linux once the placeholders are removed.

Timeouts and cancel are unchanged. This does not sandbox custom tools or MCP.

Commands also get a trimmed environment. With or without the sandbox, `execute_bash` and `!command` never see nanocoder's own credentials: any variable whose value is a configured provider `apiKey` or `nanocoderTools.webSearch.apiKey` (so the variable an `apiKey: "$VAR"` reference reads from), and `NANOCODER_PROVIDERS`. Keys shorter than 16 characters, such as `"ollama"`, are treated as placeholders and left alone. With the sandbox on, the well-known provider variables (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` and similar) are removed as well. Anything else, such as `GH_TOKEN` for `gh`, is passed through. If a project script needs the same key nanocoder uses, export it under another name in the command.

### Auto-commit

Set `nanocoder.autoCommit` to `true` (boolean; any other value is treated as off, with a warning) to commit every successful agent file edit (`write_file`, `string_replace`, `diff_edit`) as it happens. Each edit becomes its own commit, so you can `git revert` a single agent mistake without losing the rest of the session. Default is off.

```json
{
  "nanocoder": {
    "autoCommit": true
  }
}
```

- **Only the edited file is committed.** Changes in other files (staged or unstaged) are left untouched. Note that prior uncommitted changes in the *same edited file* are included in that file's commit. New files created by the agent are also included.
- **Commit messages** are Conventional Commits (`feat: ...`, `fix: ...`) written by the current model from that file's diff, using the same prompt as `/commit`. If the model call fails or returns nothing, the message falls back to `chore: update <path>`.
- **Skipped, not failed:** outside a git repository, in a nested repository when `sandbox` is on, for gitignored files, for edits that leave the file unchanged, on a detached HEAD (check out a branch so agent commits stay reachable; you are warned once per repository), and while a merge, rebase, cherry-pick or revert is in progress. A failing commit (a rejecting pre-commit hook, missing git identity) is logged as a warning, the exact prior staging state of the file is restored (un-staging it if it was not previously staged, or restoring its prior staged version), and the edit stays in the working tree.
- Auto-commit works the same in the TUI, `--plain` runs, ACP sessions, and daemon-triggered runs, using that session's model for the message.
- Your git hooks and commit signing run as normal. The model is told the commit hash in the tool result.

This produces one commit per edit. Squash them before opening a PR if you prefer a tidier history (`git rebase -i`, or `git reset --soft <base>` and commit again).

### Git Snapshot

When the project folder is a git repository, the system prompt includes a short snapshot of it taken when the session starts: the current branch (or detached HEAD) and default branch, the upstream with ahead/behind counts, a `git status` summary with up to 10 changed paths, and the last 5 commit subjects. The model then knows about uncommitted work without spending a turn on `git status` and `git log`. The block is labelled as a session-start snapshot, so the model re-checks before acting on it.

Only local, read-only git commands run (no fetch), each with a short timeout; a slow or failing `git status` on a very large repository is left out of the block rather than delaying the session. Outside a repository, or without git installed, nothing is added. The snapshot is taken once per session, so the prompt stays the same across turns. It is never added under the `nano` tool profile.

Set `nanocoder.gitContext` to `false` to turn it off (default `true`):

```json
{
  "nanocoder": {
    "gitContext": false
  }
}
```

### Terminal Title

While the interactive TUI runs, nanocoder sets the terminal window or tab title to `nanocoder: <project> (<state>)`, where the state is `working`, `approval` or `question` (no marker when idle). The whole title is capped at 30 characters and the state stays at the end, so the project name is shortened (with `…`) rather than the state that a truncated tab bar would otherwise cut off. The previous title is saved on start (`CSI 22;2t`) and restored on exit (`CSI 23;2t`), including Ctrl+C and a fatal error. A process killed with `SIGKILL` cannot run that cleanup, so the title may stick until the terminal or shell resets it.

It is on by default and only writes when stdout is a TTY. It is skipped for `TERM=dumb`, for `--plain` and `--acp`, and inside tmux or GNU screen, which only forward titles when configured to do so (`set-titles`, `allow-rename`, …) and cannot be queried. Set `NANOCODER_TERMINAL_TITLE=1` to force it on inside a multiplexer.

Turn it off per project or globally in `agents.config.json`:

```json
{
  "nanocoder": {
    "terminalTitle": false
  }
}
```

For a single run, pass `--no-title`; the `NANOCODER_TERMINAL_TITLE` environment variable (`0`/`false`/`off`) does the same for a shell profile. Precedence is `--no-title`, then the environment variable, then `nanocoder.terminalTitle`, then on.

### Prompt Lanes

Local inference is bottlenecked by prefill. A backend such as llama.cpp, vLLM or Ollama reuses its KV cache only for the longest byte-identical *prefix* of a request, and a request is laid out `[system prompt][tool schemas][history]` — so changing one byte near the top of the system prompt costs a full re-prefill of the whole context, not just the part that changed.

Four things would do that mid-session:

- **Re-read inputs.** `AGENTS.md` (with its `@path` imports), a `nanocoder.systemPrompt` file and the date in the system information block are sampled again on every prompt rebuild.
- **Mode switching.** The mode's task-approach section sits near the top of the prompt, and each mode offers a different tool list. One Shift+Tab therefore invalidates the system prompt, every tool schema and all of history.
- **An active plan.** While a plan is open, the plan block is appended to the system prompt and changes every time a task is checked off.
- **History itself.** Compaction replaces the summary it wrote last time with a new one, and the message cap keeps the *last* N messages — so once a session is over the cap, the history it sends starts at a different message on every turn.

`nanocoder.promptLanes` stops all four. It is on by default; set it to `false` to go back to the old behaviour:

```json
{
  "nanocoder": {
    "promptLanes": false
  }
}
```

With it on:

- `AGENTS.md`, a `systemPrompt` file and the date are read **once per session**. Editing `AGENTS.md` while a session runs no longer takes effect until you restart, `/clear`, or `/init` — the last two drop the cached prefix anyway, so both re-read the files. (Without the flag the edit takes effect at whatever moment the prompt happens to rebuild, which is not predictable either.)
- **The date is frozen too.** A session running past UTC midnight keeps reporting the day it started, rather than rewriting the system block for a fact that does not affect the work in progress.
- The system prompt no longer mentions the mode. The active mode and its guidance travel at the end of each message instead, where they only add to the cached prefix.
- **The tool list stops changing with the mode.** Every mode is offered the same tools, so plan mode now lists `write_file`, `execute_bash` and the rest.
- **The plan block moves out of the system prompt** and travels with each message, so checking off a task costs that block rather than the whole context.
- **Compaction keeps its earlier summaries.** Each compaction, automatic or `/compact`, leaves the summaries before it byte-identical and adds its own after them, so the prefill up to the newest one is still cached. Once those summaries grow past a tenth of the context window they are folded back into one, which costs a single full prefill instead of carrying a growing stack of them.
- **The message cap evicts in blocks.** Instead of dropping one more message per turn, it drops a quarter of the cap at once and then holds still, so history is append-only in between. The same messages go in the end; they go sooner and in groups.

The one trade-off is that plan mode now lists tools it will refuse. The mode is still enforced — calling a tool the mode does not permit is refused before any approval prompt, exactly as before, so nothing new can run and plan mode still cannot write. But a small local model may spend a turn discovering that a listed tool is refused. The per-message block tells it the list is not the permission, which is usually enough. If your model keeps calling refused tools, turn the flag off.

What still rewrites the prefix with the flag on:

- **The compaction itself.** Rewriting the stretch of history it summarises is the point — that is what reclaims the context. What the flag changes is that the next compaction no longer rewrites *this* one's work. The active mode and the active plan are re-stated afterwards, so the rest of the turn still knows which mode it is in and what it is working on.
- **Each block eviction**, once every quarter of the cap.
- **Switching model**, which costs nothing: a different model has a different cache.

### Completion Evidence

Models sometimes edit code and say "fixed" without ever running the tests. Set `nanocoder.verify.required` and a turn that edited files is not accepted as finished until each required command has run through `execute_bash` and exited `0` **after the last edit**. Off by default.

```json
{
  "nanocoder": {
    "verify": {
      "required": ["pnpm test", "pnpm run lint"]
    }
  }
}
```

`required` is a list of commands, or `"auto"` to require the `test`, `typecheck` and `lint` scripts that exist in the project's `package.json` (the package manager is read from the lockfile; other ecosystems list their commands explicitly). Anything else is ignored with a warning, which leaves the feature off.

- **How it works.** The agent loop keeps a ledger for each task (each user message) with every `execute_bash` command, its exit code and a timestamp. When the model tries to finish after editing, any required command without a fresh exit-`0` run is sent back to it ("You must run each command below and fix any failure before finishing").
- **Stale evidence does not count.** A passing run followed by another edit has to be repeated.
- **A command matches as whole words, at the start of a command:** `pnpm test` is satisfied by `pnpm test -- --watch=false`, `CI=1 pnpm test` or `cd app && pnpm test`, but not by `pnpm test:all` or by text that only mentions it (`echo pnpm test`).
- **The exit code has to be real.** A run containing a pipe, `;`, a newline, `||` or a background `&` outside quotes (such as `pnpm test | tail`) does not count, because those can report `0` whatever the tests did.
- **No endless loops.** A task is sent back at most twice, after which the model may finish and the result is marked unverified.
- The final response ends with a line such as `Verification: ✓ pnpm test (exit 0) · ✗ pnpm run lint (last run exited 1)`. It is shown after a turn in the interactive UI, appended to the answer in `nanocoder run` (including `--json`), and sent as a final message over ACP.
- Works the same in the interactive UI, `nanocoder run` / `--plain`, and the VS Code extension. A task that edits nothing is never held up.
- **Not covered:** edits made by [subagents](../features/subagents.md), and runs triggered by the daemon (file watches and schedules), which go through the subagent executor.
- `required` lives in the same `nanocoder.verify` block as the CI-watch settings (`trustLevel`, `pollIntervalMs`, `maxPollIntervalMs`), so you can set them together.

### Retry Limits

Caps on how many times the conversation loop auto-retries a failing pattern without user intervention, so a stuck model cannot silently drain tokens. They apply to every agent loop: the interactive TUI, the `--plain` runtime used by `nanocoder run "..."` in CI and non-TTY environments, the ACP loop used by editor clients, and delegated [subagent](../features/subagents.md) runs. Outside the TUI they act within the [Headless](#headless) turn ceiling. These are agent-loop limits — the per-provider `maxRetries` setting is unrelated and governs network request retries (see [Providers](providers/index.md)).

```json
{
  "nanocoder": {
    "retries": {
      "maxRepeatedToolCalls": 3,
      "maxEmptyTurns": 2,
      "maxMalformedRetries": 2,
      "maxTruncatedTurns": 2,
      "maxCycleTurns": 6,
      "maxFailuresPerTarget": 3
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `maxRepeatedToolCalls` | number | `3` | Pause threshold for consecutive identical tool calls (minimum 2). The check fires when the same call (or set of calls) is emitted for the Nth consecutive turn, before that call runs - so the default of 3 executes the repeated call twice and pauses on the third emission. In an interactive session you are asked whether to continue - useful when the repetition is legitimate, such as polling a long-running job - or stop. `--plain` and other non-interactive runs stop with a clear error. Calls to unknown tools, and calls whose arguments aren't valid JSON (for example cut off at the output-token limit), count toward the streak too, so a model stuck on a bad call hits the same cap. Such calls aren't run. |
| `maxEmptyTurns` | number | `2` | Consecutive empty assistant turns that are auto-nudged before giving up (minimum 0). The interactive loop additionally compacts the context and retries once before stopping; `--plain`, ACP and subagent runs stop directly after the nudges. |
| `maxMalformedRetries` | number | `2` | Malformed self-correction retries allowed for text-parsed tool calls before the loop gives up (minimum 0). Applies to the XML fallback path in every loop. The interactive loop also parses tool-call text from native-tool models that emit it instead of native calls, so the cap covers that case there; `--plain`, ACP and subagent runs only parse text on the XML fallback path. Also caps how many times a failing [`turn-end`](../features/hooks.md#lifecycle-points) hook may hand its output back to the model in one prompt. |
| `maxTruncatedTurns` | number | `2` | Turns in one run cut off at the provider's output-token limit that are asked to continue before the loop accepts what it has (minimum 0). Counted over the whole run, not in a row. `--plain`, ACP and subagent runs. A truncated turn carries no tool calls, so without this the loop reads the fragment as a finished answer - see the note below. |
| `maxCycleTurns` | number | `6` | Turns in the cycle window (minimum 0, `0` disables it; `1` to `3` are read as `0`, since two rounds cannot fit). `maxRepeatedToolCalls` only sees an identical call repeated back to back; a model that alternates two edits, or rotates three reads, never repeats a signature twice in a row and drains tokens until `maxTurns`. When the last `maxCycleTurns` turns are a 2- or 3-call pattern coming round again with the same results, the loop nudges once, then pauses with the same prompt as a repeated call, and `--plain`/ACP runs stop. Six is three rounds of A,B or two of A,B,C; any window of 4 or more works, the period does not have to divide it. A rotation whose results change every round (polling a job) is left alone. |
| `maxFailuresPerTarget` | number | `3` | Consecutive failed results from the same tool on the same path before the loop pauses or stops (minimum 0, `0` disables it). Keyed on tool, path and error text, so a model that keeps rewriting the search string of a failing edit is caught even though every call differs, while a poll whose message changes each time is left alone. Both this and the cycle window follow `repeatedToolCallGuard: false`. |

Choosing "Continue" at the repeated-tool-call prompt runs the paused call and re-checks after `maxRepeatedToolCalls` further identical calls, so a genuinely stuck model is re-prompted rather than left looping. Either way the guard nudges once before it pauses or stops: the model is told, in its own history, that it keeps making the same call or failing on the same file, and only a second trip ends the run.

`maxTruncatedTurns` covers a quieter failure. When a provider stops generating because the response hit its output-token limit, what comes back is a fragment - and a fragment with no tool calls is indistinguishable from a model that finished talking. The `--plain` loop used to accept it and exit `0`, which meant a run whose entire deliverable was a tool call (write this file, open this PR) could report success having produced nothing. It now asks the model to continue from where it was cut off, up to this many times, and only then returns what it has. Tasks that spend their whole output budget narrating before acting are the ones that hit it.

Setting `maxEmptyTurns` or `maxMalformedRetries` to `0` disables the nudge entirely, so the first empty or malformed turn ends the run - the fail-fast behaviour `--plain` had before these limits existed, worth setting when a silent or malformed-output model should cost one model call rather than three. The interactive loop still runs its single compact-and-retry after an empty turn even at `0`. For a failing `turn-end` hook, `maxMalformedRetries: 0` means its output is still shown and logged, but the turn ends without a continuation.

> **Warning - CI polling patterns:** in `--plain` runs (`nanocoder run "..."` in CI and non-TTY environments) there is no prompt to answer, so `maxRepeatedToolCalls` is a hard stop. A workflow whose model legitimately repeats the identical command - polling a deploy, re-running the same check while waiting on an external state change - aborts with exit code `1` once the cap is hit, by default on the third consecutive identical call. Raise `nanocoder.retries.maxRepeatedToolCalls` in that project's `agents.config.json` before relying on such a polling pattern.

In ACP and subagent runs, as in `--plain`, there is nobody to ask, so hitting any of these caps stops the run with an error naming the setting. A stopped subagent still hands the main agent whatever it produced before it got stuck.

### Paste Handling

Configure how pasted text is handled in the input. By default, single-line pastes of 800 characters or fewer are inserted directly, while longer pastes are collapsed into a `[Paste #N: X chars]` placeholder and multi-line pastes into a `[Paste #N: X lines]` placeholder.

You can change the threshold interactively via `/settings` → **Paste Threshold**, or by editing `nanocoder-preferences.json` directly:

```json
{
  "nanocoder": {
    "paste": {
      "singleLineThreshold": 800
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `singleLineThreshold` | number | `800` | Maximum characters for a single-line paste to be inserted directly. Pastes longer than this (or multi-line pastes) become placeholders. Must be a positive integer. |

This setting is stored in `nanocoder-preferences.json` (see [Preferences](preferences.md) for file locations).

### Default Development Mode

Set the initial development mode for all new interactive sessions. Without this setting, Nanocoder always starts in **normal** mode. Once a session begins, you can still switch modes at any time using `/mode`.

```json
{
  "nanocoder": {
    "defaultMode": "plan"
  }
}
```

| Value | Description |
|-------|-------------|
| `"normal"` | Standard mode - tools that change things prompt for approval; read-only tools run directly |
| `"auto-accept"` | Semi-automatic - read-only and safe tools auto-run; bash, file deletes and overwrites, MCP tools the server does not mark read-only (unless in its `alwaysAllow`), and tools marked as always needing approval still prompt |
| `"yolo"` | Fully automatic — no confirmations at all |
| `"plan"` | Read-only exploration mode — only read/search/list tools available |
| `"architect"` | Plan-then-build mode. See [Development Modes](../features/development-modes.md) |

The `--mode` CLI flag always takes precedence over this config value. Non-interactive runs (`nanocoder run ...`) always default to `auto-accept` regardless of this setting.

Editor sessions over [ACP](../features/acp.md), including the VS Code sidebar chat, also start in `defaultMode`, falling back to `auto-accept` when it is not set. In VS Code, a `nanocoder.mode` value set in your VS Code settings takes precedence.

### Mode Providers

Use a different provider and model per development mode, for example a fast, cheap model for plan mode. When you switch into a mode listed here (or start in one), Nanocoder switches to its provider and model; switching into a mode that is not listed restores your normal provider and model.

```json
{
  "nanocoder": {
    "modeProviders": {
      "plan": {"provider": "OpenRouter", "model": "google/gemini-2.5-flash"},
      "yolo": {"provider": "Ollama", "model": "qwen3-coder:30b"}
    }
  }
}
```

Keys are mode names (`normal`, `auto-accept`, `yolo`, `plan`, `architect`). Each entry needs a `provider` that matches a configured provider name (case-insensitive) and a `model`; the provider must also have a `models` list, otherwise the entry is skipped with an error (and if that list is non-empty, the model must be in it). Invalid entries are skipped with an error in the log. A `--provider` or `--model` CLI flag takes priority at startup.

### Model Tuning

The `nanocoder.tune` block sets default tool profile, tool-calling mode and model parameters for every session. It is the same configuration `/tune` edits at runtime. See [Tune](../features/tune.md) for the fields and how this block layers with `/tune` preferences.

### Tool Auto-Approval

Allow specific tools to run without confirmation, even in normal development mode. The `alwaysAllow` array accepts tool names — listed tools execute immediately without prompting for approval, and the same list also applies to non-interactive runs (`nanocoder run ...`).

One thing outranks it: with [`nanocoder.untrustedContent.escalate`](#untrusted-external-content) on, a call that can act on the world still asks while external content is in the model's view, even if it is listed here. The global switch is the way to say "I accept that"; there is deliberately no per-tool opt-out.

```json
{
  "nanocoder": {
    "alwaysAllow": ["execute_bash", "read_file", "find_files"]
  }
}
```

### Untrusted External Content

Text from `fetch_url`, `web_search`, `browser` and MCP servers reaches the model inside an `<external_content source="..." url="...">` frame, and the system prompt says that everything inside it is data rather than instructions. That framing is always on.

`nanocoder.untrustedContent.escalate` controls the second half: while that text is in the model's view, calls that can change files or reach the network ask for confirmation in `auto-accept` and `architect`, instead of running on the mode's waiver. It is on by default — the users this protects are the ones who never edit configuration. Set it to `false` to opt out:

```json
{
  "nanocoder": {
    "untrustedContent": {
      "escalate": false
    }
  }
}
```

It covers file writes, `fetch_url` / `web_search` / `browser`, MCP tools, and `agent` delegation. It does not cover `yolo` ("never ask"), normal mode (it already asks), or `headless` runs (nobody to ask). `ask_user`, the task list and the plan tools are not escalated: asking a question is not a change to the workspace. See [External Content](../features/external-content.md) for the full behaviour and its limits.

### Disabling Tools

Turn off individual tools globally with the top-level `disabledTools` array. Listed tools are filtered out everywhere the model could ask for them — chat, [subagents](../features/subagents.md), and every [`/tune` profile](../features/tune.md). The model is told they don't exist, so it won't try to call them.

```json
{
  "nanocoder": {
    "disabledTools": ["execute_bash", "web_search"]
  }
}
```

Names match the registered tool ids (`read_file`, `write_file`, `string_replace`, `execute_bash`, `web_search`, `fetch_url`, `agent`, etc.). [MCP](mcp-configuration.md) tools follow the same naming as in their server config.

`fetch_url` always refuses internal addresses, in every mode (including yolo and `alwaysAllow`): loopback, private ranges (RFC 1918, CGNAT, link-local and their IPv6 equivalents), reserved, multicast and broadcast IPv4 ranges, IPv6 addresses that embed any of these (IPv4-mapped, IPv4-compatible, IPv4-translated, NAT64 and 6to4), `localhost` and `*.localhost`, and cloud metadata hosts such as `169.254.169.254` and `metadata.google.internal`. Every redirect hop is checked the same way.

An [ACP](../features/acp.md) client can add to this list for a single session, without touching your config. Resolution: project-level `agents.config.json` wins over the global config. The list is layered on top of `/tune` profiles and mode exclusions — if `nano` profile would otherwise expose `read_file`, listing it in `disabledTools` removes it. Subagents respect the global list even if their own `tools` allow-list includes the disabled name.

### Lifecycle Hooks

Run your own shell commands at fixed points in the agent loop - before/after a tool, on session start/end, on prompt submit, before compaction, when a turn ends, or when a subagent finishes. Hooks cost no tokens and fire every time, and a `pre-tool-use` hook that exits non-zero denies the tool call. A failing `turn-end` hook hands its output back to the model as a new turn so it can fix what the hook found, capped by [`maxMalformedRetries`](#retry-limits).

```json
{
  "nanocoder": {
    "hooks": {
      "post-tool-use": [
        {
          "matchTools": ["write_file", "string_replace"],
          "command": "biome check --write \"$NANOCODER_FILE\""
        }
      ],
      "pre-tool-use": [
        {"name": "no-env", "command": ".nanocoder/hooks/guard.sh", "timeout": 5000}
      ],
      "session-start": [{"command": "git log --oneline -5"}]
    }
  }
}
```

Each entry takes `command` (required), plus optional `matchTools` (tool names the hook applies to; omitted means all), `matchPaths` (file globs the hook applies to; see [Scoping by file](../features/hooks.md#scoping-by-file)), `timeout` (ms, default 30000, except `session-end` which defaults to 2000 to fit inside the shutdown budget), and `name` (label used in messages and `/doctor`). Context arrives as `NANOCODER_*` environment variables - `$VAR` references inside `command` are deliberately left unexpanded at load time so the shell sees them.

Hooks are project-local shell commands, so they carry the same code-execution weight as project MCP servers in `.mcp.json` and are gated by the same directory-trust prompt. See [Lifecycle Hooks](../features/hooks.md) for the full event list, environment contract, and blocking semantics.

### Formatters

Run a code formatter on every file the agent writes, so its diffs come out in your project's style instead of the model's:

```json
{
  "nanocoder": {
    "formatters": [
      {"match": ["**/*.{ts,tsx,js,json}"], "command": "npx biome format --write \"$FILE\""},
      {"match": "**/*.go", "command": "gofmt -w \"$FILE\"", "name": "gofmt"}
    ]
  }
}
```

Each entry takes `match` (required; globs relative to the project root, same dialect as hook `matchPaths`; a single string is accepted), `command` (required), plus optional `timeout` (ms, default 30000) and `name` (label used in messages and `/doctor`). `/doctor` lists every formatter that loaded, so you can check your config was picked up. The written file's absolute path is in `$FILE` (also `$NANOCODER_FILE`); quote it, and the command runs from the project root. Commands run through `sh -c`, or `cmd.exe` on Windows; there `$FILE` and `${FILE}` are rewritten to cmd.exe's `%FILE%` (quoted if you left them unquoted), so the same command works on both.

Formatters run after a successful `write_file`, `string_replace` or `diff_edit` (in the main agent and in subagents), in config order, and before any `post-tool-use` hooks, so a hook that commits or lints sees the formatted file. Built-in auto-commit runs after both formatters and hooks. If a formatter changes the file, the tool result tells the model to re-read it before its next edit. A formatter that fails or times out is logged without failing the write; any partial changes it made remain on disk and are reported to the model. Files outside the project root are never formatted.

Formatters are project-local shell commands, so like hooks they are gated by the directory-trust prompt. Like other `nanocoder.*` blocks, a project `formatters` list replaces the global one rather than merging with it.

### LSP Servers

Nanocoder auto-discovers common language servers installed on your machine and uses them for diagnostics and formatting. Use `nanocoder.lspServers` to add a server it does not find, or to choose which one handles a language:

```json
{
  "nanocoder": {
    "lspServers": [
      {
        "name": "typescript",
        "command": "typescript-language-server",
        "args": ["--stdio"],
        "languages": ["ts", "tsx", "js", "jsx"]
      }
    ]
  }
}
```

Each entry needs `name`, `command` and `languages` (file extensions without the leading dot), plus optional `args` and `env`. Entries missing a required field are skipped. Configured servers take priority: auto-discovered servers are only started for languages no configured server covers. Like other `nanocoder.*` blocks, a project `lspServers` list replaces the global one. Project LSP servers are commands that run on your machine, so they are part of the directory trust fingerprint (see [Preferences](preferences.md)).

### Custom System Prompt

Override or extend the built-in system prompt with your own. Useful when running small or context-constrained models where the default prompt consumes too many tokens, or when you want to specialize Nanocoder for a non-coding workflow.

The simplest form replaces the entire built-in prompt with inline content:

```json
{
  "nanocoder": {
    "systemPrompt": {
      "content": "You are an AI model running on CPU. Be concise."
    }
  }
}
```

Or load the prompt from a file (path is resolved relative to the working directory unless absolute):

```json
{
  "nanocoder": {
    "systemPrompt": {
      "mode": "replace",
      "file": "./.nanocoder/system-prompt.md"
    }
  }
}
```

Use `"mode": "append"` to keep the built-in prompt and add your text at the end:

```json
{
  "nanocoder": {
    "systemPrompt": {
      "mode": "append",
      "content": "Always respond in British English."
    }
  }
}
```

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `mode` | string | `"replace"` | `"replace"` overrides the built-in prompt entirely (no system info, no AGENTS.md layers). `"append"` adds your content after the built-in prompt. |
| `content` | string | — | Inline prompt text. Takes priority over `file` if both are set. |
| `file` | string | — | Path to a markdown/text file containing the prompt. Resolved relative to the working directory if not absolute. |

**Notes:**
- In `replace` mode, the built-in `## SYSTEM INFORMATION` section and every AGENTS.md layer (user-level, project root, and nested) are skipped. Include them yourself if you need them.
- Tool definitions are still injected into the prompt for providers that don't support native tool calling. Tool availability is controlled separately via `disabledTools` and `/tune`.
- If the file can't be read, Nanocoder logs a warning and falls back to the built-in prompt.
- Project-level `agents.config.json` wins over the global config.

### Project Instruction Files

Nanocoder appends a project instruction file to the system prompt as `Additional Context...`. It uses the first file it finds, in this order:

1. `AGENTS.md`
2. `CLAUDE.md`
3. `GEMINI.md`
4. `.github/copilot-instructions.md`
5. `.cursorrules`

This lets a repo that already maintains guidance for another tool work with Nanocoder without creating a duplicate `AGENTS.md`. Candidates must be regular files inside the project root and must not live under `.git`. A regular file is loaded even when your `.gitignore` or `.nanocoderignore` lists it — gitignoring a personal `AGENTS.md` is a normal setup. Symlinks are held to stricter rules: a target that escapes the project, lands under `.git`, or matches the project's ignore rules is refused with a warning naming the file and the reason. That includes a symlinked `AGENTS.md` pointing outside the project, which older versions loaded; it is now refused with a warning. `@path` imports in the selected file are expanded first, then the result is capped at 32,000 characters by keeping the head, with an instruction-file marker and a warning, so keep critical rules near the start of the file.

Change the fallback list (or its order) with `nanocoder.instructionFiles` in your **user-level** config:

```json
{
  "nanocoder": {
    "instructionFiles": ["CLAUDE.md", ".cursorrules"]
  }
}
```

`AGENTS.md` is always checked first. An explicit empty list (`"instructionFiles": []`) disables all fallbacks. Project-level `agents.config.json` files cannot set this option: a cloned repository must not decide which of its files are read into the system prompt. The value shown by `/status` and `/doctor` is the file that was actually selected.

The existing `tune.includeAgentsMd` switch (and the `nano` profile) still controls whether any project instruction file is sent to the model, regardless of which filename was found.

### Web Search

The `web_search` tool uses the [Brave Search API](https://brave.com/search/api/) and requires an API key to enable. Without a key, the tool is not registered and won't be available to the model.

Brave's free tier includes 2,000 queries per month. [Get an API key here](https://brave.com/search/api/).

```json
{
  "nanocoder": {
    "nanocoderTools": {
      "webSearch": {
        "apiKey": "$BRAVE_SEARCH_API_KEY"
      }
    }
  }
}
```

The `apiKey` field supports environment variable substitution (`$VAR`, `${VAR}`, `${VAR:-default}`), so you can keep the actual key in your environment rather than in the config file.

### Mutation Firewall

The negative-space mutation firewall mechanically validates proposed file modifications before disk writes occur (`write_file`, `string_replace`, `diff_edit`, and the `delete`, `move` and `copy` operations of `file_op`). It prevents accidental destruction of tests, unintended stripping of exported API contracts, and injection of loose `any` types.

The firewall is opt-in and disabled by default (`mode: "disabled"`).

```json
{
  "nanocoder": {
    "firewall": {
      "enabled": true,
      "mode": "strict",
      "protectedPatterns": ["package.json", "pnpm-lock.yaml", ".github/workflows/**"],
      "blockAnyTypes": true,
      "protectTestCases": true,
      "preserveExportSignatures": true
    }
  }
}
```

| Field | Type | Default | Description |
|---|---|---|---|
| `enabled` | boolean | `false` | Whether the firewall is active. |
| `mode` | `"disabled"` \| `"lenient"` \| `"strict"` | `"disabled"` | In `strict` mode, a violating mutation is refused and the tool returns the violations as its error. In `lenient` mode the change is applied, the violations are appended to the tool result so the model sees them, and a warning is shown in the chat. |
| `protectedPatterns` | string[] | `[]` | Gitignore-style glob patterns for paths forbidden from modification by tools. Patterns are matched relative to the project root, like a root `.gitignore`; a relative tool path is resolved against the session's working directory first, so the rules hold after a `cd` in bash. |
| `blockAnyTypes` | boolean | `true` | Prohibits introducing explicit `any` type annotations into previously typed code. |
| `protectTestCases` | boolean | `true` | Prevents deleting or skipping existing test cases in test files (`*.spec.*`, `*.test.*`, `__tests__/`), and deleting such a file with `file_op`. |
| `preserveExportSignatures` | boolean | `true` | Prevents breaking or removing exported functions, interfaces, types, and classes. |

Use `/firewall` in chat to inspect or modify session overrides at runtime.

> **Operational boundaries:** The content rules (`blockAnyTypes`, `protectTestCases`, `preserveExportSignatures`) apply to `write_file`, `string_replace` and `diff_edit`. The checks read JavaScript and TypeScript source as text, not as a parsed program, so treat them as a guard against mistakes: they do not see tests in other languages, titles that are not string literals, a skipped `describe`, or changes inside a destructured parameter of a `function`. `file_op` carries no new content, so only `protectedPatterns` and the test-file check apply to it: a `delete` or `move` of a protected file, and a `move` or `copy` onto one, count as modifying it; copying a protected file somewhere else does not. Document formatting via `lsp_format_document`, configured `formatters`, and `execute_bash` bypass the mutation firewall.

### Read-Deny Rules

`nanocoder.permissions.denyRead` lists files Nanocoder's file tools must never read, so their contents are never sent to the model provider. It covers `read_file`, `search_file_contents`, `find_files`, `list_directory`, `@file` mentions, ACP resource links and the file explorer.

A conservative set of defaults is always on:

| Pattern | Covers |
|---|---|
| `.env`, `.env.*` | `.env`, `.env.local`, `.env.production`, ... at any depth (leaves unrelated files like `.environment.md` readable) |
| `*.pem` | certificates and private keys |
| `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `id_dsa*` | SSH keys such as `~/.ssh/id_rsa` and `~/.ssh/id_ed25519` |
| `.aws/credentials` | AWS credentials, in the project or in `~` |
| `.npmrc` | npm auth tokens |
| `.netrc` | machine passwords |
| `~/.kube/config` | the Kubernetes client config |

`*.example` is always excluded from the defaults, so `.env.example` and other templates stay readable.

Add your own entries in your user-level `agents.config.json`:

```json
{
  "nanocoder": {
    "permissions": {
      "denyRead": ["secrets/", "*.key", "~/.config/gh/hosts.yml", "!.env.test"]
    }
  }
}
```

- **Syntax.** Patterns are `.gitignore`-style globs. A pattern starting with `~/` is anchored at your home directory. Any other pattern is matched against the path relative to the project root and relative to `~` (and, if unanchored, at any depth anywhere), so `id_rsa*` catches `~/.ssh/id_rsa` and `.aws/credentials` catches both `<project>/.aws/credentials` and `~/.aws/credentials`. A `dir/` pattern denies the directory and everything in it. Symlinks are followed, so a link to `.env` is denied too.
- **Negation.** `!pattern` re-allows a path. In your user-level config it can undo a default or re-allow a false-positive match: `"!.npmrc"` drops that default, `"!.env.test"` re-allows a specific env file, and `"!docs/id_rsa_guide.md"` re-allows a doc file that happens to match `id_rsa*`. As in `.gitignore`, a file inside a denied directory cannot be re-allowed.
- **A project cannot remove your rules.** The project `agents.config.json` can only **add** entries. A `!pattern` there only undoes the project's own entries; it can never re-allow a path that the defaults or your user-level config deny, whether or not you have trusted the folder. Project `denyRead` entries are also part of the folder's [trust fingerprint](../getting-started/index.md#directory-trust), so changing them asks you to approve the folder again. `denyRead` cannot be set in a [profile](#named-configuration-profiles).
- **What a denied read looks like.** The tool returns an error that names the matching rule and its source, for example `Read denied: ".env" matches the denyRead rule ".env" (built-in default, nanocoder.permissions.denyRead)`, and never the contents. The model is told to ask you for the values it needs. `search_file_contents` and `find_files` omit denied paths from their results so searches stay clean, while `list_directory` intentionally still lists denied filenames with a `[read denied by rule "..."]` marker so you can see the file exists without exposing its contents (and refuses to list a denied directory). The file explorer hides denied files. An `@.env` mention is not attached; the prompt shows `Could not attach @.env: read denied by rule ".env" ...` instead.

> **`execute_bash` is only covered best-effort.** Before a command runs, Nanocoder looks for `cat`, `head`, `tail`, `less`, `more` and `cp` (source arguments) with a literal path, and for `< file` redirection, and refuses the command if one of those paths matches `denyRead`. Anything else, such as `grep '' .env`, `base64 .env`, a script, a variable holding the path or a `cd` into another directory first, is not detected. The [OS sandbox](#os-sandbox) does not enforce `denyRead` either: it restricts writes and network, not reads. Treat `denyRead` as defence in depth for the file tools, keep approval prompts on for `execute_bash` (they are on in every mode except yolo, headless and an `alwaysAllow` entry), and keep real secrets out of the workspace where you can.

The edit tools are not covered: `write_file`, `string_replace` and `diff_edit` can still change a denied file, and `string_replace` / `diff_edit` reply with the lines around the edit (or near matches when the search text is not found), so editing a denied file can show part of it to the model. Use the [mutation firewall](#mutation-firewall)'s `protectedPatterns` to block edits to those files, and confirm edits to them yourself.

## Ignoring Files

Nanocoder already respects your `.gitignore`, so `node_modules`, `dist` and friends stay out of the way. But some files are tracked in git and still not worth spending context on: lockfiles, generated fixtures, vendored bundles, big snapshot files.

Create a `.nanocoderignore` at your project root to exclude those too. It uses the same pattern syntax as `.gitignore`:

```
# Tracked, but not worth the tokens
package-lock.json
pnpm-lock.yaml
tests/__fixtures__/
docs/generated/
```

**What it affects:** the `list_directory`, `find_files` and `search_file_contents` tools, the `@` file autocomplete, and the interactive file explorer. Matching files stop showing up in listings and search results, which is what keeps them out of the model's context.

**What it does not affect:** `read_file` and `execute_bash`. If the model is given an exact path it can still read the file, and nothing stops a `cat` in a shell command.

> **Important:** `.nanocoderignore` is a context-hygiene tool, not a secrets boundary. Listing `.env` in it makes the file harder for the model to stumble across, but it does not prevent the file being read. To stop the file tools reading a file, use [read-deny rules](#read-deny-rules) (`nanocoder.permissions.denyRead`), which already cover `.env`, `.env.*`, SSH keys and other common secret files by default.

Patterns are applied after `.gitignore` and Nanocoder's built-in defaults, so a leading `!` can un-ignore something:

```
# Nanocoder ignores dist/ by default; opt back in for this project
!dist
```

Checkpoints deliberately skip `.nanocoderignore`. A file you hid from listings is still snapshotted, so restoring a checkpoint reverts it like anything else. See [Checkpointing](../features/checkpointing.md).

## Sections

- [Providers](providers/index.md) - AI provider setup and configuration
- [MCP Configuration](mcp-configuration.md) - Model Context Protocol server integration
- [Preferences](preferences.md) - User preferences and application data
- [Logging](logging.md) - Structured logging with Pino
- [Lifecycle Hooks](../features/hooks.md) - Shell commands run at fixed points in the agent loop
- [Formatters](#formatters) - Format every file the agent writes

See also [Inspecting the Effective Configuration](#inspecting-the-effective-configuration) for debugging which layer supplied a value.
