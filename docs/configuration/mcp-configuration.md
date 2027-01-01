---
title: "MCP Configuration"
description: "Configure Model Context Protocol servers to extend Nanocoder's capabilities"
sidebar_order: 3
---

# MCP Server Configuration

Configure [Model Context Protocol](https://github.com/modelcontextprotocol/servers) (MCP) servers to extend Nanocoder with external tools.

## Quick Start

Create a `.mcp.json` file in your project root:

```json
{
  "mcpServers": {
    "filesystem": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "./src"],
      "alwaysAllow": ["list_directory", "read_file"]
    },
    "github": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": {
        "GITHUB_TOKEN": "$GITHUB_TOKEN"
      }
    },
    "context7": {
      "transport": "http",
      "url": "https://mcp.context7.com/mcp",
      "timeout": 30000
    }
  }
}
```

Use `/mcp` to view connected servers and their tools. Use `/settings mcp` for interactive setup.

## Optional: Local-First Cross-Session Memory

Nanocoder does not persist conversation context between separate runs. If you
want durable notes about a project, you can opt into a local-first memory MCP
server without changing Nanocoder itself.

The following example uses [Vestige](https://github.com/samvallad33/vestige),
but the same configuration shape works with any memory server that provides an
MCP `stdio` interface:

```json
{
  "mcpServers": {
    "memory": {
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "vestige-mcp-server"],
      "description": "Optional local-first cross-session memory"
    }
  }
}
```

Add the entry to your project or global `.mcp.json`, then use `/mcp` to check
that the server connected. The available tool names and memory workflow depend
on the server you choose; Nanocoder only starts the MCP process and exposes
its tools to the model.

Before enabling a memory server, review its documentation and configuration:

- Confirm where it stores data and whether it makes any network requests.
- Treat stored prompts, code, and decisions as sensitive project data.
- Do not add memory-writing tools to `alwaysAllow` unless you explicitly want
  them to run without confirmation.
- A third-party example in this section is optional and is not an official
  Nanocoder integration or endorsement.

## Optional: Build and Run Apps with Floo

[Floo](https://getfloo.com/docs/guides/mcp) is a remote MCP server for building
and running production web apps with your agent: hosting, Postgres, auth,
scheduled jobs and storage, managed through MCP. It connects over Streamable
HTTP and authenticates with a Floo API key sent as a Bearer token, so no local
process is started:

```json
{
  "mcpServers": {
    "floo": {
      "transport": "http",
      "url": "https://api.getfloo.com/mcp",
      "headers": {
        "Authorization": "Bearer $FLOO_KEY"
      },
      "description": "Floo: build and run production web apps (hosting, Postgres, auth, scheduled jobs, storage and sandboxes)"
    }
  }
}
```

Set `FLOO_KEY` in your environment (never commit the key itself), add the
entry to your project or global `.mcp.json` (the same entry ships in the
repo's `.mcp.example.json`), then use `/mcp` to check that the server
connected. Floo's tools create and deploy apps, run sandboxes and manage
databases, so only add the ones you trust to `alwaysAllow`.

> **Tool visibility note:** Connected MCP servers may be hidden from the model by the current `/tune` tool profile. MCP tools are available to the model only when the resolved profile is `full`; the default `auto` profile switches small local models to `minimal` or `nano`, which intentionally filters MCP tools to keep the prompt small. If `/mcp` shows a server but the model cannot call its tools, run `/tune` and set **Tool Profile** to **full** (or switch to a larger/cloud model so `auto` resolves to `full`).

## Config File Locations

| Location | File | Purpose |
|----------|------|---------|
| **Project** | `.mcp.json` in project root | Project-specific servers, shared via version control |
| **Global** | `.mcp.json` in `~/.config/nanocoder/` (Linux), `~/Library/Preferences/nanocoder/` (macOS), or `%APPDATA%\nanocoder\` (Windows) | Personal servers across all projects |

Both are loaded together. When the same server name exists in both, the project-level config takes precedence.

### Named Profiles

In `agents.config.json`, add a `mcpServers` object inside a [named profile](index.md#named-configuration-profiles). Use the same object keyed by server name as in `.mcp.json`:

```json
{
  "nanocoder": {
    "profiles": {
      "review": {
        "mcpServers": {
          "docs": {
            "transport": "http",
            "url": "https://example.com/mcp"
          }
        }
      }
    }
  }
}
```

When the profile is active (for example, with `--profile review`), its servers replace same-named servers from either `.mcp.json` file. Servers with different names remain available. Use `NANOCODER_PROFILE=review nanocoder config show mcpServers.docs` to inspect the source without connecting to the server.

### Environment Variable Overrides

You can also define MCP servers via environment variables. These take **highest precedence**, replacing any same-named server from the active profile or a `.mcp.json` file.

| Variable | Description |
|----------|-------------|
| `NANOCODER_MCPSERVERS` | JSON string containing MCP server configurations |
| `NANOCODER_MCPSERVERS_FILE` | Path to a JSON file (used if `NANOCODER_MCPSERVERS` is not set) |

The JSON value accepts either a direct array or the standard `mcpServers` wrapper format:

**Direct array format:**

```bash
export NANOCODER_MCPSERVERS='[{"name":"my-server","transport":"http","url":"https://example.com/mcp"}]'
```

**Wrapper format (same as `.mcp.json`):**

```bash
export NANOCODER_MCPSERVERS='{"mcpServers":{"my-server":{"transport":"http","url":"https://example.com/mcp"}}}'
```

**File-based:**

```bash
export NANOCODER_MCPSERVERS_FILE=/path/to/mcp-servers.json
```

**Precedence order:** Environment variables > Active profile > Project `.mcp.json` > Global `.mcp.json`

## Transport Types

### stdio

Spawns a local process and communicates via stdin/stdout. Used for most MCP servers.

| Field | Required | Description |
|-------|----------|-------------|
| `transport` | Yes | `"stdio"` |
| `command` | Yes | Command to execute (e.g. `npx`, `uvx`, `python`) |
| `args` | No | Array of command-line arguments |
| `env` | No | Extra environment variables passed to the process (see below) |

```json
{
  "custom-tools": {
    "transport": "stdio",
    "command": "python",
    "args": ["path/to/mcp_server.py"],
    "env": {
      "API_KEY": "${API_KEY:-default-key}"
    }
  }
}
```

> **Note:** A stdio server receives only a small safe default environment (`PATH`, `HOME`, ...) plus the variables listed in `env` — it no longer inherits the whole parent environment. Proxy and certificate variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, and lowercase `http_proxy`, `https_proxy`, `no_proxy`) are still passed through by default. To forward any other parent variable, list it explicitly, e.g. `"GITHUB_TOKEN": "$GITHUB_TOKEN"`. Note that `$VAR` references only match uppercase names, so a lowercase variable cannot be forwarded this way (see [Environment Variables](#environment-variables)).

> **Note:** For `uvx` commands, Nanocoder automatically adds `--native-tls` to use system certificates, fixing TLS issues in corporate proxy environments.

### http

Connects to remote servers using the MCP StreamableHTTP protocol.

| Field | Required | Description |
|-------|----------|-------------|
| `transport` | Yes | `"http"` |
| `url` | Yes | Server endpoint (`http://` or `https://`) |
| `headers` | No | HTTP headers (useful for authentication) |
| `timeout` | No | Connection timeout in milliseconds (see [Common Fields](#common-fields)) |

```json
{
  "github-remote": {
    "transport": "http",
    "url": "https://api.githubcopilot.com/mcp/",
    "headers": {
      "Authorization": "Bearer $GITHUB_TOKEN"
    },
    "timeout": 30000
  }
}
```

#### OAuth login for remote servers

Many hosted MCP servers protect their endpoint with OAuth instead of a static
API key. When an `http` server answers with an OAuth challenge, Nanocoder does
not fail silently: the server is listed under **Authentication required** in
`/mcp`, and you sign in once with:

```
/mcp login <server-name>
```

Nanocoder discovers the authorization server, registers itself as a client
when the server supports dynamic registration, opens your browser (the URL is
also printed in case it does not open), and receives the authorization code on
a loopback redirect (`http://127.0.0.1:<random port>/callback`). The flow uses
PKCE and a public client, so no client secret is stored.

Tokens are saved per server URL in `mcp-oauth-credentials.json` inside your
Nanocoder config directory with owner-only permissions (`0600`), never in the
project. They are refreshed automatically on later starts, so you only sign in
again when the refresh token expires or is revoked, or after:

```
/mcp logout <server-name>
```

which deletes the stored tokens and disconnects the server. Logout only
applies to servers with stored OAuth credentials; servers that use static
`headers` are left connected. No `headers` entry
is needed for OAuth servers; if you set an `Authorization` header as well, it
is sent until the server rejects it, after which the OAuth flow takes over.

```json
{
  "notion": {
    "transport": "http",
    "url": "https://mcp.notion.com/mcp"
  }
}
```

### websocket

Connects to remote servers via persistent WebSocket connections.

| Field | Required | Description |
|-------|----------|-------------|
| `transport` | Yes | `"websocket"` |
| `url` | Yes | Server endpoint (`ws://` or `wss://`) |
| `headers` | No | HTTP headers sent during the WebSocket handshake (useful for authentication) |
| `timeout` | No | Connection timeout in milliseconds (see [Common Fields](#common-fields)) |

```json
{
  "realtime-data": {
    "transport": "websocket",
    "url": "wss://api.example.com/mcp",
    "headers": {
      "Authorization": "Bearer $REALTIME_DATA_TOKEN"
    }
  }
}
```

## Common Fields

These fields work with all transport types:

| Field | Description |
|-------|-------------|
| `description` | Human-readable description shown in `/mcp` output |
| `alwaysAllow` | Array of tool names that skip confirmation prompts |
| `enabled` | Whether the server is active (default: `true`). `false` skips it entirely — no connection, no tools registered |
| `timeout` | Connection timeout in milliseconds. Bounds the connection handshake and the initial tool listing; tool calls use `toolTimeout` instead |
| `toolTimeout` | How long a tool call may wait for the server, in milliseconds (default: `60000`, the MCP SDK's default). Set to `0` for no limit. Raise it for servers whose tools legitimately run for minutes, such as builds, test runs or long queries. A call that runs out reports the limit it hit and names this setting |
| `resetTimeoutOnProgress` | Restart the `toolTimeout` timer each time the server sends a progress notification (default: `true`), so a long call that keeps reporting progress is not cut off. Set to `false` to make `toolTimeout` a hard limit for the whole call |
| `healthCheckInterval` | Optional MCP ping interval in milliseconds (default: `30000`). Set to `0` to disable health pings entirely, including the liveness ping that otherwise follows a transport error. Health pings use `timeout` when configured, otherwise 10 seconds, and are skipped while a tool call or resource read is in flight on that server. Two failed pings in a row, or a transport close, mark the server unhealthy and remove its tools; unhealthy servers continue to be checked with exponential backoff and automatically restore their tools when they respond again. After a transport close (for example a crashed stdio server), Nanocoder reconnects from the server's config with the same backoff, using this interval as the base delay (30 seconds when it is `0`). |
| `tags` | Array of tags, shown as `#tag` labels in `/mcp` output |

## Auto-Approve Tools

The `alwaysAllow` field specifies MCP tools that execute without confirmation in normal and auto-accept modes:

```json
{
  "filesystem": {
    "transport": "stdio",
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "./src"],
    "alwaysAllow": ["list_directory", "read_file", "file_info"]
  }
}
```

- Tools in `alwaysAllow` skip the confirmation prompt in normal and auto-accept modes
- Tools not listed still require approval, including in auto-accept mode (unless the server annotates them `readOnlyHint: true`)
- In yolo mode, all MCP tools run without confirmation regardless
- Only auto-approve read-only tools; avoid auto-approving tools that modify files or execute commands

### How `alwaysAllow` interacts with development modes

`alwaysAllow` is not a global exemption — the
[development mode](../features/development-modes.md) decides first:

| Mode | MCP tool behaviour | Does `alwaysAllow` apply? |
|------|--------------------|---------------------------|
| `normal` | Prompts for confirmation | **Yes** — listed tools skip the prompt |
| `auto-accept` | Runs tools the server annotates `readOnlyHint: true`; prompts for the rest | **Yes** — listed tools skip the prompt |
| `yolo` | Runs without confirmation | No — everything already runs |
| `plan` | Only tools the server annotates `readOnlyHint: true` are available at all; the rest are hidden | **No** — it cannot re-enable a mutating tool |
| `headless` | Runs without confirmation | No — everything already runs |

Two consequences worth calling out:

- **`alwaysAllow` cannot override plan mode.** Plan mode exists to inspect a
  model's intentions without side effects, so listing a mutating tool there has
  no effect. Availability in plan mode is decided solely by the server's
  `readOnlyHint` annotation, and a tool with no annotation is treated as a
  possible mutation and hidden. `readOnlyHint` is supplied by the same server
  being gated, so it is trusted only where a read-only built-in would be: it
  decides plan-mode availability and lets the tool run unprompted in
  auto-accept. It never skips a confirmation prompt in normal mode (only your
  `alwaysAllow` list does that), never suppresses a checkpoint before the call,
  and never promotes the tool into a parallel batch.
- **Auto-accept prompts for MCP tools, like `execute_bash`.** A server can
  expose a tool as capable as a shell (a command runner, a database client, a
  deploy tool), and auto-accept still asks before bash, so it also asks before
  an MCP tool unless the tool is in that server's `alwaysAllow` list or the
  server annotates it `readOnlyHint: true`. Non-interactive runs
  (`nanocoder run`) default to auto-accept, so a run that calls an unlisted MCP
  tool stops with `tool-approval-required`; add the tool to `alwaysAllow`, or
  pass `--mode yolo`.
- **Headless runs every MCP tool unattended, with no per-server opt-out.**
  Headless is the internal mode the daemon uses for triggered skill runs, where
  no user is present to answer a prompt. MCP tools there behave like
  `execute_bash` and the file tools. This is deliberately more permissive than
  [custom tools](../features/custom-tools.md), which must declare
  `approval: never` to run in headless. If a server exposes tools you do not
  want a triggered run to reach, gate it at the server level — set
  `"enabled": false`, or don't configure that server in a project whose skills
  run under the daemon.

## Tool Name Collisions

Built-in tools always win. If a server offers a tool with the same name as a
built-in or [custom tool](../features/custom-tools.md), for example the
filesystem server's `write_file` and `list_directory` or the git server's
`git_status` and `git_commit`, the server's version is skipped, and Nanocoder
prints a warning at startup naming the server and the skipped tools. The
existing tool keeps its behaviour and its approval rules, and the server's
other tools work as usual. When a server goes unhealthy or disconnects, only
the tools it registered are removed.

If two servers offer a tool with the same name, only the one configured first
handles it (project servers come before global ones), and a startup warning names the servers and the one its calls go to. When that
name also belongs to a built-in or custom tool, it is skipped for every server
that offers it.

## Resources and Prompts

A server can also declare MCP resources and prompts, alongside tools:

- **Resources** join the local file list under the `@` mention trigger — type `@` and fuzzy-search filenames and connected servers' resources together. Selecting one reads it from the server and inlines its content the same way a file mention does — including the same size guard: a resource over the inline line limit is truncated to a head preview instead of being dumped in full, so a single `@`-mention can't flood the conversation.
- **Prompts** are invoked as `/mcp:<server>:<prompt>`, shown alongside custom commands in the `/` completion menu. Unlike a custom command's static template, the prompt is fetched fresh from the server on every call — arguments are filled in positionally, in the order the server declares them, and the result is sent as the next chat turn.

Both are gated on the server's declared capabilities: a server that doesn't declare `resources` or `prompts` in its `initialize` response is never sent a `resources/list` or `prompts/list` request, and just contributes none — same as a server with no tools.

## Environment Variables

Use environment variable references to keep credentials out of config files:

```json
{
  "env": {
    "TOKEN": "$TOKEN",
    "API_URL": "${API_URL}",
    "FALLBACK": "${MISSING_VAR:-default-value}"
  }
}
```

Supported syntax: `$VAR`, `${VAR}`, `${VAR:-default}`. As in the shell, `${VAR:-default}` uses the default when `VAR` is unset or set to an empty value. Variable names must be uppercase (letters, digits and underscores); a lowercase reference such as `$token` is left as literal text.

> **Security:** Project-level `.mcp.json` files are typically version controlled. Always use environment variable references for sensitive values.

## Setup Wizard

Run `/settings mcp` for interactive configuration with:

- Pre-configured templates for popular servers (Filesystem, GitHub, Brave Search, DuckDuckGo, You.com, Context7, DeepWiki, Playwright, etc.)
- Custom server setup for stdio, HTTP, and WebSocket
- Edit or delete existing servers
- **Ctrl+E** to open the config file in your system editor

## Troubleshooting

**stdio servers:**
- _Command not found_ — Verify the command is in your PATH. Nanocoder shows install hints for common tools (`npx`, `uvx`, `python`).
- _Permission denied_ — Check execute permissions on the command/script.

**Remote servers (HTTP/WebSocket):**
- _Connection failed_ — Verify the URL is accessible. Test with `curl` for HTTP servers.
- _Authentication errors_ — For HTTP or WebSocket, use `headers` with a Bearer token or API key. Use `https://` or `wss://` when sending credentials and ensure env vars are set.
- _Authentication required_ — The server uses OAuth. Run `/mcp login <server-name>` and finish the sign-in in your browser; `/mcp logout <server-name>` clears a bad token. See [OAuth login for remote servers](#oauth-login-for-remote-servers).
- _Browser did not open_ — Copy the URL printed by `/mcp login` into any browser on the same machine; the redirect goes to `127.0.0.1`, so the browser must run where Nanocoder runs (use SSH port forwarding otherwise).

**General:**
- _Transport type mismatch_ — Ensure `transport` matches your server (`stdio` for local commands, `http`/`websocket` for remote URLs).
- _Environment variables_ - Ensure all `$VAR` references resolve. Unset variables without a default resolve to empty strings (with an error in the log), a `${VAR:-default}` reference uses its default when `VAR` is unset or empty, and lowercase names are not substituted at all.

For more servers and community configurations, see the [MCP servers repository](https://github.com/modelcontextprotocol/servers).
