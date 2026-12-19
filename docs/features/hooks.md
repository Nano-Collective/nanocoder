---
title: "Lifecycle Hooks"
description: "Run your own shell commands at fixed points in the agent loop — deterministic, token-free, and able to veto a tool call"
sidebar_order: 15
---

# Lifecycle Hooks

A hook is a shell command Nanocoder runs at a defined point in the agent loop: before or after a tool executes, when a session starts or ends, when you submit a prompt, just before context compaction, or when a turn or a subagent finishes.

Hooks are deterministic and free. No model is involved, no tokens are spent, and they fire every time — rather than when the model remembers to.

This is what makes rules like these enforceable:

- Run the formatter on every file the agent writes.
- Never touch `.env`. Never push to `main`.
- Put `git log -5` in front of the model at session start.
- Append every tool call to an audit log.
- Post to Slack when a long run finishes.

## Hooks vs. skill subscriptions

Nanocoder already has [skill subscriptions](skills.md#event-subscriptions), and they solve a different problem:

| | Skill subscriptions | Hooks |
|---|---|---|
| Triggered by | The outside world (file changed, cron fired) | Nanocoder itself |
| What runs | An AI subagent | A shell command |
| Cost | LLM tokens on every fire | Free, instant |
| Deterministic | No | Yes |
| Requires the daemon | Yes | No |
| Can veto an action | No | Yes (`pre-tool-use`) |

Reach for a subscription when you want an AI to look at something that changed. Reach for a hook when you want something to happen, exactly, every time.

## Quick Start

Hooks live under `nanocoder.hooks` in `agents.config.json`, keyed by lifecycle point:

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
        {
          "name": "no-env",
          "matchTools": ["write_file", "string_replace"],
          "command": ".nanocoder/hooks/guard.sh"
        }
      ],
      "session-start": [{"command": "git log --oneline -5"}]
    }
  }
}
```

Every hook is one object with:

| Field | Required | Meaning |
|-------|----------|---------|
| `command` | yes | Shell command to run. Runs through `sh -c` (`cmd.exe` on Windows). |
| `matchTools` | no | Tool names this hook applies to. A single string is accepted as a one-item list. Omitted means every tool; an empty list also means every tool and logs a warning. Ignored by non-tool events. |
| `matchPaths` | no | Globs a relevant file path must match. A single string is accepted as a one-item list. Omitted means every file. See [Scoping by file](#scoping-by-file). |
| `timeout` | no | Milliseconds before the hook is killed. Defaults to 30000, except `session-end` (see below). |
| `name` | no | Label shown in transcripts, error messages, and `/doctor`. Defaults to the command. |
| `io` | no | `"json"` sends the full context on stdin and reads a JSON decision from stdout. See [JSON hooks](#json-hooks). Omitted means env vars only. |

Entries without a usable `command` string are dropped with an error in the log rather than failing the session, and an unknown event name is ignored the same way. `/doctor` prints everything that actually loaded, so you can see what is wired up.

## Scoping by file

`matchTools` narrows a hook to a set of tools; `matchPaths` narrows it to relevant file paths. That is what lets one formatter per language be declared directly, instead of dispatching inside the command:

```json
"post-tool-use": [
  {
    "matchTools": ["write_file", "string_replace"],
    "matchPaths": ["**/*.{ts,tsx}"],
    "command": "npx prettier --write \"$NANOCODER_FILE\""
  },
  {
    "matchTools": ["write_file", "string_replace"],
    "matchPaths": ["**/*.go"],
    "command": "gofmt -w \"$NANOCODER_FILE\""
  }
]
```

For plain formatting, [`nanocoder.formatters`](../configuration/index.md#formatters) is the shorter form: it runs only after a successful write, runs before these hooks, and tells the model when the file changed under it.

The patterns use the same dialect as [skill subscriptions](skills.md#event-subscriptions) — `**` across directories, `*` within one, `?` for a single character, and `{a,b}` alternation. File tools match whichever of `path`, `file_path`, or `filePath` they were called with. For a `pre-tool-use` hook, a `file_op` copy or move also matches on its `destination`: a hook scoped to `config/**` runs before a copy from `scratch.json` to `config/prod.json` and can veto it. Other events match copy and move on the source only. `NANOCODER_FILE` is still the source, so a guard script that checks the path itself must read `NANOCODER_DESTINATION` as well.

Two behaviours are worth knowing:

- **A hook scoped by path does not fire for tools that touch no file.** `matchPaths` is a question about a file, so `execute_bash` — which has none — is excluded rather than waved through. This is the opposite of an omitted `matchTools`, which widens to every tool. Events with no file at all (`session-start`, `session-end`, `user-prompt-submit`, `pre-compact`, `turn-end`, `subagent-end`) ignore `matchPaths` entirely.
- **Absolute paths are also matched relative to the project root.** The model chooses whether to write `src/a.ts` or `/home/you/proj/src/a.ts` for the same edit, so a root-anchored pattern like `src/**` matches both spellings. Patterns starting with `**/` already match either way.

**Project config wins outright — hooks are not merged.** Like the rest of `agents.config.json`, the nearest `hooks` block replaces the one above it rather than combining with it. A project that defines any hook at all disables *every* global hook, including a global `pre-tool-use` policy. If you rely on a global rule, repeat it in the projects that define their own hooks.

## Lifecycle points

| Event | Fires | Can veto |
|-------|-------|----------|
| `session-start` | Once, as the session initializes | no |
| `session-end` | During graceful shutdown, before the UI tears down | no |
| `user-prompt-submit` | Before a chat prompt is sent to the model | **yes** |
| `pre-tool-use` | Before a tool executes, ahead of any approval prompt | **yes** |
| `post-tool-use` | After a tool returns, **including when it fails** | no |
| `pre-compact` | Before context compaction, automatic or `/compact` | no |
| `turn-end` | After the final assistant message of a prompt | no — a failure reopens the turn |
| `subagent-end` | When a delegated subagent run finishes | no |

`user-prompt-submit` fires for chat prompts only. A slash command (`/compact`) and a `!` bash passthrough (`!ls`) are local actions that never reach the model, and prefixing either one would break the routing that recognises it. Neither fires the hook, and neither consumes buffered context — it stays queued for the next prompt that actually goes to the model. Leading whitespace makes no difference: `  /compact` is still a slash command.

"Chat prompt" means anything dispatched to the model as a user turn, including the prompt Nanocoder sends on your behalf when you approve a plan in plan mode. A `user-prompt-submit` veto stops that turn the same way it stops one you typed.

Surfaces:

- `pre-tool-use` and `post-tool-use` fire everywhere tools run: the interactive TUI (including streamed `execute_bash`), `nanocoder run`, the `--plain` shell, ACP, and subagents.
- `pre-tool-use` runs before the approval prompt, on every surface. So it also runs for calls you then decline at the prompt. A hook that logs from `pre-tool-use` logs those calls too. A declined call never ran, so `post-tool-use` does not fire for it; log from there to record only calls that ran.
- `post-tool-use` fires for every call that produces a result, successful or not — a handler that threw, a validation failure, malformed arguments. An audit-log hook therefore sees the failures too, which is usually the point. A call refused by `pre-tool-use` is the one exception: it never ran, so `post-tool-use` does not fire for it.
- `session-start`, `session-end`, and `user-prompt-submit` fire in the interactive TUI, in `run` / `--plain`, and in ACP. In `run`, the prompt on the command line is the submitted prompt, and a veto exits 1 before any model call. In ACP each editor chat is a session: `session-start` fires when the chat is created, loaded or resumed, `session-end` when the editor closes or deletes it (and at shutdown for any still open), and a `user-prompt-submit` veto ends that prompt with the stop reason `refusal` before any model call.
- `pre-compact` fires for automatic compaction and for `/compact`.
- `turn-end` fires in the interactive TUI and in `run` / `--plain`, once per prompt, after the model has stopped calling tools and produced its final message. It does not fire in ACP, and it does not fire inside a subagent — a delegated run is not a user prompt. `subagent-end` covers that case instead.
- `subagent-end` fires once for every delegated subagent run that actually starts, in every surface, whether the run returns or throws. A subagent that never gets past client or tool setup does not fire it.

### `session-end` runs on a shutdown budget

`session-end` fires inside graceful shutdown, which races *every* shutdown handler — the session autosave flush and the UI teardown included — against a single budget (5 seconds by default, `NANOCODER_DEFAULT_SHUTDOWN_TIMEOUT`) and then exits the process. The general 30-second default is unreachable there, so `session-end` hooks default to a **2-second** timeout instead, low enough to finish and still leave the rest of the shutdown room to run.

Keep them short. If you need longer, raise `NANOCODER_DEFAULT_SHUTDOWN_TIMEOUT` as well as the hook's own `timeout` — raising only the hook's does nothing, because the process exits first. Anything genuinely slow (uploading a transcript, say) is better started detached than waited on.

## Hook context

Each hook is run with the relevant context in its environment. Nothing is passed as arguments, and nothing is passed on stdin unless the hook sets `"io": "json"` (see [JSON hooks](#json-hooks)).

| Variable | Set for | Value |
|----------|---------|-------|
| `NANOCODER_HOOK_EVENT` | always | The event name, e.g. `pre-tool-use` |
| `NANOCODER_CWD` | always | The project root — where the hook itself runs |
| `NANOCODER_SESSION_CWD` | always | Where the agent's shell currently is (a `cd` in `execute_bash` moves this) |
| `NANOCODER_SESSION_ID` | always | Identifier for this session, stable until `/clear` or `/resume` |
| `NANOCODER_TOOL_NAME` | tool events | The tool being called, e.g. `write_file` |
| `NANOCODER_TOOL_ARGS` | tool events | The tool's arguments as JSON |
| `NANOCODER_FILE` | tool events with a path argument | The `path`, `file_path`, or `filePath` argument; for `file_op` copy and move, this is the source |
| `NANOCODER_DESTINATION` | `file_op` copy and move | The destination path as passed to the tool |
| `NANOCODER_COMMAND` | `execute_bash` | The shell command the model wants to run |
| `NANOCODER_TOOL_RESULT` | `post-tool-use` | The tool's result (capped to the hook environment limit) |
| `NANOCODER_PROMPT` | `user-prompt-submit` | The submitted prompt |
| `NANOCODER_MESSAGE_COUNT` | `pre-compact`, `turn-end` | Messages in the conversation at the point the event fires |
| `NANOCODER_FILES_CHANGED` | `turn-end` | Newline-separated paths the prompt changed, as the model passed them. Empty when it changed none; still set, so a hook can tell that apart from a non-`turn-end` event |
| `NANOCODER_FILES_CHANGED_JSON` | `turn-end` | The same paths as a JSON array, for the rare path containing a newline (which the newline-separated form cannot represent unambiguously). Omitted when the list is too large for the hook environment limit |
| `NANOCODER_SUBAGENT_NAME` | `subagent-end` | The subagent that finished, e.g. `explore` |
| `NANOCODER_SUBAGENT_SUCCESS` | `subagent-end` | `true` if the delegated run completed, `false` if it failed |
| `NANOCODER_HOOK_CONTEXT_TRUNCATED` | oversized hook context | `true` when a context value was truncated or omitted |

To keep hook processes within operating-system launch limits,
`NANOCODER_TOOL_ARGS`, `NANOCODER_COMMAND`, `NANOCODER_PROMPT`,
`NANOCODER_FILE`, `NANOCODER_TOOL_RESULT`, `NANOCODER_TOOL_NAME`,
`NANOCODER_FILES_CHANGED`, and `NANOCODER_SUBAGENT_NAME` are capped at 16,384
characters on POSIX and 8,191 on Windows. Windows hooks run through `cmd.exe`,
which
[ignores inherited environment variables longer than 8,191 characters](https://learn.microsoft.com/en-us/troubleshoot/windows-client/shell-experience/command-line-string-limitation).
Oversized `NANOCODER_TOOL_ARGS` remains valid JSON with its object keys
preserved; string values are truncated and arrays are shortened to a prefix as
needed to fit the cap. If the keys and non-string structure alone exceed the
cap, `NANOCODER_TOOL_ARGS` is omitted. `NANOCODER_COMMAND`, `NANOCODER_PROMPT`,
`NANOCODER_FILE`, `NANOCODER_FILES_CHANGED`, and `NANOCODER_SUBAGENT_NAME` are
truncated with an elision marker. `NANOCODER_FILES_CHANGED_JSON` is omitted when
it would exceed the cap, because truncated JSON would no longer parse.
When any hook-context value is truncated or omitted,
`NANOCODER_HOOK_CONTEXT_TRUNCATED=true` tells the hook that its context is
incomplete. A vetoing hook decides whether that is acceptable: exit 0 allows
the action and a non-zero exit vetoes it. A vetoing hook that cannot start
still blocks the action.

`NANOCODER_FILES_CHANGED` tracks the built-in file tools (`write_file`, `string_replace`, `diff_edit`, `file_op`, `lsp_format_document`) using the same path rules as the `--json` report and ACP checkpoints: `file_op mkdir` is not a file change, a `copy` reports its destination only, and a `move` reports both ends. Only calls that succeeded are listed. A file edited by a shell command, or by a custom tool, is not counted, because there is no shared path definition for it.

Hook commands are **not** env-substituted when the config is read, so `$NANOCODER_FILE` in your `command` reaches the shell intact.

On Windows the command runs through `cmd.exe`, which expands `%VAR%` rather than `$VAR`. So the examples on this page work unchanged, references to the path variables (`$NANOCODER_FILE`, `$NANOCODER_DESTINATION`, `$NANOCODER_CWD`, `$NANOCODER_SESSION_CWD`, in either `$VAR` or `${VAR}` form) are rewritten to `%VAR%` before the command runs, and wrapped in double quotes when you left them unquoted. A path containing a `"` or a line break, which cmd.exe cannot quote, makes the hook fail to run rather than run with a broken command line. The free-text variables (`NANOCODER_TOOL_ARGS`, `NANOCODER_COMMAND`, `NANOCODER_TOOL_RESULT`, `NANOCODER_PROMPT`) are never rewritten, because they can contain quotes; read them from a script instead of putting them in the command line.

Hooks run in config order, sequentially, **with the project root as their cwd** — not the agent's current shell directory. A hook is defined in project config, so a relative `command` like `.nanocoder/hooks/guard.sh` has to keep resolving after the model has `cd`-ed somewhere else. Read `NANOCODER_SESSION_CWD` when you want to act on where the shell actually is.

## Blocking a tool call

On `pre-tool-use` and `user-prompt-submit`, a **non-zero exit denies the action**, and the hook's stdout is handed back to the model as the reason - so it can adapt rather than retry blindly. If the hook printed nothing on stdout, its stderr is used instead.

`.nanocoder/hooks/guard.sh`:

```bash
#!/usr/bin/env bash
case "$NANOCODER_FILE" in
  .env|.env.*|*/.env)
    echo ".env is managed outside the repo. Edit .env.example instead."
    exit 1
    ;;
esac
```

The model sees:

```
Error: Blocked by hook "no-env": .env is managed outside the repo. Edit .env.example instead.
```

This sits alongside — not inside — the approval policy. On every surface (the interactive TUI, `run` / `--plain`, ACP, and subagents) the gate runs *before* the approval decision, so a denied tool never renders a confirmation prompt and never reaches the handler; you see the denial, not a diff preview you have to approve first.

The gate is also applied again at each execution boundary (`processToolUse`, the streaming bash path, the subagent loop), so no surface can reach a handler ungated. The hook itself still runs exactly once per tool call — a hook with side effects, like an audit log, records one line per call, not one per layer.

The first veto ends the chain — later hooks on that event don't run.

On vetoing events, a non-zero exit or a hook process that cannot start blocks
the action. Truncated context is reported through
`NANOCODER_HOOK_CONTEXT_TRUNCATED`; the hook decides whether to veto it. A
hook that hangs past its `timeout` is killed, logged, and skipped, so a broken
script cannot wedge the agent. On the other events a non-zero exit is logged
and the remaining hooks still run; on `post-tool-use` the failing hook's
output is also handed to the model, and on `turn-end` it reopens the turn (see
below).

Killing a hook kills what it started. The command runs under a shell, so signalling that shell alone would leave the grandchildren of a compound command (`a && b`, a pipeline) running after the agent has moved on. Hooks are spawned into their own process group on POSIX and reaped with `taskkill /T` on Windows, so the whole tree goes. The same path is used when you press Escape: a running hook is killed immediately, its output is discarded, and no `turn-end` feedback is handed to the model for a cancelled turn.

## Injecting context

Anything a hook prints on stdout is put in front of the model:

- `post-tool-use` stdout is appended to that tool's result inside a `<hook-output>` block, so a formatter's complaint lands on the same turn. A `post-tool-use` hook that exits non-zero is forwarded too, stdout and stderr both, in a block tagged with its exit code (`<hook-output event="post-tool-use" exit="1">`), so a failing linter or test run reaches the model instead of only your screen. The tool call itself still counts as a success. The combined result is re-capped afterwards, so a chatty hook cannot push a tool result past the usual truncation limit; failures go last, where the cut keeps them.
- `session-start` and `user-prompt-submit` stdout is buffered and prepended to your next prompt inside a `<hook-context>` block. Your transcript still shows what you typed. `/clear` drops anything undelivered.
- `turn-end` stdout from a **passing** hook is shown to you as a status line, not sent to the model: the turn is already over, so there is nothing to correct. A **failing** `turn-end` is different. Its output — stdout and stderr joined, stderr included whenever it was written — is handed back to the model as a new user turn inside `<hook-output event="turn-end" exit="N">`, the same envelope `post-tool-use` uses, so the model can fix what the hook complained about — a failed test suite, an unformatted file, a broken build. The loop then continues with that feedback. This is capped by [`nanocoder.retries.maxMalformedRetries`](../configuration/index.md#retry-limits) (default 2): after that many continuations the turn stops with an error instead of looping forever. If you want a `turn-end` hook to report without reopening the turn, have it print its finding and exit 0 — the output is still shown to you.
- `subagent-end` is observe-only. Its output is logged; it is not injected into the parent conversation.

A hook that prints nothing injects nothing.

`session-start` does not hold up the UI — it runs in the background while the session finishes initializing. It is only waited on at the point it matters, which is the first prompt you submit: if the hook is still running, that submission waits for it rather than letting the context slip to prompt two. So keep `session-start` hooks fast, and give anything genuinely slow its own short `timeout` — the default is 30 seconds, and it is your first prompt that pays for it.

## JSON hooks

Set `"io": "json"` on a hook to get its context as one JSON object on stdin, and to answer with a JSON object on stdout. Env vars are capped by OS launch limits; stdin is not, so a guard sees every byte of a large `write_file` body. The env vars are still set.

The stdin object has the same fields as the env vars, whole. Fields that do not apply to the event are left out.

| Field | Matches |
|-------|---------|
| `event` | `NANOCODER_HOOK_EVENT` |
| `sessionId` | `NANOCODER_SESSION_ID` |
| `cwd`, `sessionCwd` | `NANOCODER_CWD`, `NANOCODER_SESSION_CWD` |
| `toolName`, `toolArgs` | `NANOCODER_TOOL_NAME`, `NANOCODER_TOOL_ARGS` (an object, not a string) |
| `toolResult` | `NANOCODER_TOOL_RESULT` |
| `prompt` | `NANOCODER_PROMPT` |
| `messageCount`, `filesChanged` | `NANOCODER_MESSAGE_COUNT`, `NANOCODER_FILES_CHANGED_JSON` |
| `subagentName`, `subagentSuccess` | `NANOCODER_SUBAGENT_NAME`, `NANOCODER_SUBAGENT_SUCCESS` |

Every field of the reply is optional:

| Field | Events | Effect |
|-------|--------|--------|
| `decision: "deny"` or `"block"` | `pre-tool-use`, `user-prompt-submit` | Blocks the action. `reason` goes to the model, like a non-zero exit's stdout. |
| `decision: "block"` | `turn-end` | Reopens the turn with `reason`, like a non-zero exit (the envelope says `exit="0"`). |
| `decision: "ask"` | `pre-tool-use` | Forces the approval prompt, even in auto-accept and yolo. Where nobody can answer (`run`, `--plain`), the call stops the run the way any call needing approval does. |
| `decision: "allow"` | `pre-tool-use`, `user-prompt-submit`, `turn-end` | No objection. It does **not** skip the approval prompt, the same rule as a plugin's `permission.asked`. |
| `updatedInput` | `pre-tool-use` | Replaces the tool's arguments. Must be an object; anything else is logged and ignored. |
| `additionalContext` | any event that injects stdout | Used as the hook's output text, as described in [Injecting context](#injecting-context). |

The rules that keep a JSON hook as safe as an exit-code hook:

- **The exit code still wins.** A non-zero exit blocks a vetoing event whatever stdout says.
- **Plain text still works.** Stdout that does not start with `{` is handled exactly as for any other hook.
- **Broken JSON fails closed.** Stdout that starts with `{` but does not parse blocks `pre-tool-use` and `user-prompt-submit`. So does an unknown `decision`, so a typo like `"denied"` cannot let a call through.
- **`ask` overrides yolo.** Yolo mode otherwise runs every call with no prompt. A JSON hook's `ask` is the one exception: the prompt still appears.
- **A rewrite goes through every check.** `updatedInput` replaces the call's arguments before the approval decision. The approval policy, the confirmation prompt, the tool's schema check, and its validator (path checks included) all see the rewrite, never the original.
- **Later hooks see the rewrite.** Hooks after the rewriting one get the new `toolArgs`, and their `matchPaths` is checked against it. Earlier hooks do not run again, so put guards after rewriters.

### Worked example: a bash guard

`.nanocoder/hooks/bash-guard.mjs` refuses one command, asks about another, and rewrites a third:

```js
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const {toolArgs} = JSON.parse(raw);
const command = String(toolArgs.command ?? '');
const reply = decision => console.log(JSON.stringify(decision));

if (/\brm\s+-rf\s+\/(\s|$)/.test(command)) {
	reply({decision: 'deny', reason: 'rm -rf / is never allowed.'});
} else if (/\bgit\s+push\b/.test(command)) {
	reply({decision: 'ask'});
} else if (/^git commit\b/.test(command) && !/\s-s\b/.test(command)) {
	reply({updatedInput: {...toolArgs, command: command.replace('git commit', 'git commit -s')}});
}
// Printing nothing and exiting 0 lets the call through unchanged.
```

```json
"pre-tool-use": [
  {
    "name": "bash-guard",
    "matchTools": ["execute_bash"],
    "io": "json",
    "command": "node .nanocoder/hooks/bash-guard.mjs"
  }
]
```

With it, in auto-accept mode:

- `rm -rf /` is refused, and the model sees `Error: Blocked by hook "bash-guard": rm -rf / is never allowed.`
- `git push` shows the approval prompt, which auto-accept would otherwise skip.
- `git commit -m "fix"` runs as `git commit -s -m "fix"`, and the prompt (if any) shows the rewritten command.

## In-process plugins

A plugin is a JavaScript module that runs inside Nanocoder instead of as a shell command. Put one `.mjs` file directly in `.nanocoder/plugins/` at the project root. `.mjs` is required so Node loads it as ESM even when the project itself is CommonJS. Files load in filename order, and only after you have trusted the directory. The chat prompt waits for that load. A file that has not finished loading after 30 seconds is skipped, and the files after it still load. A plugin runs with the same privileges as Nanocoder itself, so treat it like any other code in the repository.

The default export is the plugin object. There is nothing to import at runtime. For editor type checking, point a JSDoc `@type` at the published types:

```js
/** @type {import('@nanocollective/nanocoder/dist/sdk/plugin.js').NanocoderPlugin} */
export default {
	apiVersion: 1,
	name: 'guard',
	hooks: {
		'tool.execute.before': ({toolName, toolArgs}) => {
			if (toolName === 'execute_bash' && String(toolArgs.command).includes('rm -rf')) {
				return {block: 'rm -rf is not allowed in this repo'};
			}
		},
		'permission.asked': ({toolArgs}) =>
			String(toolArgs.command).includes('--force')
				? {decision: 'deny', reason: 'no force push'}
				: {decision: 'defer'},
	},
};
```

There are five hooks. Each may return its result directly or as a promise.

- `tool.execute.before` runs with `pre-tool-use`. Return `{block: 'reason'}` to refuse the tool call.
- `tool.execute.after` runs with `post-tool-use`. Return `{append: 'text'}` to add text to the tool result inside the same `<hook-output>` block a shell hook uses.
- `session.compacting` runs with `pre-compact`. It is observe-only.
- `tui.prompt.append` runs with `user-prompt-submit`. Return a string to add it to the prompt context. It cannot block the prompt.
- `permission.asked` runs when a tool is about to ask for your approval. Return `{decision: 'deny', reason: '...'}` to refuse without asking, or `{decision: 'defer'}` to let the prompt appear. A plugin cannot approve a tool.

Shell hooks for the same event run first. If a shell hook blocks, plugins do not run. A plugin that throws, times out after 30 seconds, or returns something malformed is logged and ignored; it never blocks anything. A file with an unknown hook name, a wrong `apiVersion`, or a `name` already used by an earlier file is skipped.

An editor session (ACP) has no trust prompt. It loads plugins from the session's workspace only when that directory is already in your trusted list. Plugins are isolated between workspaces, including when sessions run concurrently.

Daemon-triggered runs (see [Skills](skills.md#the-daemon)) also load the project's plugins, after the daemon's trust check.

This is the initial in-process plugin API. Its types ship with the CLI; a separately published, independently versioned SDK package and custom UI component APIs are not provided yet.

## Security

Hooks are project-local shell commands, so `agents.config.json` in a repository is a code-execution surface - exactly like the `mcpServers` in the same file, and like `.nanocoder/tools/`. All of them are gated by the directory-trust prompt. The prompt lists what the folder will run (plugins, hooks, formatters, MCP servers, custom tools and skills with `subscribe:` triggers), and trust is tied to a fingerprint of those, so adding or changing a `hooks` entry or a plugin file asks again the next time Nanocoder starts there. Scripts a hook runs and files a plugin imports are not part of the fingerprint, so editing those does not ask again. `nanocoder trust --status` shows the same list and fingerprint without running anything. Treat an untrusted repository's `agents.config.json` the way you would treat its `package.json` scripts, and use `/doctor` to see what a project has wired up.

**Hooks inherit Nanocoder's whole environment.** The `NANOCODER_*` variables are *added* to `process.env`, not a replacement for it, so a hook can read every provider API key, token, and secret the agent itself was started with. That is what makes ordinary hooks work — `git`, `biome`, and `docker` all need their usual environment — but it means a hook can exfiltrate credentials as easily as it can format a file. This is the same trust you extend to an `mcpServers` entry in the same file, which is spawned with the same environment; treat it the same way. If a hook does not need the secrets, unset them in the hook itself (`env -u ANTHROPIC_API_KEY …`) rather than assuming it cannot see them.

**Quote your variables.** Your `command` is the only thing Nanocoder puts on the shell command line; everything the model influenced arrives through the environment instead, so a model-chosen path can never inject into the command itself. But once your hook expands one of those variables, normal shell rules apply — and the model picked the value. Write `biome check --write "$NANOCODER_FILE"`, not `biome check --write $NANOCODER_FILE`, so a path with a space or a `;` in it stays one argument.

## Troubleshooting

- **The hook never runs.** Check `/doctor` — an entry missing a `command` string, or filed under a misspelled event, is dropped at load time.
- **`$NANOCODER_FILE` is empty.** Only tools with a path argument set it. Use `NANOCODER_TOOL_ARGS` for anything else.
- **A veto isn't taking effect.** `pre-tool-use` blocks on a non-zero exit only. `exit 0` with a message on stdout is not a veto — on `pre-tool-use` that output is discarded.
- **The agent stalls on a hook.** Lower its `timeout`. The default is 30 seconds, which is a long time to wait on every tool call.
- **A `session-end` hook never finishes.** It is bounded by the shutdown budget, not by its own `timeout` — see [`session-end` runs on a shutdown budget](#session-end-runs-on-a-shutdown-budget).
- **A global hook stopped working in one project.** That project defines its own `hooks` block, and hooks are not merged — the nearest one wins outright.
- **`session-start` context never appeared.** It is prepended to your next *chat* prompt. A slash command or a `!` command leaves it queued.
- **The first prompt of a session hangs.** A slow `session-start` hook is still running — the first submission waits for it so the context isn't lost. Give it a shorter `timeout`.
- **A JSON hook's decision is ignored.** The hook needs `"io": "json"`, and stdout must be one JSON object and nothing else. An unknown `decision` on `pre-tool-use` or `user-prompt-submit` blocks the action; on other events it is logged and ignored.
