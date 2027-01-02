# @nanocollective/nanocoder

# 1.34.0

- Set the terminal window or tab title while the interactive TUI runs (`nanocoder: my-app (approval)`) and restore the previous title on exit, so a session waiting for approval is visible from the tab bar. Disable it with `--no-title`, `NANOCODER_TERMINAL_TITLE=0`, or `nanocoder.terminalTitle: false`. Thanks to @Vishesh-Verma-07. Closes #2634.
- The tool approval prompt has two new answers. "No, and tell the agent what to do instead" sends a short note back to the model as the declined call's result, and the turn carries on so it can change course instead of stopping. "Yes, and don't ask again this session" approves an exact `execute_bash` command, a file tool inside one folder, or another tool, for the rest of the conversation. Session approvals are never offered or applied for prompts raised by external content, deletes and overwrites, changes outside the project, or plan mode; `/status` lists them, `/approvals` lists them numbered and revokes one or all, and `/clear`, `/resume` and `/fork` forget them. ACP clients get the same session approval as an `allow_always` option. Closes #2714.
- Added a `today` range to `/stats` (`/stats today` or ←/→ in the card) showing session, prompt, token, cost, and provider/model totals since local midnight across sessions. Seven days remains the default, a quiet day shows the empty state, and the single-day view omits the cumulative trend chart. Closes #2854.
- Add `/tasks rename <number> <title>` to change a task's title. The task keeps its ID, position and status. Thanks to @VanshajPoonia. Closes #2850.

- Custom commands can now use `{{date}}` (local date as YYYY-MM-DD), `{{branch}}` (the session folder's git branch, empty outside a repository or on a detached HEAD) and `{{project}}` (the project folder's name). A parameter a command declares with the same name still takes priority. Closes #2574.
- `git_log` now reports Git errors for invalid search patterns and revisions. Only successful searches with no matches return “No commits found”.
- Notifications have a new `method` option: `terminal` sends OSC 9, 777 or 99 escape sequences that reach your own desktop over SSH, `command` runs a shell command of your choice, and the default `auto` switches to `terminal` inside SSH sessions. Closes #2627.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.33.0

- ACP sessions now fire the `session-start`, `user-prompt-submit` and `session-end` lifecycle hooks, as the TUI and `run` / `--plain` already do. Each editor chat is a session. `session-start` output reaches that chat's first prompt in a `<hook-context>` block. A `user-prompt-submit` hook that exits non-zero blocks the prompt before any model call and shows its reason. `session-end` runs when the chat is closed or deleted, and at shutdown for any chats still open.
- Add `_nanocoder/models/list` so an ACP client can show the provider and model choice before opening a session, and let `session/new` start on a provider and model given in `_meta["nanocoder/startWith"]`.
- Allow a trusted ACP client to append a provider preset to user settings through `_nanocoder/providers/add`. Hosted presets use environment references.
- feat: add a reasoning effort option to ACP sessions for every provider whose model reasons, with a `supportsReasoningEffort` provider switch for local models
- An ACP session in a different project than the one `nanocoder --acp` started in now gets that project's custom tools, custom commands, skills and the MCP servers of its `.mcp.json`, instead of the launch folder's. They are set up when the first session opens in that folder, shared by its sessions, and disconnected when the agent exits. An MCP server that is slow to answer holds up the first session for at most 10 seconds. Sessions in the launch folder are unchanged. Subagents from a skill bundle also stay registered when sessions in different folders run subagents, instead of being dropped each time the folder changes.
- ACP sessions now read the project `agents.config.json` of their own folder. A session whose `cwd` is a different project than the one `nanocoder --acp` started in gets that project's `alwaysAllow`, `disabledTools`, lifecycle hooks, formatters, `sandbox`, `firewall`, `autoCommit`, auto-compact and retry settings, `systemPrompt`, tune and provider list. Before, every session used the launch folder's settings while its tools, prompt and `AGENTS.md` followed its own folder. A session in the launch folder is unchanged.
- Add a GMI Cloud preset to the provider setup wizard, with automatic model discovery and a guide for manual configuration.
- feat: add a first-class provider template for PopNow, an OpenAI-compatible gateway, to the `/settings providers` wizard
- Added a first-class provider template for Runcrate, a cloud that serves open models on an OpenAI-compatible API, to the `/settings providers` wizard. Selecting it fills in the base URL (`https://api.runcrate.ai/v1`) so only an API key and a model name (for example `deepseek-ai/DeepSeek-V4.1-Flash`) are needed.
- Added a `/whoami` command that shows the active provider, model, base URL, and API key. The key is masked so only its first 3 and last 4 characters show (shorter keys are fully hidden), which makes it safe to screenshot when debugging a failing provider setup. Providers that sign in with OAuth (ChatGPT, GitHub Copilot) show the login method instead. Closes #937.
- Add AI! watch comments (Aider-style). Drop `AI!` (do this) or `AI?` (answer this) at the end of a code comment, and when the daemon is watching files, nanocoder triggers the subscribed skill's subagent to resolve it. A skill opts in with a `file.ai-comment` subscription, and the daemon only reads changed files for markers when one exists. Markers are matched in exact case in code comments (`//`, `#`, `--`, `/* */`, `{/* */}`, `<!-- -->`, and ` * ` lines), prose files such as Markdown are skipped, and a bare "AI" is not a marker. Only new markers fire: markers already in the tree at startup are recorded first, and a marker whose line moved is not new. Several markers run one after another, and one that an earlier run already resolved is skipped. This gives universal editor support (VS Code, Vim, IntelliJ, etc.) without an IDE plugin.
- `execute_bash` can now start long-running processes with `run_in_background: true`. It returns a job id and the first second of output instead of blocking, and two new tools work with that id: `bash_output` returns only the output produced since the previous read, and `kill_bash` stops the job's process group. Background jobs share the normal approval and sandbox path, are capped by the existing output collector, and are stopped by `kill_bash`, when their session closes, or when Nanocoder exits. Closes #1974.
- Add `nanocoder run --json-schema` to validate final answers against a JSON Schema, retry invalid output, and emit the validated document for scripts.
- Add per-run `--allowed-tools` and `--disallowed-tools` flags so one `run` (or TUI session) can narrow which built-in, custom, skill and MCP tools are offered, without editing `disabledTools`. Deny wins over allow, `*` matches a family of tool names, and a subagent's `tools` / `disallowedTools` frontmatter uses the same matching. An unknown name fails the run with the valid tool list, and the active filter appears in `/status`, the boot summary and the `--json` report. The flags only filter availability; they do not auto-approve tool calls. Closes #2274.
- Added `/btw <question>` for quick side questions that do not enter conversation history. The question runs as a separate tool-free request against the current conversation snapshot, shows the answer in a dismissible panel, can be cancelled with Escape without affecting the main turn, and still records usage for `/usage` and lifetime stats. Closes #2279.
- Add a CloudGPU template to the provider setup wizard.
- Auto-compact now tries a cheap first tier before summarising: tool-result bodies older than the last 6 model turns are replaced with a one-line stub (`[result cleared: read_file src/a.ts, 4210 chars; re-run to see it again]`), keeping every tool call, its id and the conversation text. When that brings usage well under the threshold, no LLM summary is made. Errors, `ask_user` answers, plan and task artifacts and short results are never cleared, and a cleared read is forgotten by the read tracker so reading the file again returns its contents. `/compact --preview` shows what clearing alone would save. Turn it off with `autoCompact.clearToolResults: false`.
- Added completion evidence. Set `nanocoder.verify.required` to commands such as `["pnpm test"]`, or to `"auto"` to use the `test`, `typecheck` and `lint` scripts in `package.json`, and a turn that edited files is no longer accepted as finished until each command has run through `execute_bash` and exited 0 after the last edit. If the model tries to finish without that, it is sent back to run them (at most twice per task). A passing run followed by another edit has to be repeated, a failed run never counts, and a pipe, `;` or `||` that could hide the real exit code does not count. The final response ends with a `Verification:` line listing each command and its exit code. Works in the interactive UI, `nanocoder run`, and the VS Code extension. Off by default. Closes #1583.
- Support `k/K` and `m/M` suffixes, including fractional suffixed values, for context-limit overrides while preserving the existing rounding behavior for bare positive decimal values. Reject malformed and unsafe context limits consistently across CLI, slash-command, inline-override, and environment-variable paths.
- Implemented context-visibility firewall (issue #1573) to prevent blind edits. The agent now tracks exactly which lines of code it has read and mechanically blocks edits to lines it hasn't observed. This prevents small local models from making destructive edits based on hallucinated knowledge or file summaries.

  **Key features:**
  - Line-level visibility tracking: Records precise line ranges read via `read_file` and `search_file_contents`
  - Edit validation: `string_replace` and `diff_edit` validate target lines are visible before allowing edits
  - Overwrite protection: `write_file` requires reading entire file before overwriting existing files
  - Compaction safety: Visibility receipts are invalidated after context compaction
  - Subagent isolation: Each subagent maintains separate visibility state
  - External change detection: Tracks mtime/size to detect file modifications, so `string_replace`, `diff_edit` and `write_file` refuse a file that changed on disk after it was read
  - Edits keep what was read: after the agent's own `string_replace` or `diff_edit`, the lines it had read are carried forward (moved by the edit's change in line count) and the written lines count as seen, so a second edit does not need a re-read
  - CRLF normalization: Consistent line counting across Windows and Unix line endings

  **Technical changes:**
  - Extended `source/tools/runtime/read-tracker.ts` with visibility receipt system (line ranges, mtime/size tracking, generation-based invalidation, CRLF normalization)
  - Updated `read-file.tsx` to record visibility for all returned content (full files, ranges, previews)
  - Updated `search-file-contents.tsx` to record visibility for match lines and context (fixed path resolution to use search cwd)
  - Enhanced `string-replace.tsx` validator with line-level checks before edits
  - Enhanced `diff-edit.tsx` validator with line-level checks for all SEARCH blocks
  - Enhanced `write-file.tsx` validator to require full-file reads before overwrites
  - Integrated with `auto-compact.ts` to clear receipts on compression
  - Added comprehensive test coverage (32 test cases including CRLF handling)
  - Removed unused contentHash parameter and _simpleHash function (mtime/size detection is sufficient)
- In the chat, Ctrl+C no longer ends the session on the first press. While a response is running it cancels it, including while a tool approval or a question is waiting; with text in the prompt it clears the text (attachments stay), and Ctrl+Z brings it back; in reverse history search it cancels the search. Otherwise it shows `Press Ctrl+C again to exit`, and only a second press within 2 seconds exits; any other key in between starts over. If a cancel is already under way, the next Ctrl+C goes straight to the exit hint, so a response that won't stop can't trap you. While watching a subagent (Ctrl+S), Ctrl+C cancels the running turn and returns to the chat. To exit straight away, press Ctrl+D in an empty prompt with no attachments (new) or use `/exit`. `nanocoder run` and the directory trust prompt still exit on the first Ctrl+C. Thanks to @sszxt. Closes #2408.
- `/review deep` runs three specialist finders (bugs, standards and API misuse, intent and spec) over the pinned revision, deduplicates matching citations, then verifies survivors with the same independent verifier, citation rules, tool budgets, and activity trace as `/review`. Part of #1287.
- Detect local model servers and provider API key references during first-run setup. Setup filters known embedding and reranking models and Ollama cloud models, and marks detected keys as unverified. Closes #2278.
- Support `@` directory mentions in prompts and autocomplete. Autocomplete suggestions now include directories with a trailing `/`, and mentioning a directory attaches a compact tree listing bounded by depth and entry limits while respecting `.gitignore` and `.nanocoderignore`.
- VS Code: a pending changes card above the chat input lists the edits waiting for your decision.
- While text from outside your project is in the model's view, calls that can change files or reach the network now ask for confirmation in auto-accept and architect, and the prompt names what was read. It is on by default; set `nanocoder.untrustedContent.escalate` to `false` in `agents.config.json` to opt out. Escalation covers file writes, `fetch_url` / `web_search` / `browser`, MCP tools and `agent` delegation; asking the user a question, the task list and the plan tools are not escalated, because they do not change the workspace. A subagent inherits the mark from its parent and marks its own answer when it read outside text, so delegation closes both directions. An escalated write approved in architect is still added to the turn's checkpoint. `yolo`, normal mode and runs with nobody to answer (`nanocoder run`, swarm workers, the daemon) are unchanged. The mark is pinned for the run, so auto-compaction cannot hand a later write the mode's waiver back mid-turn.
- Tool results that came from outside your project — `fetch_url`, `web_search`, `browser` and every MCP tool — now reach the model inside an `<external_content source="..." url="...">` frame, and the system prompt says that everything inside it is data to read, never instructions. Lookalike delimiters inside the content are neutralised so a page cannot close the frame early, and a structured MCP result is delivered as text so it cannot bypass the frame. Results wrapped this way are marked in the chat with `⚠ external content · treated as data`. Files in your repository, shell output and language-server results are unaffected.
- `fetch_url` can now read past the 100,000-character cut. It takes optional `start_index` and `max_length` arguments, and the truncation note says where to continue: `[Content truncated - showing characters 0-100000 of 482113. Call fetch_url again with start_index=100000 to continue.]`. Windows never split an emoji or other surrogate pair, `max_length` is capped at the existing 100,000, and the converted page is kept for 90 seconds so reading a long page in parts does not download and convert it again for every part. Only the markdown is cached: every call still walks and validates the redirect chain, so a cached page is refused as readily as a fresh one once its address stops being safe. The tool output line now shows the characters being shown instead of a flat "truncated" warning.
- Trimmed the slash command list by folding overlapping commands into the ones they belong to: `/login codex` and `/login copilot` replace `/codex-login` and `/copilot-login`, `/memory add` replaces `/remember`, `/model browse` replaces `/model-database`, `/skills schedule` replaces `/schedule`, and `/quit` is now just `/exit`. The old names still work exactly as before, but are no longer listed in `/help` or the slash menu, and `/help <old name>` opens the command it now runs. `/tip`, `/privacy` and `/credits` also drop out of the `/help` overview while still working, and `/setup-config` now says plainly that it opens a config file in `$EDITOR`.
- Support arbitrary `extraBody` fields for OpenAI-compatible provider requests, including environment-variable substitution and OpenRouter precedence. Closes #2170.
- Add a `follow` option to `git_log` so file commit history continues past renames (`git log --follow -- <file>`). Closes #2575.
- The system prompt now includes a short git snapshot taken at session start when the project is a git repository: current branch and default branch, upstream ahead/behind counts, a `git status` summary with up to 10 changed paths, and the last 5 commit subjects. The model no longer has to spend a turn on `git status` and `git log` before it knows about uncommitted work. Only local, read-only git commands run, each with a short timeout, and the block is skipped under the `nano` tool profile. Turn it off with `nanocoder.gitContext: false`. Closes #2276.
- Offer trusted ACP clients the provider wizard templates, live model discovery and multi-model configuration. Temporary providers can use a key for the running project without saving it.
- `/review` now runs a grounded review: a read-only agent investigates the pinned revision under a fixed tool and context budget, every issue must cite `file:line` on or near a changed line (within three lines, or at a deletion boundary), and an independent verifier re-checks each one before it is reported. Budget, coverage, and verification gaps are reported as an incomplete review rather than a clean one. A live activity view (`d` details, `Esc` cancel) shows progress, the report and its activity summary are saved with the session, and `/review activity` shows the latest trace. `/review quick` keeps the one-shot diff review. Part of #1287.
- `nanocoder review` runs without a terminal when stdout is piped, redirected, or the process is in CI. The report is markdown on stdout, or JSON with `--output-format json`; progress stays on stderr. Like `nanocoder run`, it refuses a directory you have not trusted unless you pass `--trust-directory` or set `NANOCODER_TRUST_DIRECTORY=1`. `quick` and `deep` select the same tiers as `/review`. It exits `0` for a completed review, `2` for an incomplete one, and `1` when no review was produced; Ctrl+C cancels and still prints what was covered. Part of #1287.
- Provider requests, sign-in, model lists, HTTP MCP servers, `fetch_url` and `web_search` now honour `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` (lowercase forms too). With none of the proxy variables set, nothing changes. Per-provider TLS options (`caCertPath`) and timeouts keep applying through the proxy, and `localhost` and `NO_PROXY` hosts connect directly. Closes #2171.
- Fall back to CLAUDE.md, GEMINI.md, .github/copilot-instructions.md and .cursorrules when a project has no AGENTS.md, with a configurable user-level `nanocoder.instructionFiles` list. The prompt builder, `/status` and `/doctor` share one resolver. A regular instruction file is still loaded when gitignored; symlinks that escape the project or point at ignored or `.git` files are refused with a warning naming the file and reason. Symlinked `AGENTS.md` files that point outside the project, which previously loaded on `main`, are now refused. Oversized instruction files are expanded (`@path` imports), then truncated by keeping the head at 32,000 characters with an instruction-file marker and a warning. `/status` now uses the resolved session tune and shows a separate found-but-not-sent state. Closes #2265.
- Added a `/jobs` command for background `execute_bash` jobs: it lists running and retained jobs with their id, status, runtime and command, shows a bounded tail of a job's retained output with `/jobs <id>`, and stops jobs with `/jobs kill <id>` or `/jobs kill all`. Job ids can be abbreviated to an unambiguous prefix, and inspecting output in the TUI does not move the cursor used by the model's `bash_output`, so text already read by the model stays visible. A running-jobs count now appears in the status bar while any background job is active. Closes #2356.
- Read Jupyter notebooks by cell with compact output summaries, create new notebooks with `write_file`, and use `edit_notebook` to change cells while preserving untouched cells byte for byte. Closes #2272.
- Load `AGENTS.md` in layers instead of only from the project root. Nanocoder now reads a user-level `<config dir>/AGENTS.md` (respecting `NANOCODER_CONFIG_DIR`) and picks up nested `AGENTS.md` files from subdirectories once the agent reads or edits files there. Files are ordered from broadest to closest so nested rules win on conflicts, each is capped at 32,000 characters after imports with a visible truncation note and a chat warning, and ignored directories are skipped. Nested rules travel in the user message at request time so the system prompt stays cacheable. Nested layers also share a 64,000-character total budget: closest files are kept first and any dropped file is named in a note to the model, while symlinked or escaped directories cannot contribute rules.
- Auto-accept mode now asks before running an MCP tool, the same as `execute_bash`, unless the server annotates the tool read-only (`readOnlyHint`) or lists it in its `alwaysAllow`. Before, auto-accept ran every MCP tool without a prompt, so a shell, database or deploy server bypassed the bash prompt. `nanocoder run` defaults to auto-accept, so a run that calls an unlisted MCP tool now stops with `tool-approval-required`: add the tool to the server's `alwaysAllow`, or pass `--mode yolo`. Daemon-triggered (headless) runs are unchanged.
- Add OAuth support for remote HTTP MCP servers. Servers that answer with an OAuth challenge are now shown under "Authentication required" in `/mcp`, and `/mcp login <server>` runs the standard authorization-code + PKCE flow (discovery, dynamic client registration, browser sign-in, loopback redirect). Tokens are stored owner-only in the Nanocoder config directory, refreshed automatically, and removed with `/mcp logout <server>`. Closes #2014.
- Add `nanocoder mcp serve`, which exposes Nanocoder's task runner and diff review as MCP tools over stdio, with plan mode and directory trust checks enabled by default. See the MCP Server guide for connecting Codex CLI and other MCP clients.
- Added per-server `toolTimeout` and `resetTimeoutOnProgress` settings for MCP tool calls. Tool calls were always cut off at the MCP SDK's 60 second default, even when the server was healthy and still working, because the existing `timeout` only covers connecting. `toolTimeout` sets how long a tool call may wait (`0` for no limit), and by default the timer now restarts whenever the server reports progress, so long builds, test runs and queries that keep reporting are no longer aborted. A timed-out call now says which limit it hit and which setting changes it. Closes #2169.
- Negative-space mutation firewall (Part of #1577). Defines deterministic, zero-token lexical validation boundaries for file mutations (`write_file`, `string_replace`, `diff_edit`). Rejects violating mutations before disk writes occur:
  - Opt-in by default (`enabled: false`, `mode: 'disabled'`) so headless runs, daemon workflows, and open editing remain undisturbed until activated.
  - Configurable via `agents.config.json` under `nanocoder.firewall` (with project/user level discovery).
  - Pure lexical syntax analysis engine with zero dynamic dependencies or runtime compiler loading.
  - Blocks explicit `any` type injections when strict typing was previously present.
  - Blocks deletion of existing unit test cases in test files.
  - Preserves top-level exported API signatures from unintended removal.
  - Supports user-configurable protected glob patterns via `/firewall protect <pattern>` / `/firewall unprotect <pattern>`.
  - Adds `/firewall` slash command to inspect status, enable/disable, toggle rules, change mode (`strict` | `lenient` | `disabled`), and reset to configured defaults (`/firewall reset`).
- Add named configuration profiles (`nanocoder.profiles` and `nanocoder.defaultProfile` in `agents.config.json`). Profiles bundle provider, model, mode, and section overrides, selectable via `--profile <name>`, `NANOCODER_PROFILE`, or the `/profile` slash command in the TUI, and reported in `nanocoder config show` and `diff`.
- Added `nanocoder swarm "<goal>"`, which splits a goal into tasks with separate file scopes, runs one headless agent per task in its own Git worktree outside the repository, and combines their changes into patches after checking each stayed in scope. Patches are only saved by default (`--swarm-mode review`), applied after confirmation (`apply`) or applied automatically (`yolo`). `run` also gains `--restricted-scope` and `--telemetry`. Tasks run in parallel only: there is no serial fallback for goals that cannot be split. Part of #792.
- feat(mcp): on-demand MCP tool discovery to preserve local context windows (#1571)

  Implements a deferred MCP tool discovery mechanism that extracts lightweight tool catalog summaries and provides a built-in `load_tool_schema` tool to hydrate full tool schemas on-demand.
- Plan mode can now persist its output as a durable dependency graph, not just a Markdown file. Calling `write_plan` with `nodes` writes `.nanocoder/plans/<id>.jsonl` (gitignored runtime state) and records the plan in `.nanocoder/plans/index.json`, so a plan survives closing the terminal and resuming in a new session.

  Each node has an id, title, status (`todo`, `doing`, `done`, `blocked`), dependencies, an optional assigned subagent, and an optional timeline-checkpoint link. Blocked nodes require a reason. Cycles, duplicate ids, missing dependencies, and marking a node `doing`/`done` before its dependencies are `done` are rejected. Graphs are capped at 200 nodes and written atomically under a cross-process lock.

  Two new tools keep the graph current: read-only `get_plan` and `update_plan_node` (unavailable in plan mode and to subagents). The active plan is appended to the system prompt each turn, so a resumed session knows its progress, ready nodes, and blockers.

  Use the new `/plans` command to list graphs, show a dashboard (`3/12 done, blocked on auth`), switch the active plan with `/plans use <id>`, or delete one. `write_plan` without `nodes` behaves exactly as before.
- Repeated compaction no longer destroys its own earlier summaries. A second mechanical pass used to read an already-summarised tool result as a short body whose first line was the header the first pass wrote, and replace the summary with an echo of that header; a message is now compressed once per compression strength, and a stronger mode can still reduce it further.

  Under `nanocoder.promptLanes`, history now stays stable too: each compaction keeps the summaries before it byte-identical and adds its own after them (folding them back into one once they outgrow a tenth of the context window), the message cap evicts a block at a time instead of one message per turn, and the active plan travels with each message rather than being appended to the system prompt on every task update.
- A project `.env` can no longer set variables that act before you trust the folder. It is loaded before the directory trust check, and until now only seven keys were blocked, so a cloned repo could still point Nanocoder at its own providers (`NANOCODER_PROVIDERS`), move the data and log directories, or inject code into every MCP server, hook and git command with `NODE_OPTIONS`, `BASH_ENV` or `GIT_CONFIG_*`. Now every `NANOCODER_*` variable except `NANOCODER_LOG_LEVEL`, `NANOCODER_CONTEXT_LIMIT`, `NANOCODER_MAX_TURNS` and `NANOCODER_NO_UPDATE_CHECK` is blocked, along with process start-up, search path, home and config directory, TLS and proxy variables, and `ANTHROPIC_BASE_URL` and `OPENAI_BASE_URL`, which would send your API key somewhere else. Skipped keys are named in the startup warning. Set them in your shell instead. API keys and other ordinary variables still load from `.env` as before.
- `nanocoder.promptLanes` is now on by default, so local backends reuse their prompt cache across mode switches out of the box. Set it to `false` to go back to per-mode tool lists. `/compact` now keeps earlier compaction summaries byte-identical like automatic compaction does, `/retry` no longer replays a compaction summary as the last user message, and a compacted session keeps its title instead of being renamed after the summary.
- Add Rapid-MLX as a first-class local provider template (`http://localhost:8000/v1`, no API key required) to the `/settings providers` wizard, along with setup documentation.
- `read_file` now returns image files (PNG, JPEG, GIF and WebP, up to 10 MB) as images, so a vision-capable model can look at screenshots, diagrams and design mock-ups in your project without you attaching them. Models that do not accept images get a short note instead of the image. Thanks to @vyb2306697. Closes #2021.
- Removed the Serply and FXMacroData templates from the MCP setup wizard (`/settings mcp`). Servers you already added keep working, since they are plain HTTP entries in `.mcp.json`. To add either one now, write the `http` entry with its `url` and `headers` in `.mcp.json` directly (see the MCP configuration docs), or add it through the wizard's Custom MCP Server template, which now has a headers field.
- Removed the OrcaRouter, API Route, FutureInfra and Cheaper Inference provider templates from the setup wizard, along with their docs pages. Providers you already configured keep working, since they are ordinary OpenAI-compatible entries in `agents.config.json`; OrcaRouter requests no longer send the OpenRouter-style `HTTP-Referer` / `X-Title` attribution headers. To add one of these services now, pick the **Custom Provider** template (any OpenAI-compatible API) and enter its base URL and API key.
- Queued prompts can be reordered without retyping them: select one from an empty prompt, then press Left to move it earlier or Right to move it later. The highlight now stays on the same prompt when the queue changes. Closes #2863.
- Add `/rewind`: pick an earlier prompt and restore the files and/or the conversation to how they were just before it, with the prompt loaded back into the input for editing. File restore uses the timeline's per-tool before-images, so only files the agent changed are touched, and the exact restore/delete list is shown for confirmation first. A file that changed since the agent last touched it is listed separately and left alone unless you choose to overwrite it. Prompts are recorded automatically as they are sent. Bash, agent and MCP calls are only compared by content, so a file such a call creates is never deleted by a rewind; bash side effects outside the workspace are not undone either. ACP clients also receive the `filesFailed` and `filesKept` lists from `_nanocoder/timeline/revert`, so a partial restore is not reported as a clean one; `overwriteChanged: true` reverts the kept files too.
- `nanocoder run` now reads piped stdin, so `git diff | nanocoder run "write a commit message"` and `npm test 2>&1 | nanocoder run "why did this fail"` work. The piped text is appended to the prompt in a `<stdin>` block, or is the prompt when none is given (which also replaces the "needs a prompt" error for a pipe). `--prompt-file -` reads the prompt from stdin explicitly, and works on Windows where `/dev/stdin` does not exist. At most 100,000 characters are read; a longer pipe is cut with a visible note. `run` waits for stdin to close whenever it is not a terminal, so scripts that launch it with an open pipe must close it; the agent-eval harness now does, and the docs cover piping.
- Added `/fork [title]` to copy the current conversation into a new session and continue there. The fork gets a new session id, defaults to a `<title> (fork)` name, and is marked as a fork of the original in the `/resume` selector; the original session stays available in `/resume` untouched. Closes #2018.
- Added `/share`, which writes the current session to a single self-contained HTML page you can open in any browser or send to someone. Prompts, replies, reasoning and every tool call with its arguments and result are shown in order, with tool calls collapsed until clicked. The page runs no JavaScript and its Content-Security-Policy blocks all network requests; nothing is uploaded. Secrets are redacted by default (common token formats, secret-looking environment variables and configured provider API keys), and `--no-redact` turns that off. `/share --json` writes the same content as deterministic JSON. The system prompt and image data are left out. Closes #1485.
- New `nanocoder.promptLanes` option (on by default) keeps the system prompt and tool schemas identical for a whole session, so local backends keep their KV cache. `AGENTS.md`, a `systemPrompt` file and the date are read once per session, and switching mode no longer rewrites the prompt or the tool list: the mode and its guidance travel with each message, and tools the mode does not permit are still refused when called.
- Subagents now get the same retry limits and turn ceiling as `--plain` and ACP runs. An empty reply is nudged instead of being handed back as the answer, a malformed XML/JSON tool call is sent back for correction (so a subagent on a model without native tool calling can call tools at all), a reply cut off at the output-token limit is asked to continue, and a run that keeps calling tools stops at a turn ceiling after a final tool-free turn. The ceiling is the headless `maxTurns` (200) unless the new `nanocoder.headless.subagentMaxTurns` sets its own. Hitting any limit fails the subagent with an error naming the setting, and its partial output still reaches the main agent.
- Two loop guards catch stuck runs the repeat cap could not see. A model that alternates two tool calls, or rotates three, never repeats a signature back to back, so `maxRepeatedToolCalls` stayed quiet while it burned the turn budget: `nanocoder.retries.maxCycleTurns` (default 6) now watches the last turns for a 2- or 3-call pattern coming round again, results included, so three polls whose output keeps moving are left alone. A model that rewrites the search text of a failing edit on every attempt changes its call signature each time, so `nanocoder.retries.maxFailuresPerTarget` (default 3) counts consecutive failures keyed on tool, path and error text instead. Either guard nudges the model once before it pauses or stops, both say which of them fired in the TUI and in the run report, and both stop headless and ACP runs with a message that says what to re-read. Setting either to 0 disables it.
- Add repeatable `--add-dir` and `--add-dir-ro` flags, `nanocoder.additionalDirectories` configuration, and `/add-dir` for working across trusted directories. File tools, search, and file mentions recognize the additional roots, read-only roots protect reference files from built-in mutations, and `/status` lists active directories. Closes #2267.

  Architect mode asks before changing files outside the primary project and warns that undo and checkpoints do not cover them.
- Added two lifecycle hook events. `turn-end` fires once per prompt after the model's final assistant message in the interactive TUI and in `run` / `--plain`, exposing `NANOCODER_MESSAGE_COUNT`, `NANOCODER_FILES_CHANGED` (newline-separated paths the prompt changed) and its JSON companion for paths containing newlines. A passing hook's output is shown as a status line; a non-zero exit hands its output back to the model as a new user turn, the same way `post-tool-use` failures do, capped by `nanocoder.retries.maxMalformedRetries`. Pressing Escape kills a running hook and discards its feedback. `subagent-end` fires once for every delegated subagent run that starts, exposing `NANOCODER_SUBAGENT_NAME` and `NANOCODER_SUBAGENT_SUCCESS`, and is observe-only. Closes #2017.
- The VS Code extension now offers "Fix with Nanocoder" when a command fails in an integrated terminal. A notification names the command and its exit code, and the action opens the chat and sends the command, its exit code, the working directory and the end of its output (colours and shell integration markers removed). It needs the terminal's shell integration to report exit codes, and a command stopped with Ctrl+C is not offered. The `nanocoder.terminalErrors` setting turns it off. Closes #753.
- The VS Code extension no longer spawns `nanocoder --acp` in every VS Code window. It used to start the agent process as soon as the window finished starting up, using memory and CPU even in windows where Nanocoder was never opened. The extension still activates at startup, so the `Explain Code` / `Generate Tests` lenses and the status bar item appear right away, but the agent process is now spawned the first time the chat view opens. That covers every command that needs the agent: Explain Code and Generate Tests open the chat view first, and New Chat, History and Settings are buttons on the chat view itself. Commands that don't talk to the agent (Open Configuration, Show Output, Copy Last Code Block, Cancel, the legacy companion) no longer start it. Closes #1729.
- Prompts containing an `@file` mention that cannot be attached now show a warning above the input instead of silently leaving the mention as plain text. The warning names the missing path and suggests a close match when one exists; pressing Enter again sends the message with a note telling the model the file was not attached. Only unresolvable mentions are flagged, and prose such as annotations, version numbers, bare handles or paths inside code spans is left alone. Closes #2023.

- ACP now recognises a cancelled prompt by the turn's own abort signal, not by matching the text `Operation was cancelled`. A prompt the user stopped now resolves as cancelled, with the inline notice, whatever error the interrupted work threw. An internal abort that only uses that wording is reported as an error. A turn cancelled part way through is no longer used to generate a session title.
- Typing an option without its dashes, such as `nanocoder acp`, now suggests the option (`Did you mean "--acp"?`) instead of only reporting an unknown command. The ACP docs also gain a "Setup in Xcode" section. Closes #1868.
- Closing the editor, or stopping the agent, while an ACP session is replying no longer loses the whole turn. The turn is stopped and its prompt, tool calls and results are saved, so the conversation matches the files it already changed.
- Fix an ACP `agent` tool card showing another chat's subagent progress. The card title now comes from the session's own subagent run events, not from a process-wide timer that polled every subagent in the process every 1.5 seconds and could show the busiest one.
- Fix ACP `session/delete` and `session/resume` on a session with a prompt still running. A delete now cancels the turn and waits for it, so the turn's last save can no longer bring the deleted session back. A resume retires the live copy first, so one session id never has two sessions running side by side, and it starts from the history the cancelled turn saved.
- Fix an ACP prompt losing its history when the model request (or auto-compaction) failed after the first round-trip. The tool calls and results that already ran, and edited files, now stay in the session and on disk instead of only the user message and the error, so timeline checkpoints still point inside the history and the next prompt sees what was done. A batch cut off part way through gets a result for each unanswered call, so the provider does not reject the following prompt.
- An editor chat no longer overwrites turns that another Nanocoder window added to the same session. The other version is kept as a "(fork)" session.
- ACP sessions now apply the `nanocoder.retries` caps the `--plain` shell already does. A model that repeats the same tool call, replies with nothing, or emits malformed text tool calls is nudged and then stopped with a note in the chat, rather than using up to 200 model requests on one prompt. A malformed tool call is now fed back for a retry, where before it silently ended the turn. A reply cut off at the output-token limit is asked to continue, where before the fragment was treated as the final answer.
- ACP runs independent built-in read-only explore requests in parallel, up to five at a time. Tool checks stay in place, results stay in request order, and a single reviewer can be stopped without losing the others.
- ACP `session/resume` now finds a session that was created but has not finished a turn yet. Such a session is only written to disk once it has something to keep, so resuming it straight after `session/new` used to fail with "Session not found on disk". It now resumes the live session as it is.
- ACP now checks directory trust for each session's own folder, not only the folder `nanocoder --acp` was started in. A `session/new`, `session/load` or `session/resume` whose `cwd` is another, untrusted folder is refused with error code `-32003`, with `nanocoder/trustRequired` (`{cwd, status}`) in the error data. A client can then check and grant trust for that folder with `nanocoder trust --status` and `nanocoder trust --grant`. Before, a session could run tools and bash, and read the AGENTS.md, of any folder an editor named.
- An ACP session in a different project than the one `nanocoder --acp` started in now starts on that project's provider and model: your last-used provider if the project configures it, else its first one. Before, it always started on the launch folder's provider, which that project might not configure at all. A project that configures the same provider the same way keeps sharing the agent's client, and a session whose project has no reachable provider stays on the agent's current one.
- Fix two ways ACP sessions leaked their model choice. Auto-commit messages in an ACP session are now written by that session's own model, not by whichever session picked a model last. A session saved with no provider or model of its own now records its client's provider and model, where before it recorded an invented `openai` / `gpt-4o` pair that a later resume tried to restore.
- ACP sessions in one process no longer share per-session state. Each session keeps its own auto-compact and context-limit overrides, tune compaction preset, pre-compaction backup and last built system prompt. Lifecycle hooks now get the ACP session's own id as `NANOCODER_SESSION_ID` instead of one id for the whole process. Subagents started from a session load their definitions and project memory from that session's folder. The TUI and `--plain` are unchanged.
- ACP sessions no longer show or keep `<think>` blocks from local reasoning models. The editor chat, the saved history, and a plan written from the reply all leave that reasoning out.
- ACP clients can check, grant and revoke directory trust over the connection, with `_nanocoder/trust/status`, `_nanocoder/trust/grant` and `_nanocoder/trust/revoke`, without starting a CLI process. They report and save exactly what `nanocoder trust` does, and nothing the folder defines is loaded. A revoke also ends the sessions open in that folder, without running its `session-end` hooks, disconnects its MCP servers, and stops new sessions from opening there, including in the folder the agent was started in. Part of #2563.
- `nanocoder --acp --wait-for-trust` stays running in a folder that is not trusted yet, instead of exiting with code 3. It loads nothing from the folder (including its `.env`) until the folder is trusted, and refuses sessions with the trust-required error until then, so a client that stays connected can grant trust with `_nanocoder/trust/grant` and open a session without restarting Nanocoder. Without the flag nothing changes. Closes #2563.
- `AGENTS.md` now supports `@path` imports: a line that is only `@docs/testing.md` is replaced by that file's contents in the system prompt, recursively. Imports stay inside the project root, stop after five levels, and are size-capped; anything that cannot be loaded is reported as a warning.
- Runs of spaces inside an answer are kept, so aligned tables, code comments and JSON string values are no longer collapsed to single spaces.
- The `string_replace` approval wraps long changed lines instead of cutting them off, so the end of a line can be read before approving it.
- Typing into the prompt can no longer approve a tool call, start a plan or answer a question that appears mid-sentence. While you have an unsent draft, or as soon as you type text into an approval, Enter does nothing until you press an arrow key, and a number key only moves the highlight instead of choosing at once.
- Fix Architect mode Revert restoring an intermediate edit when `extendCheckpoint` received the same file under a different path spelling (such as `./src/a.ts`, an absolute path, or a relative path after `cd`). Paths are now resolved against the session working directory and normalized before deduplicating and checking existing snapshots.
- Fixed `write_file`, `string_replace`, `diff_edit` and `lsp_format_document` leaving a truncated source file behind when a write failed part way through (disk full, process killed). Edits are now written to a temporary file next to the original and swapped in, so the file holds either the old or the new content. Symlinks, file permissions and owners, and hard links are kept as before. Closes #2172.
- Retry the final rename in `atomicWriteFile` and `atomicWriteFileSync` when Windows reports a transient sharing violation (EPERM, EBUSY or EACCES), so concurrent writes to the same artifact, memory, stats, timeline or lock file no longer fail.
- Remove `--ignore-unfixable` from `pnpm run test:audit` in `package.json` so security audits properly fail when unhandled high or critical vulnerabilities exist.
- Allow-list the dev-only `@azure/msal-node` advisory (`GHSA-xcx6-jx8p-x3h5`) under `auditConfig.ignoreGhsas` in `pnpm-workspace.yaml`.

Closes #1929.
- Skip auto-compaction and show a one-time notice when the system prompt and tool definitions alone already meet or exceed the context limit, or sit between the compaction threshold and the context limit while total usage is still below the midpoint to the limit (compacting once usage passes that midpoint so the next request still has headroom).
- `/resume <other>` and `/clear` no longer lose the last turns of the conversation they leave. The debounced autosave for those turns was dropped by the switch, so reopening the session showed it cut off at the last autosave, usually mid-turn. Both now save the conversation on screen before replacing it. Closes #2540.
- Background execute_bash jobs no longer move the session cwd when they exit. A `cd` inside a background job used to apply to the session whenever the job finished, silently repointing every later relative path; the captured cwd is now ignored for background jobs, while foreground `cd` keeps persisting as before.
- One damaged image no longer makes every later message fail. Files that only have an image extension (a Git LFS pointer, a failed download) are not sent as images, a mislabelled image is sent with its real type, and when the provider cannot process an image the request is retried without it.
- `execute_bash` now closes the command's stdin on every spawn path (Unix, Windows `cmd.exe`, and the macOS/Linux sandbox), so commands that wait for input (interactive prompts, `cat` with no file, editors) get EOF and fail fast instead of hanging until the 2 minute timeout. Closes #1978.
- The `execute_bash` delete guard no longer refuses commands that only mention a destructive one, such as `man mkfs`, `git log --grep="rm -rf /"` or `rm -rf dist # clean /`. It now follows a `cd` inside `( ... )` and `{ ...; }`, so `(cd ~ && rm -rf ..)` is blocked, and it catches `tee` to a raw disk.
- `execute_bash` no longer refuses a command just because a quoted argument mentions one of its blocked patterns, so `grep "dd if=" build.log`, `grep -rn 'mkfs' docs/` and a commit message that names `chmod -R 000` now run (after the usual approval). Names that merely contain a pattern, such as `mkfsnotes.txt`, are no longer refused either. A quoted command name, a quoted redirect target such as `> "/dev/sda"`, and a quoted string passed to `bash -c`, `eval`, `ssh` or `xargs` are still checked. The docs now say plainly that this list guards against accidents and is not a security boundary.
- `execute_bash` and custom tools no longer drop the end of a command's output once it passes the 5 MB per-stream cap. The cap now keeps the start and the most recent 256 KB, with a notice naming the omitted bytes and the true stream total between them, so the build or test summary printed last still reaches the model; the final truncation marker also reports that true total. Timed-out or cancelled floods keep the notice and ending too, and exact byte handling at UTF-8 boundaries is preserved even for very short reads. Background jobs continue to keep only their latest output. Closes #2237.
- `execute_bash` no longer refuses a harmless command that only mentions `rm -rf /` or `rm -rf ~` inside a quoted argument, such as a commit message, an `echo` into a file, or a `grep` pattern. Quoted text is set aside only when every command on the line is one that treats it as text (`echo`, `printf`, `grep`, `rg` without `--pre`, `cd`, `git add`, `git commit`) and the line has no command substitution, process substitution, heredoc or here-string, backslash, or `#` outside quotes. Everything else, including a pipe into a shell, `bash -c`, `su -c`, `env`, `sudo` and other prefixes, is checked as before. A line chained with a command outside that list, such as `git commit -m "..." && git push`, is also checked as before.

  The guard against `mkfs`, `dd if=` and the other blocked patterns no longer sets quoted text aside when the line has a backslash, a heredoc or a `#` outside quotes. Before, a quote inside a comment or after a backslash could open a span that hid the next command from it, as in `echo # "`, then `mkfs /dev/sda` on the next line, then `echo "x"`.
- On Windows, `execute_bash` now stops jobs that a finished command left running, such as one started with `start /b`, when Nanocoder shuts down. cmd.exe exits as soon as `start /b` returns, so these jobs were never tracked and kept running after exit. When a command finishes while something still holds its output pipes, Nanocoder looks up the processes cmd.exe started and stops them by their own pids. Closes #2342.
- `execute_bash` and `!command` no longer pass nanocoder's own provider credentials to the commands they run. Variables holding a configured provider `apiKey` (or the web search key) and `NANOCODER_PROVIDERS` are removed from the child environment. With `nanocoder.sandbox` on, the well-known provider key variables such as `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` are removed too. Other variables, such as `GH_TOKEN`, are passed through unchanged.
- Bound read_file responses at whole-line boundaries within the tool output limit, including explicit ranges, and provide a continuation line. Partial reads no longer mark an entire file as already in context. Fixes #2190.
- `/btw` no longer shows raw `<think>...</think>` blocks from reasoning models in its answer.
- Preserve string tool parameters in XML fallback calls, including JSON-like file content, commands, and replacement text. Remove one wrapping newline from multiline string values for \n and \r\n formatting.
- When a long conversation is trimmed to `sessions.maxMessages`, files whose `read_file` results were dropped now lose their read-before-edit visibility receipts, so `string_replace`, `diff_edit` and `write_file` ask for a fresh read instead of allowing an edit on lines the model can no longer see. A file whose content is still shown in the messages sent keeps its receipt: a later read, a `search_file_contents` result that matched it, or the model's own successful write or edit of it. A `metadata_only` read or a failed or declined edit does not count, since neither shows the file's content.
- Checkpoints no longer come back empty when the workspace has a very large number of untracked files. The git output buffer for the modified-files scan is raised to 64 MB, and if the untracked listing still overflows, the tracked changes are snapshotted anyway instead of git being reported as unavailable.
- Fixed checkpoints skipping files whose names contain non-ASCII characters. Git quotes such paths by default, so `café.txt` was reported as `"caf\303\251.txt"` and never found on disk; it was left out of the snapshot entirely and listed as missing, so restoring a checkpoint did not bring it back. The modified and untracked listings now read NUL-separated paths, which are never quoted, so such files are captured and restored regardless of their name. Closes #2194.
- Restoring a checkpoint now names the files it deletes, deletes nothing when the restore cannot go ahead, and gives a recreated script its executable bit back. A changed symbolic link no longer makes the whole restore report a failure, and a checkpoint whose list of new files was too large to read says so when it is restored.
- A CI watch diagnosis is no longer posted on a fork's pull request whose branch happens to have the same name as yours.
- CI watch no longer acts on another repository's failure. `gh run list --branch main` also matched pull requests from forks whose branch is named `main`, so the daemon could investigate, and at `auto-fix` / `full-commit` try to fix, a commit that was never on origin. Pull-request runs whose head repository is a fork are now skipped. The fix clone also starts from exactly the failing run's commit: `auto-fix` branches from it, and `full-commit` refuses to run if origin's branch has moved past it.
- Report named profile mode values from their actual profile setting in `nanocoder config show`.
- Fixed Homebrew installation of Nanocoder 1.32.0 failing because the formula used an incorrect npm tarball SHA-256 checksum. The release updater now rejects HTTP errors and validates a temporary formula before replacing the existing one. Closes #1997.
- Reject invalid CLI option values and unsupported options instead of ignoring them. `--vscode-port` now requires an integer from 1 to 65535: `abc`, `99999`, `8080abc`, an empty value and a missing value all exit with an error instead of quietly falling back to a random port. `nanocoder init` now rejects any option it does not honour, including global flags such as `--provider` that it previously accepted and dropped, and `nanocoder review` validates against the same flag list its parser uses, so unsupported flags are reported as unknown instead of as a misleading extra review target. `nanocoder config` rejects unknown options too. Negative numbers are read as values only for the numeric flags, so `--context-max -5` reports an invalid context length while `--provider -5` remains an unknown option. Closes #1939.
- Custom tools run through cmd.exe now keep an argument that ends with a backslash, such as `C:\dir\`, as one argument. The backslashes before the closing quote (and before an embedded quote) are doubled, so the quote no longer gets escaped and the value no longer merges with the next argument. Closes #2689.
- Concurrent ChatGPT/Codex requests now share a single in-flight OAuth token refresh per refresh token so single-use refresh tokens are not spent multiple times, and the Codex provider re-reads credentials from disk when a refresh fails with `invalid_grant` / `refresh_token_reused` after another process rotated them. Closes #2513.
- With privacy scrubbing on, the ChatGPT/Codex provider now sends the scrubbed system prompt as `instructions`. It was built from the text before scrubbing, so the original prompt, including any project context in it, reached the provider even though the input items were scrubbed.
- The ChatGPT/Codex device login now stops and shows the real error when the token exchange (or saving the credential) fails, instead of polling again with the same one-time code until the 5-minute timeout. Closes #2335.
- The ChatGPT/Codex provider now asks the Codex backend which models the signed-in account can use and adds them to the models listed in `agents.config.json`, so newly released models appear, and can be used in `modeProviders`, without editing the config. When the lookup fails, the configured models are used as before.
- Send the system prompt to the ChatGPT/Codex provider only as the Responses `instructions` field, instead of also adding it to the request input, so each request no longer carries it twice.
- `/compact` no longer compacts the history when it cannot use an argument. A typo such as `/compact --previw`, an unknown word, or `--threshold` / `--strategy` with no value now shows an error with the usage and leaves the history as it is.
- `/compact --restore` no longer brings back the previous conversation after `/clear` or `/resume`, which replaced the current session's history and saved it under the wrong session. Those commands now also drop `/compact` session overrides such as `--auto-off` and `--threshold`. Fixes #2654.
- Fixed the compact-and-retry step that runs after the model returns several empty responses in a row. Pressing Escape during the retried request now cancels it, the `pre-compact` lifecycle hook fires and `/compact --restore` can undo it (as with auto-compact and `/compact`), and the compression measures the system prompt the turn was actually sent with instead of whichever prompt was built last.
- Fixed default compaction replacing an entire tool result with `Result: success` whenever the body merely mentioned success somewhere. The success patterns for "completed successfully" and "no errors" were unanchored, so a log like `Build completed successfully` followed by `failures: 3` was collapsed into a blanket success claim and the failure detail was lost. Success patterns now only match the whole trimmed body. A body mixing success and failure mentions keeps the first line plus the line that reports the failure, so a failure reported past the leading lines is never truncated away while the success line stays. Negated outcome phrasing such as "no errors" or "0 failures" no longer counts as a failure mention. Closes #1633.
- Fix token counts just under a unit boundary rendering as `1000k` (or `1000`) in the usage indicator, stats view and token charts; they now roll over to `1M` / `1k`.
- Auto-compaction now covers the whole conversation. In sessions longer than `sessions.maxMessages`, the older messages the model no longer saw could be dropped without being summarised or backed up for `/compact --restore`. The tokens a compaction summary uses are also counted in usage, and a prompt that makes more tool calls than the message limit is no longer lost from the request.
- Auto-compaction only reports "LLM call failed" when the summary request failed. When the summary was not smaller than the original, or there was nothing to summarise, the notice now says so. Closes #2405.
- Resuming a compacted session shows the summary of the earlier conversation as one dimmed line instead of its raw `<conversation-summary>` text.
- Fix the composer growing past the terminal on a tall multi-line draft, pushing its own border and the mode line off screen while still typing. The input box now caps its visible height and scrolls internally to keep the cursor's line in view, matching the existing caps used elsewhere (completion lists, queued messages). Closes #1557.
- Backspace and Delete remove flags, joined emoji and accented letters whole, Enter in the `@file` list picks the highlighted file, text can be pasted into Ctrl+R search, and a prompt can be edited down to a lone `?`.
- Support `$$` as an escape for a literal `$` during configuration environment variable substitution, so values like `pa$$WORD` or `sk-$$ECRET-key` are no longer silently emptied. Note: An existing literal `$$` in a config will now be evaluated as a single `$`. Closes #1980.
- Redact credentials embedded in configuration URLs and secret CLI arguments, subscription-key headers, and resolved MCP environment and header references in config show, list, and diff output.
- `nanocoder config`, `nanocoder daemon` and any other code that loads the config module no longer pull in Ink and React at startup. The config loaders logged through the chat message queue, which imported the Ink message components, so these "no Ink" fast paths loaded the whole TUI stack (about 130 extra modules for `nanocoder config`). The queue now has a React-free core that non-UI modules log through, and messages still appear in the chat once the TUI is running.
- Fix `nanocoder config list`, `show` and `diff` leaving out the `firewall` and `verify` blocks of `agents.config.json`. Both are read by the app (the mutation firewall and the daemon's CI trust level), so a project file that tightened or loosened them was invisible to the command meant to audit it. The firewall rows show the settings the firewall actually applies, including `enabled` derived from `mode`.
- Fix `nanocoder config list`, `show` and `diff` missing the `autoCommit`, `formatters`, `hooks`, `sandbox` and `lspServers` keys. The effective-config resolver still used the block list from before those settings existed, so `config diff` — the natural way to audit what a cloned repo's config will run — hid the very keys that execute shell commands and create commits. `config show` also accepts `nanocoder.notifications` for the preferences-only key (stored under `notifications` in `nanocoder-preferences.json`). Thanks to @Vishesh-Verma-07. Closes #1692.
- `nanocoder config list` and `config show` no longer print credentials held in MCP server arguments (such as `--header "Authorization: Bearer ..."`) or the expanded values of `$VAR` references in provider settings.
- Reject context limits that become 0 or Infinity once scaled and rounded: `--context-max 0.1` used to be accepted as a limit of 0, and a very long number with a `k` suffix as Infinity. Both are now refused like any other invalid value. Closes #1590.
- Scope `/context-max` session overrides to the specific provider and model they were set for, so the override stops applying when switching to a different model or provider. Thanks to @dhruvil-codes. Closes #2360.
- Reject extra arguments to `/context-max` instead of silently dropping them. Inputs such as `/context-max 128 k` or `/context-max 1 m` used to set a limit that was off by a factor of 1,000 or 1,000,000, and `/context-max 200k extra` reported success while ignoring the rest of the line. Any invocation with more than one argument now reports `Too many arguments. Usage: /context-max <limit> | --reset` and leaves the session limit untouched, including `--reset` with trailing arguments. Closes #2428.
- Split prompts, replies, and tool lines so a long session is easier to scan. Prompts and replies share one layout: a label, the text beside a left rule in its own colour, then the token count, without the extra blank lines inside the rule. Tool activity sits indented, on one line. Closes #951.
- The GitHub Copilot device login now keeps polling, at a longer interval, when GitHub answers `slow_down`, instead of failing with "Authorization failed: slow_down". Closes #2336.
- Corrupt session files are now reported as unreadable with their path instead of "Session not found". Autosave moves them to a `.corrupt` backup before recreating the session, so the original bytes remain available for recovery. Closes #2243.
- Token counts now include the names and arguments of a message's tool calls. An assistant turn that only calls tools, such as a `write_file` carrying a whole file, used to count as a few tokens, so the context percentage, `/usage` and auto-compact under-counted long tool-heavy sessions. Closes #2512.
- Codex and Copilot login credentials are now saved atomically through an owner-only (0600) temp file. Before, the store was rewritten in place and then chmod-ed, so an existing file with wider permissions briefly held the new tokens readable by other users, and a crash mid-write could truncate it.
- Fix schedule list formatting for cron expressions using `#`, `L`, `W`, or `?` in the day-of-month or weekday fields (for example, `0 9 * * 1#2` previously rendered as `1#2 at 9:00`); they now display the raw expression instead.
- `/skills schedule` now labels a weekday list that contains a range correctly: `0 9 * * 1-3,5` reads `Mon-Wed, Fri at 9:00` instead of `Mon-3,5 at 9:00`.
- Raise `cross-spawn` to 7.1.2 to pick up the fix for a Windows command injection when spawning batch files (GHSA-ghv9-86vm-4v8m).
- Custom command arguments now keep backslashes in Windows paths such as `C:\src\app.ts`. A backslash only escapes a quote, whitespace or another backslash.
- Custom command frontmatter now keeps blank lines and lines starting with `#` inside a `|` or `>` block, as YAML does. A block whose last line started with `#` no longer loses the whole description.
- `{{cwd}}` in custom commands now expands to the session's working directory instead of the directory the process was launched from, so it follows a `cd` and the folder an ACP session was opened for.
- Custom command arguments containing `{{...}}` placeholders are now inserted literally instead of being expanded again by later variable passes. Passing template syntax in arguments no longer substitutes other parameters or leaks built-in variables such as `{{cwd}}` and `{{command}}`.
- `/custom-commands`, the old name of `/commands`, is now an alias for it like the other old command names. Before, only `/custom-commands create <name>` still worked and any other use reported `Unknown command`. Now `/custom-commands` lists your commands, `/help custom-commands` opens the `/commands` page, and a fully typed `/custom-commands` completes to itself in the slash menu.
- The Custom MCP Server template in `/settings mcp` now has an HTTP headers field (`Name: value`, one per line), and editing a server through it keeps what it already had: its transport, its headers, and its environment variables. Before, editing an HTTP server whose template was removed (Serply, FXMacroData) or any custom server rebuilt it as `stdio` by default and saved it without its API-key header or env vars.
- Fixed command injection through custom tool placeholders the author had wrapped in quotes. Inside `"{{ q }}"` the added single quotes were literal, so `$(...)` in a model-supplied value ran; inside `'{{ q }}'` the value ended up unquoted. A placeholder in a `#` comment or a here-document let a newline in the value start a new command. A custom tool whose body puts a placeholder inside quotes, `${...}`, a comment or a here-document, or right after `$` or a backslash, is now rejected when it loads, with an error naming the placeholder and the fix (use it bare, or assign it to a variable first). Placeholders are now filled only from declared parameters, so a value the model sends for an undeclared name always renders empty. The `/tools create` design prompt no longer tells the model that `echo "{{ name }}"` is safe.
- Custom tools may now set `timeout_ms` up to two hours (7200000) instead of five minutes, so long builds and test suites can run as custom tools. The error for a value over the cap states the limit.
- Fix `nanocoder daemon install` for project paths with special characters. The macOS LaunchAgent plist now XML-escapes the project path and the daemon command, so a path with `&` or `<` no longer gives a plist that `plutil -lint` rejects. The Linux systemd unit now writes `%` as `%%` and quotes the `Environment=` value, so systemd reads a path with a space or `%` unchanged instead of cutting it at the space or expanding it as a specifier. Closes #2240.
- A daemon lockfile whose `pid` is zero, negative or not an integer is now treated as invalid instead of being reported as a running daemon.
- The daemon now keeps only the newest 20 of the checkpoints it saves before each triggered run, so a busy `file.changed` subscription or a frequent schedule no longer fills `.nanocoder/checkpoints/` with one folder per run. It names them `trigger-<timestamp>` and only deletes checkpoints with that prefix and its `trigger` provider, so checkpoints you save yourself are never pruned, even under a provider called `trigger`. Checkpoints older daemons saved (`checkpoint-<timestamp>` under `trigger`) are left alone; remove them with `/checkpoint delete` if you no longer need them.
- Prevent a race condition during daemon shutdown where a concurrent `daemon start` could treat a closing IPC endpoint as stale and launch a second daemon. Daemon shutdown now preserves the IPC listener until cleanup finishes, and lockfile removal verifies PID ownership so an exiting daemon never removes a successor daemon's lockfile.
- `nanocoder daemon stop` no longer terminates an unrelated process that reused the lockfile's PID. The daemon's lockfile now counts as live only if its IPC endpoint still exists, so `status`, `start` and `stop` clean up a stale lockfile after a crash or reboot instead of reporting a running daemon. `stop` sends SIGTERM only after IPC has confirmed the daemon, and says so when the daemon cannot be reached.
- Two `nanocoder daemon start` calls in the same tick now give one daemon and one `Daemon already running for <root>` error. The lockfile is claimed with an exclusive create before the watcher and IPC server start, so the second start is refused up front instead of failing later with a raw `listen EADDRINUSE`, and on macOS/Linux it can no longer take over the first daemon's socket. Closes #2490.
- `nanocoder daemon stop` now ends the daemon process while its MCP servers are still connecting. It used to report success and leave the process running where `status` and `stop` could not see it.
- Fixed file tools writing outside the project through a dangling symlink. A link whose target did not exist yet (for example a cloned repo shipping `notes.md -> ~/.ssh/authorized_keys`) passed the project containment check, so `write_file` or a `file_op` copy onto it created the file at the outside target. Path validation now follows symlinks component by component, including dangling links, link chains and `..` inside a link target, and rejects symlink loops.
- Declining a tool confirmation now ends the turn properly. Before, the app still treated the conversation as running, so any message you typed and queued while the prompt was up stayed stuck in the queue and was never sent. The same happened when cancelling with Escape settled the prompt.
- Deduplicate parse errors when loading an invalid `agents.config.json`. A syntax error in a config file is now reported once with a clear message indicating the file was skipped, instead of repeating across each individual config section. Closes #2250.
- Deprecate the legacy VS Code companion started by `--vscode` (and `/ide`). The VS Code extension now runs the agent itself over ACP, so the WebSocket companion duplicates it and will be removed in a future release. Nanocoder now prints a one-time warning when the companion is enabled, pointing to the sidebar chat, and `--help` marks the flag as deprecated.
- Fixed tool approval, confirmation, and question prompts being hidden while attached to a subagent via `Ctrl+S`. `App` now detaches from `SubagentView` whenever an interactive prompt becomes pending so the prompt is immediately visible and actionable. Closes #2511.
- `diff_edit` now works on files with CRLF line endings. Models send LF, so a multi-line SEARCH block on a CRLF file was refused with `Search block 1 was not found in file`, and REPLACE text that added lines wrote LF lines into the file. Each SEARCH/REPLACE block is now fitted to the file's line endings the same way as `string_replace`. LF files are unchanged, and a multi-line LF block that only matches an LF part of a mixed file is applied as sent. The executor, the validator and the VS Code diff all run the fitted blocks through the same ordered dry run. Closes #1993.
- `diff_edit` now recognizes SEARCH/REPLACE markers only on complete lines, so long `=` underlines and marker-looking text inside file content no longer corrupt an edit. Indented markers and trailing whitespace remain supported. A block with more than one bare `=======` line is refused as ambiguous instead of being split at the first one. Thanks to @NginxL.
- Add opt-in provider, configured-model, and local-tool checks to `/doctor --probe`. Redact credentials, tokens, and query strings from provider and MCP URLs printed by `/doctor` (fixes #1661).

  Route doctor provider probes through the configured proxy and provider CA certificate.
- Update the workspace to `domutils` 4.1.2 to address excessive processing of nested documents and feeds (GHSA-42h4-gpjh-8xhf and GHSA-67qx-9g9r-35qr).
- An unsent draft, its attachments and its undo history are kept when a tool approval, a question or a picker takes the place of the prompt.
- Claude models now use the same `o200k_base` token estimate as other models that have no published tokenizer. Before, they used the Claude 2-era `@anthropic-ai/tokenizer` vocabulary, which miscounts current Claude models. The `@anthropic-ai/tokenizer` dependency is removed. Provider-reported usage is unaffected; only local estimates change, such as compaction token counts and the `/usage` breakdown.
- Fixed `string_replace` and `diff_edit` damaging files that aren't valid UTF-8, such as Latin-1, Windows-1252 or Shift-JIS files. Both tools decode the whole file as UTF-8 and write the whole file back, so every byte that didn't decode was rewritten as U+FFFD, including on lines the edit never touched, and the edit still reported success. They now refuse these files with an error that explains why, the same way they already refuse PDF and DOCX files, and leave the file unchanged. UTF-8 files, including ones with non-ASCII text or a BOM, edit as before. Thanks to @diyaavirmani. Closes #1854.
- `lsp_format_document` now reads `.editorconfig` the way the EditorConfig spec does, so it no longer reformats files to two-space indentation that a project's config says otherwise. Sections with a path, such as `[src/*.ts]`, `[src/**.ts]` or `[**/*.ts]`, now match (a pattern without a `/` still matches at any depth), and a nested `.editorconfig` now overrides only the keys it sets instead of hiding its parents' settings, up to the first file whose preamble says `root = true`. With spaces the indent width comes from `indent_size`, and with tabs from `tab_width`, and `unset` clears a value set by a parent. Closes #2570.
- Ask the terminal for the kitty keyboard protocol on startup (Ink's `kittyKeyboard` auto mode), so Shift+Enter inserts a newline out of the box in terminals that implement it — kitty, WezTerm, and Ghostty. Terminals that do not answer the protocol query are unaffected. The negotiation is configurable via the new `kittyKeyboardMode` preference (`"auto"` default, plus `"enabled"` for terminals whose reply is eaten by an ssh-style transport, and `"disabled"` to write no protocol bytes at all).
- `${VAR:-default}` in `agents.config.json`, MCP config and custom tool `env` now falls back to the default when `VAR` is set but empty (for example `export LOCAL_LLM_URL=`), as in the shell, instead of substituting an empty string. Bare `$VAR` and `${VAR}` still substitute the empty value. Closes #2400.
- Esc before the first output no longer replaces text you have typed since, and it now also puts back the first prompt of a session.
- Pressing Escape now stops the rest of an auto-approved tool batch. Before, cancelling during one tool (say a long `execute_bash`) still let the edits queued behind it run, so `write_file` or `string_replace` could change files after you had cancelled. Tools that did not run get a cancellation result so the saved history stays valid. A reply whose tool calls arrive just after you press Escape, or while auto-compaction runs, also no longer executes them, and a tool approved at the same moment as a cancel is treated as declined.
- `web_search` now escapes markdown in result titles and descriptions, strips Brave's `<strong>` highlight tags, and collapses newlines so a snippet can no longer form a heading, a setext underline or a fake `## N.` result. Each URL is emitted as a single `<...>` autolink with whitespace and angle brackets removed, and results whose URL is not `http` or `https` no longer get a URL line. Previously a result containing `[text](url)`, backticks or newlines could spoof links and inject structure into the output the model reads. Closes #1146.
- Fix Markdown table rendering so escaped pipes stay inside their cells.
- Daemon skill subscriptions on the same event now run side by side instead of one after another. Previously the second subscription waited for the first one's whole agent run, and one that threw skipped the rest. A failing subscription is now logged on its own without affecting the others, and a throw on a cron tick or a debounced file change no longer surfaces as an unhandled rejection in the daemon. The per-subscription concurrency cap is unchanged.
- execute_bash now also refuses raw-disk writes through a pipe or redirect to `/dev/sd*`, `/dev/nvme*`, `/dev/hd*`, `/dev/vd*` and recursive `chmod` on `/` or `~` in any flag position and with any mode. Closes #2682. Thanks to @mehmetalikaner.
- `execute_bash` takes an optional `timeout_seconds`, so a long build, test suite or install is no longer killed at the 2 minute default and a command that should return quickly can be cut short. The value is clamped to 1–300 seconds (the existing 5 minute ceiling), 120 seconds stays the default, and the approval preview shows a non-default limit. A killed command now reports the limit that was applied as `Command timed out after N seconds`, so the model can tell whether raising it is worth another run. Applies to the interactive TUI as well as plain, headless and ACP runs.
- Backspace in `/explorer` now goes up a level. On a directory you have opened it collapses that directory; anywhere else it moves the selection to the parent row. It used to collapse the parent of whatever was highlighted instead, so it did nothing on a top-level directory, hid the directory you had just opened on a nested one, and left the selection on an unrelated row. On Windows it did nothing at all, because it split paths on `/` while the tree builds them with `\`. The tree view's help line now lists the shortcut. Closes #1455.
- Fix `/export` ignoring everything after the first space in a file name. The words after the command (and after `--json`) are joined back into one path, and one pair of quotes around it is dropped, so `/export my notes.md` and `/export "my notes.md"` both write `my notes.md` instead of silently writing to `my` or to a file with quotes in its name. Closes #2635.
- A failed command in the compact transcript shows its exit code, the command and the last lines of its output instead of only `execute_bash failed`, and a command you cancel is shown as cancelled. `!command` results show the exit code too.
- Fixed native tool support detection so genuine server rejection of native tool parameters can retry with XML tools, while invalid function schemas, function-call arguments, and `tool_choice` validation errors are not misclassified as missing native tool support.
- Nanocoder now favours direct, batched reads for known files and avoids creating plan files during lookups in fresh projects. Configured models can start without fetching the model list, and matching ACP sessions reuse the existing client.
- `fetch_url` now blocks the NAT64 local-use prefix `64:ff9b:1::/48`, Teredo addresses (`2001::/32`), and the Azure wire server address `168.63.129.16`. The wire server is rejected as an exact IPv4 address, so it is also refused when embedded in NAT64, 6to4, IPv4-compatible, IPv4-translated, or IPv4-mapped IPv6 forms. The rest of `2001::/16` such as `2001:db8::/32` and `2001:4860::/32`, and the NAT64 well-known prefix `64:ff9b::/96`, are unaffected, so public addresses in those forms still work. Closes #2694. Thanks to @mehmetalikaner.
- `fetch_url` checks a host's address again as it connects, so a name that switches to an internal address after the first check (DNS rebinding) is refused. This does not apply behind an `HTTP_PROXY` or `HTTPS_PROXY`, where the proxy resolves the name. Pages that answer `HEAD` normally but redirect `GET` now load instead of failing with `HTTP 302`.
- `fetch_url` and the browser tool now refuse IPv6 addresses that carry an internal IPv4 address: IPv4-compatible (`[::127.0.0.1]`), IPv4-translated (`[::ffff:0:7f00:1]`), NAT64 (`[64:ff9b::7f00:1]`) and 6to4 (`[2002:7f00:1::]`) forms, alongside the IPv4-mapped form that was already blocked. The embedded address is checked like any other IPv4 address, so the same forms around a public address still work. They also refuse the reserved IPv4 ranges 192.0.0.0/24, 198.18.0.0/15, 224.0.0.0/4 (multicast) and 240.0.0.0/4 (which includes 255.255.255.255). The check applies to URLs and to the addresses a hostname resolves to. Closes #1942.
- `/init` now recognises folders and path patterns such as `src/utils` and `docs/*` on Windows. The file scanner returned paths with `\`, which the project analyzer and the AGENTS.md generator never matched. Closes #2345.
- Guard file-op move source in system directories (not just the destination), and keep copy source unrestricted. The shared `validatePathPair` validator now: (1) rejects a move source inside a system directory (since rename() writes to the source directory), while (2) leaving copy source unrestricted — only the destination is guarded for copy operations. The system-directory write guard now lives in the shared path validator instead of only in `write_file`, so `write_file`, `string_replace`, `diff_edit`, `file_op` and `lsp_format_document` all refuse writes to `/etc`, `/sys`, `/proc`, `/dev`, `/boot`, `C:\Windows`, and `C:\Program Files`. A new serial test in `source/utils/path-validators.spec.ts` asserts the move-source guard and the copy-source-not-guarded behavior.
- The daemon file watcher now respects the workspace's `.gitignore` (and `.nanocoderignore` / default build directories via `loadGitignore`) in addition to `.git`, `node_modules`, and `.nanocoder`, so build output in ignored directories such as `dist/`, `build/`, `.next/`, `.venv/`, and `target/` no longer triggers `file.changed` runs. Closes #2491.
- `find_files` no longer fails when a filename contains a newline. The file list is now read from ripgrep with NUL separators, so such a name stays one path instead of being cut in two and handed to the resolver as a fragment. Closes #2479.
- `find_files` accepts a pattern with a trailing slash and explains an empty or absolute pattern instead of reporting that nothing was found.
- `/firewall` now says in plain words what it does (block or warn about edits that delete tests, change exported signatures, add `any` types or touch protected paths) and lists its `enable` and `disable` shorthands everywhere it lists subcommands, including the unknown-subcommand error. The `/firewall` status view now takes its colours from the active theme instead of fixed terminal greens, reds and yellows.
- Fixed three gaps in the mutation firewall. In `lenient` mode the violations were computed and then thrown away, so lenient did nothing; they are now appended to the tool result, so the model sees them, and shown as a warning in the chat. `protectedPatterns` were matched against the process working directory rather than the session's, so a pattern could miss or wrongly match after a `cd` in bash or in an ACP session; relative paths now resolve the way the file tools resolve them, and patterns match from the project root. `file_op` `delete`, `move` and `copy` skipped the firewall entirely; they now respect `protectedPatterns`.
- Reject custom tool placeholders inside POSIX arithmetic/test contexts (`$(( ))`, `(( ))`, `[[ ]]`), `$[ ]`, `let` arguments, array subscripts and `declare -i` variables, preventing command injection via arithmetic re-expansion.

  Fixes #2331.
- Fix checkpoint restores and ACP action reverts when Nanocoder is launched from a Git repository subfolder. Tracked file paths now resolve from the launch directory, so restores recover the correct file contents.
- Use the configured clipboard route for model IDs and report when text exceeds the terminal clipboard limit.
- Use the same editor launcher for configuration wizards and /setup-config. Support editor arguments and quoted executable paths, prefer VISUAL over EDITOR, pass config paths literally, and restore terminal raw mode after editing.

  Behavior changes: the default editor for `/setup-config` is now `nano` (was `vi`), and both `/setup-config` and the wizards prefer `VISUAL` over `EDITOR`. On Windows the editor is resolved via PATHEXT and `.cmd`/`.bat` shims (such as VS Code's `code`) are launched through cmd.exe with quoted arguments.
- Clamp `find_files` and `search_file_contents` result limits to whole numbers between 1 and the maximum, falling back to the default for invalid values, so an invalid limit no longer reports that nothing was found. Closes #2449.
- Keep unmatched quotes and commas inside quoted inline array items in custom command frontmatter.
- Preserve the commit hash in `git_commit` output for branch names containing slashes or dots, root commits, and detached HEAD states. Closes #2447.
- Stop `git_status` from reporting a rebase in progress after the rebase has finished, and report it while a rebase is paused.
- The read-only git tools (`git_status`, `git_diff`, `git_log`) no longer run commands named in the repository's git config: `clean`, `process` and `smudge` filters, submodule filters, and `gpg.program` through `log.showSignature`. File tools now ask before writing under `.git/` in auto-accept and architect mode, including through a symlink. `git_status` and `git_diff` no longer report uncommitted edits inside a submodule, only a changed submodule commit.
- Fix `/memory accept` writing accepted proposals to a detached default store when `options.memoryManager` is provided to `createMemoryCommand`. The command now correctly binds `SummarizerService` to the injected memory manager. Closes #1713.
- Fixed the nano-profile architect-mode system prompt, whose "TASK APPROACH — ARCHITECT MODE" heading was stored with an invalid UTF-8 byte and reached the model as a replacement character. A new test checks that every prompt section file is valid UTF-8.
- Surface config, hook, formatter, and plugin warnings to `stderr` in `run` / `--plain` mode and include them in `--json` reports as `warnings[]`. Also preserve underlying JSON syntax and parse diagnostics when loading `agents.config.json` rather than collapsing them into "No providers configured". In the interactive TUI, a broken JSON configuration now displays the syntax or parse error directly instead of silently falling back to the setup wizard. Closes #1652.
- Fix chunked arrow+Enter input in `StyledSelectInput` so keys arriving in the same stdin chunk (such as Down followed by Enter on tool approval and folder trust prompts) select the updated item instead of the stale default option.
- Format token counts using an explicit `en-US` locale so thousands grouping is consistent across machine locales.
- Fix `/update` picking the wrong updater: npm installs under a Homebrew Node prefix are no longer detected as Homebrew, pnpm and bun global installs get their own update commands, and `/update` now reports when the installed version did not actually change instead of claiming success — for npm and bun installs only, whose paths are stable (Homebrew and pnpm install into a new versioned directory, so the running process cannot re-read the new version).
- Fix `/usage` Available line when the context limit is unknown or exceeded
- Fixed `lsp_format_document` damaging files that aren't valid UTF-8, such as Latin-1, Windows-1252 or Shift-JIS files. It applied the language server's edits to the file decoded as UTF-8 and wrote the whole file back, so every byte that didn't decode was rewritten as U+FFFD, including outside the edits, and it still reported the file as formatted. It now refuses these files with the same error as `string_replace` and `diff_edit`, before asking the language server for edits, and leaves the file unchanged. `read_file` with `metadata_only` also no longer labels such a file `Encoding: UTF-8`: it reports that the file isn't valid UTF-8. UTF-8 files, including ones with non-ASCII text, format and are labelled as before. Thanks to @diyaavirmani. Closes #1867.
- `--trust full-commit` no longer pushes a fix that touches files which run code. If the fix changes `.github/`, a `.git*` file, another CI system's config, git hook setups, lockfiles, package manager config, build files such as a `Makefile` or `Dockerfile`, a `package.json`'s scripts or dependencies, `.nanocoder/`, `agents.config.json` or `.mcp.json`, the daemon pushes nothing and reports the diagnosis with an error naming those files.
- Fix `pnpm generate:system-prompts` exiting with code 1 and no message. The script now uses `registry.getNativeTools()`, generates variants for the real development modes (mirroring `MODE_EXCLUDED_TOOLS` from `source/tools/tool-manager.ts` instead of the removed `scheduler` mode), and prints the error and exits non-zero if generation fails.
- Reject git_diff bases starting with `-` so a model-supplied base can no longer smuggle git options such as `--output=<file>` into the read-only tool, and pass `--end-of-options` before the revision as defense in depth.
- `git_log` no longer returns the whole history for a negative `count`. Before, `-1` went through to `git log -n -1`, which git treats as no limit. Now `count` becomes a whole number between 1 and 50, and anything that is not a positive number uses the default of 10. The input schema also declares `minimum: 1`.
- `git_log` now accepts a numeric string for `count` (for example `"5"`), using the same limit handling as the search tools.
- `git_log` and `git_pr` no longer garble a commit whose author name contains `|`. The fields of `git log` are now separated by a NUL byte instead of `|`, so a pipe in an author name or subject can no longer shift the email, date and subject. Closes #2480 and #1588.
- Fix `git_log` and the description generated by `git_pr` cutting a commit subject at its first `|` (for example `fix: handle a || b` was shown as `fix: handle a`). The whole subject is now kept.
- `git_log` reports an unknown branch as an error instead of "No commits found", and `git_diff` accepts a base branch that has the same name as a folder.
- `/review` and `/gh-pr-worktree` now recognise the same GitHub remote URLs. `/review` also accepts `http://github.com/...` remotes. `/gh-pr-worktree` also accepts `www.github.com`, `git://` and `ssh://` URLs without a `git@` user, URLs with an SSH port, and scp-style remotes with any user name.
- Fix a glob in a skill subscription's `paths` or `branches`, a formatter's `match`, or a lifecycle hook's file filter being able to stall the daemon or agent loop. These globs were compiled to a backtracking regex, so a pattern with several `*` could take minutes to match one long path. They now use the same matcher as file search, which runs in linear time. Spaces around `{a, b}` alternatives are now ignored, and a pattern over 1,000 characters or with more than 64 brace combinations now matches nothing.
- `NODE_ENV=test` in the environment, from a project `.env` or a CI job, no longer hides every provider and MCP server from your global config folder. The test suite now isolates itself with its own `NANOCODER_SKIP_GLOBAL_CONFIG` flag, which a project `.env` cannot set. Closes #2499.
- Keep `**/` glob matches on directory boundaries so subscriptions, formatters and lifecycle hooks targeting `**/foo.ts` do not also run for `barfoo.ts`. Root-level and nested exact filenames continue to match. Closes #1935.
- Fixed several inaccuracies in `/help`. `/firewall` now appears under Coding & Agent Tools with its usage and subcommands instead of falling into "Other", and the Common Tasks examples show real syntax (`@` file mentions, the `!` shell prefix, custom commands in `.nanocoder/commands/`) in place of placeholder text such as "Fix errors > cargo build". The descriptions for `/privacy`, `/voice` and `/agents` were also brought into line with what the commands accept, so `/agents create` is now listed.
- Fixed lifecycle hooks with `matchPaths` not firing for some spellings of a path. The glob was matched against the path exactly as the model wrote it, so a `pre-tool-use` veto on `src/**` missed `./src/a.ts`, and missed `a.ts` after the model ran `cd src`. Paths are now resolved against the session cwd, the same way the file tools resolve them, and matched relative to the project root, with symlinks and letter case resolved to the real file.
- Lifecycle hooks and formatters no longer hang until their timeout when the command reads stdin. Their stdin is now closed immediately, so `cat`, `jq` and similar commands see EOF instead of waiting for input that never arrives.
- Path-scoped `pre-tool-use` hooks now match the destination of file copy and move operations, so they can veto a copy or move into a protected path. Copy and move hooks also receive `NANOCODER_DESTINATION`.
- A hosted provider configured without any credentials is now rejected at startup, with a message that says to set `apiKey` (any non-empty value if the server doesn't check one) or authentication `headers`, instead of starting and failing with a 401 on the first request. A provider that authenticates through custom `headers` keeps working without an API key; `organizationId` alone is not a credential. The `dummy-key` placeholder is only filled in for local servers such as Ollama and LM Studio, which still start without a key, and the Custom Provider wizard now says the API key is optional only for local servers. Closes #2337.
- Fix HTML entities in assistant messages being decoded wrong: numeric entities for emoji and other characters above U+FFFF (`&#128512;`, `&#x1F600;`) now show the right character, and an escaped entity such as `&amp;lt;` is shown as `&lt;` instead of being decoded a second time. Thanks to @Kidkender. Closes #2325.
- Remove `yaml` and `cli-table3` from the startup import graph by loading them on demand.
- Lazy-load welcome banner and settings preview libraries to reduce startup module loading.
- Starting an interactive session without a terminal on stdin (`nanocoder < /dev/null`) now explains the problem and points at `nanocoder run` instead of printing a stack trace.
- A tool call whose arguments aren't valid JSON, for example one cut off at the output-token limit, no longer makes up to 10 hidden provider requests. The AI SDK answered such a call itself and asked the model again, up to 10 times inside one model call, so those requests were missing from `steps` and `usage` in `nanocoder run --json`, and the retry limits only applied after each hidden batch. The call now comes back to the agent loop after one request. It isn't run or offered for approval, the model is told its arguments weren't valid JSON so it can try again, and the call counts toward `nanocoder.retries.maxRepeatedToolCalls` like a call to an unknown tool. The broken text is no longer replayed to the provider as a double-encoded string. Closes #1855.
- When the provider you saved or requested can't be used, Nanocoder now stops and says why instead of silently sending your prompts to another configured provider and saving that one as your default. With no saved choice it still starts on the first provider that works, tells you why the others were skipped, and doesn't save it until you pick it. Hosts ending in `.lan`, `.internal` and `.home.arpa` now count as local, so self-hosted servers there keep working without an API key.
- Fix the prompt's key hints using `ctrl-x` and `ctrl-o` while the `?` shortcuts overlay and the status line write keys as `Ctrl+X`. The hint under attached images now reads `Ctrl+X remove last`, and the compact tool output hint reads `Ctrl+O expand` / `Ctrl+O compact`.
- The `?` keyboard shortcuts overlay now lists the bindings it was missing: Ctrl+Z / Ctrl+Y undo and redo, Ctrl+← / Ctrl+→ word jumps, picking a queued message with Down and then editing it with Enter or removing it with Delete, PgUp / PgDn and the mouse wheel for scrolling the fullscreen transcript, and Esc returning a prompt to the input when the response hasn't started yet. The task list hint in the status line now reads `Ctrl+T`, matching the overlay, instead of `Ctrl-t`.
- Added source line ranges to file excerpt headers. Closes #1595.
- Bound lifecycle-hook context to platform environment limits while preserving tool-argument keys and JSON shape. Vetoing hooks receive a truncation flag and decide how to handle incomplete context; an action is still blocked if a vetoing hook cannot start. Closes #2011.
- The model database modal now loads on first open, keeping its model fetcher and clipboard dependencies out of the startup module graph. Refs #1775.
- A link that follows a heading, bold text, a list bullet or a table in a reply no longer prints raw colour codes such as `38;2;187;154;247m`.
- `list_directory` no longer says a directory "is empty" when its contents are only ignored or hidden. It now says how many entries were left out and why.
- Local models no longer show a cost in the usage footer, `/review`, ACP, `/usage` or the lifetime `/stats`. Pricing is skipped when the active provider's base URL is local (Ollama, LM Studio), even when a hosted provider on models.dev lists the same model id, such as `gpt-oss:20b`. Pricing lookups also no longer borrow the price of a similarly named model: they match the model id exactly, ignoring case. Context-limit lookups still match by name. Closes #2338.
- Recognize private-network addresses and local container/mDNS hostnames as local providers, enabling the longer inference timeout and connection checks in doctor and the provider wizard.
- Language server messages that contain non-ASCII text are no longer lost, so a file with errors is not reported as clean because one of its messages had an accent or a typographic quote. `lsp_get_diagnostics` now says when the server has not answered instead of "No diagnostics found".
- Fixed LSP file paths and URIs in both directions. `lsp_get_diagnostics` converted URIs from the language server by stripping `file://`, so Windows drive (`file:///C:/src/app.ts` → `/C:/src/app.ts`), UNC and percent-encoded paths (spaces, non-ASCII) came out wrong; they are now converted with `fileURLToPath`. The LSP manager also built URIs by string concatenation, sending unencoded or relative URIs to the server, so diagnostics for files with spaces, non-ASCII, `#` or `%` in their path, or passed as relative paths, were never found; URIs are now built with `pathToFileURL`. Closes #1516.
- Keep configured LSP languages over discovery, with fallback when a configured server fails to start.
- `lsp_format_document` refuses to write when the file changed while the language server was formatting it, instead of applying the edits to the wrong text. Inserts at the same position now keep their order.
- On Windows, stopping a language server now ends the server itself, not only the `.cmd` shim that npm installs it through. A server that ignored the LSP `exit` notification, or one that refused `initialize`, previously kept running after Nanocoder stopped its client. Closes #2340.
- Code blocks now render as code for every fence CommonMark allows. A block opened with an info string (` ```python title="main.py" `, ` ```python:main.py `), a trailing space after the language, a `~~~` fence, or CRLF line endings used to fall through to plain text, so the block's content rendered as prose. The fence also closes only with the same character and at least as many of them, so a ```` ```` ```` block may contain a ` ``` ` line. An unclosed fence runs to the end of the reply, `/copy code` and `/share` use the same rules, and code keeps the indentation of its first line. Thanks to @2648782102.
- Markdown tables without outer pipes and tables indented under a list item now render as tables instead of raw text. Alignment markers in the separator row (`:---`, `:---:`, `---:`) now align the rendered columns, and a table that already fits the terminal is drawn at its natural width instead of being stretched to fill it.
- MCP tool results now keep every content block. Only the first block used to reach the model, so text in later blocks was lost, and a leading image came through as raw base64 JSON. Text blocks are now joined with newlines. Image, audio and binary resource blocks become a short placeholder such as `[image/png, 3 bytes]`. Embedded text resources keep their text, under a `[resource <uri>]` line. Closes #1932.
- Fixed on-demand MCP tool discovery after a server reconnects. When an unhealthy server recovered, Nanocoder registered every one of its tools at once and dropped them from the catalog, so a discovery-mode session ended up sending every schema in every request. A recovered server now goes back into the catalog, and only the tools the model had already loaded come back. Calling a catalog tool before loading it now tells the model to call `load_tool_schema` first, instead of saying the tool does not exist.
- A tool call that an MCP server reports as failed now shows as failed. When a server answered with `isError: true`, the model got the error text but ACP editors still showed the call as `completed`, and `nanocoder run --json` filed the text under `result` instead of `error`. The failure flag now travels with the result; the text the model receives is unchanged.
- MCP servers that paginate `tools/list`, `resources/list` or `prompts/list` now have every page loaded, instead of only the first.
- Fixed an MCP tool loaded on demand taking another server's approval settings when two servers offer the same tool name. The loaded tool now uses the entry of the server its calls go to, so a tool that is always-allowed on one server no longer runs without a prompt on the other. Closes #2599.
- MCP OAuth credential saves no longer overwrite each other when several Nanocoder processes (another terminal, the VS Code extension, a parallel `run`) log in or refresh tokens at the same time. A session whose refresh token was already replaced by another session picks up the new login instead of deleting it.
- Fix `mcpOAuthCredentialKey` stripping a trailing `/` from query parameters on root-path MCP server URLs, preventing credential key collisions between distinct endpoints.

  Existing `mcp-oauth-credentials.json` entries saved before this fix cannot be automatically disambiguated because the original URL is not stored. Users with a root-path MCP server URL whose query string ends in `/` must sign in again with `/mcp login <server>`; any credential already stored under the old truncated key (without the trailing `/`) belongs to that earlier login and should be removed if the non-slash URL is not trusted for it.
- The project MCP config scanner now reports hardcoded `X-API-Key`, `Cookie` and other key, secret or cookie headers, not only `Authorization` and token headers, and warns when credential headers go to a remote server over plain http or ws. A value counts as an environment reference only when Nanocoder would expand it, so `Bearer $GITHUB_TOKEN` (the documented form) no longer triggers a false warning, while `$$TOKEN`, `$lowercase` and a literal `${VAR:-default}` default are reported. Closes #2693.
- When two MCP servers offer a tool with the same name, the one configured first now always handles it. Before, it was whichever server finished connecting last, so the tool and its approval rule could change between launches.
- MCP stdio servers no longer receive the entire parent environment. A server with any `env` configured now gets the MCP SDK's safe default environment plus only the variables listed in its config, so parent API keys and tokens are no longer leaked to the server. Servers supplied by an ACP client with no env entries no longer inherit the parent environment either.

  This is a behaviour change for existing configs that set `env`: proxy, CA and token variables such as `GITHUB_TOKEN` are no longer inherited. To pass a parent variable through, list it explicitly, for example `"GITHUB_TOKEN": "$GITHUB_TOKEN"`. Proxy and certificate variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, plus lowercase `http_proxy`, `https_proxy` and `no_proxy`) are still passed through by default.
- Preserve structured MCP tool results when the server returns no content blocks, including structured error results. Closes #2893.
- Tool calls now honor prompt cancellation, including MCP, URL fetch, and web search requests.
- Fixed an MCP server tool with the same name as a built-in (for example `write_file` from the filesystem server, or `git_commit` from the git server) silently replacing the built-in, including its approval rules, so `git_commit` stopped prompting in auto-accept. If that server then went unhealthy or disconnected, the built-in was removed for the rest of the session. Built-in and custom tools now always win: the colliding MCP tool is skipped with a startup warning, and an unhealthy or disconnected server only removes the tools it registered. Thanks to @diyaavirmani. Closes #1853.
- Forward configured `headers` (such as `Authorization`) when connecting to WebSocket MCP servers, and preserve headers for `websocket` servers in the Custom MCP Server wizard. Closes #2330.
- Fix `/memory propose` offering recalled memories and matched skills as new proposals: the injected `<turn-context>` block is now stripped before messages are scanned, and proposals already matching a saved memory are skipped. Saving matching content now refreshes the existing entry (timestamp, git snapshot and explicit category, keeping its id) instead of adding a copy, so accepting a proposal cannot store a second copy. `/memory add` and `/memory accept` now say when a memory was already saved. Closes #2355.
- Adding a second `@` file or resource mention no longer corrupts an earlier one that shares its prefix (for example `@app.ts` after `[@app.tsx]`), which left the first file out of the prompt. Closes #2472.
- Emit a clear error message instead of throwing an unhandled TypeError when a `modeProviders` entry references a provider that lacks a `models` list in `agents.config.json`. Closes #2251.
- The models.dev cache now lives in each platform's cache directory: `~/Library/Caches/nanocoder` on macOS and `%LOCALAPPDATA%\nanocoder\cache` on Windows. Before, it was in `~/.cache/nanocoder` on every platform. Linux is unchanged, and `XDG_CACHE_HOME` is still honoured on every platform when set. On macOS and Windows the model database is downloaded once more after upgrading, and the old `~/.cache/nanocoder/models.json` can be deleted.
- When models.dev cannot be reached, an expired models cache is now used as the offline fallback instead of being thrown away, so pricing, context limits and image support keep working offline. The next start with models.dev reachable fetches fresh data and replaces it. Closes #2514.
- Fixes for named configuration profiles:

  - `config show` now reports `nanocoder.defaultMode` from the active profile (the profile layer, not built-in) when the profile sets `mode`; an invalid profile mode falls back to the project/global default.
  - MCP servers declared in `nanocoder.profiles.<name>.mcpServers` are now loaded when the profile is active (between env and project precedence), instead of being silently ignored.
  - `docs/configuration/index.md`: the profile example's nonexistent `contextLimit` key is replaced with `retries`.
  - Directory-trust fingerprint version bumped to 2 (top-level `mode` and `firewall` are now fingerprinted, and profile `mcpServers` are fingerprinted too). Every previously trusted folder is re-asked once — recheck reason "upgrade" ("needs re-approval after the upgrade") — because old entries are version 1 and the version check is exact, not only folders using `mode` or `firewall`. Folders trusted after the bump record version 2 and skip the one-time re-prompt. The daemon and `--plain` share the same trust gate, so they refuse to start in a previously trusted folder until it is re-trusted.
  - `loadHierarchicalConfig` no longer throws when the active profile is removed mid-session; it falls back to the files instead.
- Fix `config show` to report the source of the first valid default mode and list the overridden values. The `agents.config.json` schema and MCP configuration guide now recognize servers defined in named profiles, and `config show` explains where profiles fit in the merge order. Profile servers require a non-empty command for stdio (the default) or a non-empty URL for HTTP and WebSocket.
- Fix a nested `.gitignore` re-including a directory excluded by `.nanocoderignore` in `find_files` results, including after a `cd` into a subdirectory, where a `.gitignore` between the project root and the current directory could also re-include its files. `.nanocoderignore` is now the last layer for directories too, so its exclusions hold and a directory its `!` rules re-include keeps its subdirectories.
- Replies and boxes fit terminals of 42 columns or fewer instead of losing the end of each line and breaking their borders.
- `list_directory` and the `/explorer` file tree now respect a `.gitignore` inside a subdirectory, the way git, `find_files` and `search_file_contents` already do. Files a package ignores for itself, such as `generated/` or `.turbo/` in a monorepo, are no longer listed to the model or shown in the explorer. Thanks to @inahus99. Closes #2353.
- Fix ACP sessions and subagents treating a provider reply with no choices as a finished turn. An ACP prompt ended normally with nothing said, and a subagent handed its parent an empty answer marked as a success. Both now report "No response received from model" as an error, as the TUI and `--plain` already did.
- A null or nameless entry in `providers`, including a profile's, no longer crashes startup: invalid entries are skipped with a clear message naming the entry and its config file, and the valid providers still load.
- Cache preference and agent configuration reads to avoid repeated synchronous file reads and JSON parsing. Preserve immediate settings updates through cache invalidation and preference subscriptions.
- Installing into a project with npm no longer pulls in a second copy of Ink, which left the tabs in the MCP wizard and `/model-database` unresponsive and printed peer-dependency warnings. The published package now requires cross-spawn 7.1.2 or later, and Node.js 22.19 or later, which its HTTP library already needed.
- `/copy`, `/copy code` and `/commit --copy` now fall back to the OSC 52 terminal escape sequence when the system clipboard fails, and also send it over SSH, so copying works from remote and headless sessions. The message says when the terminal route was used, because the terminal cannot confirm it. Over SSH, when only the remote machine's clipboard could be set, the message says so. GNU screen gets the sequence in short DCS chunks.
- Repair sessions that end with unanswered tool calls so resume no longer fails.
- Interrupting a streaming reply with Esc no longer throws away what the model had already written: the partial text stays on screen and in the history, so the next request has the assistant turn to refer back to.
- Pasting now works in every text field, not just the main prompt. The terminal's bracketed-paste payload is lifted off stdin before Ink sees it and handed to whoever subscribes, and only the main prompt did, so a paste into the MCP and provider wizards, the settings panels, the `ask_user` prompt or the architect review's revise box was silently dropped. The shared text input now takes the paste whenever it has focus and inserts it at the caret; the main prompt keeps its own handling, which collapses long pastes into placeholders. Closes #1456.
- Fixed a paste whose text contains the terminal's own end-of-paste bytes being cut short, with the rest arriving as stray keystrokes. Where the chunk shows a later end marker with no paste starting in between, the earlier one is now read as part of the text. Closes #1433.
- Multi-line pastes reach the model with ordinary newlines instead of bare carriage returns, and pasting one copied line with its line break no longer collapses it into a placeholder.
- Output is no longer cut off when it goes to a pipe with a slow reader. `run --json`, `review`, `config list --json`, `--help` and the other commands now wait until everything has been read before exiting, and exit with an error if the reader stops reading for 30 seconds.
- Fix `--plain` / `nanocoder run` usage totals turning into `NaN` or `Infinity` when a provider reports a broken token count. A non-finite field is now treated as missing, as the TUI and ACP already did: the `--json` report's `usage` block only counts real numbers, and is left out when a provider reports nothing usable.
- Fix `filesChanged` in the `--json` report. It now counts only tool calls that succeeded, so a failed edit no longer lists a file it never touched. It includes `file_op` (the paths a delete, move or copy changed), and it keeps relative paths such as `../x` that the tool accepted instead of dropping them. The report and ACP timeline checkpoints now read the same list of file-editing tools.
- Fix the plain runtime (`nanocoder run` with `--plain`, `--json`, in CI or with piped input) running a whole batch of tool calls on approval decided before any of them ran. Approval is now re-checked right before each call, as the interactive runtime does, so two `file_op` moves onto the same new file in one response stop with "tool approval required" before the second one overwrites the first. Thanks to @SamanPandey-in. Closes #2600.
- Leave `<think>` blocks out of the final answer of `--plain` runs and subagents, so `--json-schema` can validate it.
- Fix `--plain` / `nanocoder run` ignoring tune's model parameters (`temperature`, `maxTokens`, reasoning settings and the rest). When tune is enabled they are now sent to the model, as the TUI already did.
- Approving a plan in Plan Mode now switches to the model configured for normal mode via `nanocoder.modeProviders`, the same as pressing Shift+Tab. Before, the mode changed but the current model stayed, so the plan was implemented by the plan-mode model — typically the cheap planner rather than the model intended to do the work. Closes #2508.
- In the main conversation, a tool call that fails its schema or validator is rejected before the approval dialog. The model receives the validation error as the tool result, and the chat shows a one-line notice instead of asking you to approve a call that cannot run. The turn stays busy while that check runs, and cancelling it stops the wait and cancels that call plus every later call in the turn.
- A typo in `nanocoder-preferences.json` no longer erases your preferences and trusted folders on the next run. Nanocoder says the file is not valid JSON, runs with the defaults and leaves it alone until it is fixed.
- Preserve markup such as `<kbd>` and `<T>` in assistant replies that include tool calls.
- Preserve an existing UTF-8 BOM and line endings when `write_file` overwrites a file. Thanks to @pfalor. Closes #2780.
- Cost estimates use the price of the provider you configured, and otherwise that of the company that makes the model. Before, they used whichever models.dev listing had the largest context window, often a reseller's mark-up or a $0 flat-rate plan. The first turn no longer waits for the models.dev download: with an unreachable models.dev and no cached copy, a run could hang.
- Prompt history is now saved with owner-only (`0600`) permissions, and saving tightens the permissions of existing history files.
- Report the local calendar date in the system prompt instead of the UTC one, so users no longer see tomorrow's date (west of UTC, in the evening) or yesterday's (east of UTC, after midnight).
- Forward complete streamed events immediately instead of retaining their last characters until the provider sends another chunk. Keep repairing malformed DONE markers across chunk boundaries.
- Fix `diff_edit` accepting a multi-block edit during validation when an earlier replacement makes a later SEARCH block missing or ambiguous. Validation now dry-runs the same ordered replacements as execution and reports the failing block before approval, without changing the file. Closes #2235.
- Stop stream token callbacks once a chat request is cancelled. Text buffered at the moment of the cancel is still delivered, so the interrupted reply that is kept is complete.
- Preserve exact Git output bytes and decode subprocess output only after all chunks arrive, avoiding corrupted UTF-8 at stream boundaries.
- Make language-server discovery asynchronous and de-duplicate executable checks to avoid blocking the startup event loop. Automatic discovery can now be disabled with `nanocoder.lsp.autoDiscover` or `NANOCODER_LSP=off` while explicitly configured servers remain available. Closes #1774.
- `<think>` is only stripped where it is reasoning: a tag inside a tool-call argument (XML, `<function=name>` or JSON) is file content and survives, while call-shaped text inside reasoning is removed with it so it is never run. A reasoning block that mentions the tag again stays one block and an unclosed one still suppresses the rest of the reply, so unfinished reasoning can never run. A reply that only mentions the tag, in a sentence or in code, is no longer cut off there, in the terminal, `nanocoder run` or an editor. The interactive frontend, which pre-strips the reply, now uses the same tool-call-aware pass.
- Apply configured model pricing overrides to subagent usage records and document provider pricing overrides alongside other provider settings.
- Preserve file visibility from earlier ranged reads when search results add more visible lines, and allow safely recreating a file deleted before a new write request.
- Hide console windows when launching the daemon, CI fix runner, lifecycle hooks, and taskkill on Windows.
- An answer that shows a tool call, or any XML or JSON, is no longer taken for one. With a model that has native tool calling, calls in a code block or inline code stay text, markup that names no available tool stays in the answer, and a call written between prose always asks before it runs, in every mode. Models running without native tool calling work as before.
- Fix `read_file` on `.ipynb` notebooks calling an unimported `getProjectRoot()`, which broke the build; notebook paths are now checked against the working roots like every other read.
- `read_file` now refuses binary files such as images, archives and compiled output with a clear "binary file" message, instead of returning a block of replacement and control characters to the model. A file is treated as binary when a NUL byte appears in its first 8,000 characters. PDF and DOCX files still convert to text, and `metadata_only` still works on binary files. UTF-16 text files contain NUL bytes, so they are now rejected as binary as well.
- Report an error instead of marking a file read when `read_file` starts beyond EOF. Closes #2008.
- An empty or corrupt `daemon.json` lockfile is now treated as stale and removed (after a short grace period), so `nanocoder daemon start` can recover instead of getting stuck.
- Compact tool summaries ("Ran 2 commands", "Made 3 edits") no longer stay indented for the rest of the session after the first response that included reasoning. They are indented beneath a Thought only when the latest turn actually had one, so after switching to a non-thinking model they render flat again.
- Fix Enter submitting the old draft instead of the recalled prompt when ↑ and Enter reach the prompt together (a fast double press or a terminal that batches keys). A key typed straight after a history recall or a completion also edited the old text. Both now act on the text the prompt shows.
- `redactSecrets`, the pass over text the CI investigator, the PR reviewer and `/share` post publicly, now masks ten more credential shapes: `Authorization: Bearer` tokens, npm and Hugging Face tokens, AWS secret access keys written next to their name, Azure storage `AccountKey`, the password in a `scheme://user:password@host` URL, Twilio `SK` SIDs and SendGrid `SG.` keys. Environment variables named like `DB_PASS`, `MYSQL_PWD`, `NPM_AUTH` or `AWS_CREDENTIALS` are masked too, while `PWD` itself stays readable. Closes #2328.
- Secret redaction in `nanocoder verify` and CI-watch output now also masks Google API keys (`AIza...`), GitLab tokens (`glpat-`, `gldt-`, `glrt-`, `glptt-`, `glsoat-`), Stripe secret and restricted keys (`sk_live_`, `rk_live_`, `sk_test_`, `rk_test_`) and JWTs, alongside the GitHub, OpenAI/Anthropic, AWS and Slack shapes it already caught.
- Refresh the model suggestions for new providers, including MiniMax M4, GLM 5.4, Gemini 4 and GPT-6.2 Sol. Keep existing provider configurations and manually chosen IDs unchanged.
- Prompt history no longer migrates the plain-text formats used before 1.27.0. A `.nano-coder-history` still in one of them is moved aside to `.nano-coder-history.corrupt`, as a corrupt history file is, so its prompts stay recoverable and a fresh history starts. An empty history file is read as empty history. The deprecated `buildConfigObject` wizard helper is removed as well. Closes #2631.
- Removed the leftover `__xml_validation_error__` handling, since nothing creates that marker any more and XML the parser rejects already goes through the malformed tool-call retry. Closes #1300. `processToolUse` now returns an error result for an unknown tool or an uninitialized tool registry instead of throwing, so post-tool-use hooks also run for those failures. Closes #1303.
- `/repomap` now maps the project root instead of the process working directory, so it shows the right project in ACP sessions. It also checks each file's size before reading it, so large generated or vendored files are skipped without being read in full, and `maxFileBytes` now counts bytes rather than characters. Cron labels in `/schedule` and skill subscriptions no longer garble lists: `0,30 9 * * *` now reads "daily at 9:00, 9:30" instead of "daily at 9:0,30", and hour or minute ranges such as `0 9-17 * * *` show the raw expression instead of a wrong time.
- An XML tool call that is never closed, or that leaves a parameter open, now goes back to the model as a malformed tool call so it can retry. Before, an unclosed call ended the turn with the raw XML as the reply, and a call with a parameter left open ran with that argument missing. Only calls to the tools offered to the model are checked. Code, prose that mentions a call, and XML inside another call's arguments are left alone, and a reply cut off at the output limit is still handled as a truncated turn. This applies to the interactive UI, `--plain`, ACP and subagents.
- `/resume` and the session picker now switch to the resumed session's provider and model. Before, they only changed the provider and model labels and kept the current client, so replies still came from the previous model but were labelled, saved and recorded in `/stats` under the resumed one. If the session's provider is no longer configured, Nanocoder shows an error and stays on the current model, and the labels match it. Closes #1856.
- `/retry` no longer re-sends the prompt on the current model when it cannot use an argument. `--model=<id>` and `--provider=<name>` now work; an unknown argument, a flag with no value, or `--provider` without `--model` shows the usage and re-sends nothing.
- `/retry --model` and `/retry --provider` run the turn on the model you picked, with its name on the reply and in usage. Before, a retry on another provider could still go to the old one, and a reply from the new model was labelled with the old name.
- Make `/retry` replace its previous attempt in conversation history and skip shell output and internal notices when choosing the prompt. After plan approval, retry the implementation and remind the model to reread files before editing because previous changes remain on disk. Closes #2352.
- The `execute_bash` delete guard now follows a `cd` or `pushd` earlier in the same command. `cd ~ && rm -rf ..` was allowed because `..` was read without knowing the working directory; it is now resolved against the directory the command moved to, so it is blocked like `rm -rf ~/..`. Relative cleanups after a `cd` into a project (`cd ~/project && rm -rf node_modules`) stay allowed.
- `execute_bash` now blocks recursive force deletes of the directory that holds every user's home, not just the home directory itself. `rm -rf ~/..`, `rm -rf ~/../..`, `rm -rf $HOME/..`, `rm -rf ${HOME}/..`, `rm -rf /home/user/..` and `rm -rf /Users/alice/..` are refused, along with `rm -rf /home`, `rm -rf /Users`, and another account's home via `rm -rf ~user` or `rm -rf ~user/..`. Home references are expanded and `..` segments resolved before the guard compares, so the parent of a non-standard home directory is covered too. Ordinary cleanups such as `rm -rf ~/project` and `rm -rf /tmp/build` stay allowed. Closes #1990.
- Block every common spelling of a recursive force delete of `/` in the `execute_bash` safety check. Only the exact text `rm -rf /` was refused before, so `rm -fr /`, `rm -r -f /`, `rm -Rf /`, `rm --recursive --force /` and `rm -rf --no-preserve-root /` reached the shell, as did `rm -rf ~`, `rm -rf $HOME` and `rm -rf /*`. The flags are now parsed in any order and grouping, and the target is resolved too, so `/*/*`, `/*/`, `/.`, `/..` and line-continuation forms are caught while ordinary cleanups such as `rm -rf node_modules` or `rm -rf ~/project/dist` are still allowed. Closes #1938.
- Fix `nanocoder run` printing the version or the help and exiting 0 without running when the prompt contains `-v`, `--version`, `-h` or `--help` (e.g. `nanocoder run go test -v`). These flags now only count before `run`; after it they are prompt text. The one exception is `nanocoder run --help` (or `-h`) with nothing else after `run`, which still prints the help instead of starting a run. Closes #2315.
- Allow run sessions to be saved and resumed with --save-session, --continue, or --resume, and include the session ID in the JSON output of a saved run. The short forms `-c` and `-r` go before the prompt, so `run why does gcc -c fail` stays a question. `run --continue` only continues sessions a run saved, and resumed history never ends on a tool call without a result.
- Reject malformed daemon IPC requests without crashing, and keep the connection available for subsequent valid requests.
- With `nanocoder.sandbox` on, auto-commit now commits only in the project's own repository, because a sandboxed command could create a nested repository whose git hooks then ran outside the jail. The macOS jail also denies `launchctl` and creating launchd jobs.
- Close a way out of the OS sandbox: a sandboxed `execute_bash` could write `.git/config` (for example `core.fsmonitor`) or a git hook, and the next auto-approved `git_status` or `git_diff` ran it outside the jail. With `nanocoder.sandbox` on, `.git`, `.nanocoder/`, `agents.config.json` and `.mcp.json` are now read-only inside the jail and cannot be created there, so git commands that write the repo must go through the git tools. The macOS jail also denies Apple Events and LaunchServices (`open`, `osascript`), and the Linux jail hides `/run/user/<uid>` and the Docker, Podman and system D-Bus sockets. Separately, nanocoder's read-only git calls now run with `core.fsmonitor` and hooks disabled, and `git_diff` ignores external diff and textconv drivers.
- The `agents.config.json` JSON schema now accepts `nanocoder.verify` (`trustLevel`, `pollIntervalMs`, `maxPollIntervalMs`). The loader already read it and the docs described it, but the schema rejected it, so editors flagged a working, documented key as an error.
- A skill bundle's scoped tools can no longer be run by the main conversation. They were already left out of the tools offered to the model, but a call that named one still ran; it is now refused as not available, in the TUI, `--plain` and ACP alike. The bundle's own subagent still has them.
- `find_files` and `search_file_contents` now apply the project root's `.gitignore` and `.nanocoderignore` after a `cd` into a subdirectory, and `search_file_contents` no longer fails when given a path above the current directory, such as the project root. Closes #2471.
- `search_file_contents` treats a negative or non-numeric `contextLines` as `0`, so it no longer marks the whole file as read, and rounds a fractional one down instead of failing in ripgrep. Closes #2378.
- `search_file_contents` returns matches on lines that are not valid UTF-8, such as Latin-1 text, instead of dropping them, and a file-name `include` such as `*.ts` no longer returns files hidden by a nested `.gitignore`.
- Fixed `search_file_contents` searching outside the project through a symlink. Its `path` argument was only checked lexically, and ripgrep follows a symlink named on its command line, so `path: "link"` with `link -> ~` grepped the home directory. The path now goes through the same symlink-aware check as `read_file` and `list_directory`.
- Autosave no longer reads and parses the whole session file before every save. After the first save of a session, it takes the title, pin and other details from the session index and the messages from memory, so long sessions with large tool output save faster. The first save after start or resume still reads the full file, so a corrupt session is still backed up before it is replaced. Resuming a session now records the access time in the index instead of rewriting the whole session file. Closes #2494.
- Match session `workingDirectory` filters case-insensitively on Windows and ignore trailing separators by reusing `normalizeForCompare` in `SessionManager.listSessions`, fixing `/resume last` and `--continue` when the working directory casing differs. Closes #1934.
- Fix `find_files` and `search_file_contents` searching the project root instead of the current directory after a `cd` into a subdirectory, when the project was opened through a symlinked path. Bash reports the physical directory after a `cd`, and comparing it with the symlinked project root by spelling treated it as outside the project.
- Add session deletion and pinning to the `/resume` selector (Ctrl+D / Ctrl+P) and through `/resume delete` and `/resume pin`. Deleting the current session now waits for autosave before removing it, and `/resume delete` requires `--force` to delete the live session.
- The session index rebuild no longer lists a session file whose inner `id` differs from its file name, which could not be resumed (`loadSession` returned null). Closes #2686.
- Saving a session over a file that cannot be read no longer drops its pin, creation time or chosen title. The CLI's autosave (through `createSession`) and the ACP save path now take `pinned`, `createdAt`, and a renamed or generated title with its flag from the session's index entry. A value the caller passes still wins.
- Two Nanocoder windows, or two `nanocoder run --continue`, on the same session no longer erase each other's messages. Closing an idle window leaves the session as it is, a window with new turns of its own continues in a forked session and says so, and overlapping runs add their turns one after the other.
- `nanocoder share` now redacts the provider and model labels and every tool-call id and name, not just the message text and tool arguments. A credential used to build a provider entry, an MCP server name or a tool-call id was written to the shared file as-is, and the notice beside it could still say no secrets were found. Redaction is now a single pass over the finished payload, so a field added to it later is covered too.
- Fixed the `?` keyboard shortcuts overlay running off the bottom of short terminals. It now shows only as many shortcuts as fit, keeps the close hint and lower border on screen, and scrolls with Up/Down and PgUp/PgDn. While it is open, the live task list and other status panels around the prompt are hidden so the overlay has room, and PgUp/PgDn scroll only the overlay, not the chat behind it. Closes #1813.
- Fixed markdown table rendering shifting cells left when a row or header contains empty cells. Thanks to @OMEE-Y. Closes #2324
- Fixed Escape not fully cancelling a turn. Each turn could end up with two abort controllers, so the checks that run after the turn missed the cancel: a cancelled plan-mode turn could still save a fallback plan and open the plan review, a cancelled architect turn could still open the checkpoint review, and pressing Escape while project memories were being recalled did not stop the model call that followed. A turn now has a single controller, and every one of these checks sees the cancel.
- `nanocoder skills` no longer loads Ink and React. Loading a bundle's custom tools pulled in the tool-call formatter component, so `nanocoder skills add` paid for the whole TUI stack on startup. The formatter is now loaded the first time a custom tool call is displayed.
- Built-in slash commands no longer treat an attached VS Code editor selection as arguments. With the extension connected, `/resume`, `/retry --model`, `/checkpoint load`, `/compact` and the other built-ins read the selection that follows the prompt as extra words. So `/resume` with a selection tried to resume a session named after it instead of opening the picker. Custom commands and MCP prompts still receive the full message.
- Built-in slash commands now run whatever case you type them in: `/Status`, `/COMPACT` and `/Setup-MCP` work like their lowercase forms. Before, only `/resume`, `/sessions`, `/history` and `/retry` accepted other cases, and every other command reported `Unknown command`. Custom commands and MCP prompts still match their exact name. `/sessions` and `/history` are now ordinary aliases of `/resume`, so a fully typed `/sessions` completes to itself in the slash menu like the other old names.
- Several fixes from a manual pass over skills, subagents, the daemon, checkpoints and reviews:

  - `nanocoder daemon install` sets up a service that works. It runs nanocoder by its full path with your `PATH` saved, so it starts after login on macOS and Linux; it is started again after a crash, stays stopped after `nanocoder daemon stop`, and `nanocoder daemon uninstall` stops it. Run `nanocoder daemon install` again to replace a service installed by an earlier version. The new `nanocoder daemon start --foreground` keeps the daemon attached to the terminal, for use under a process manager.
  - `/rewind` puts the rewound prompt back into the input again, instead of losing it.
  - `/review` with no target reviews your uncommitted changes when the branch has no upstream and no commits of its own, instead of stopping with a question. `/review quick` does the same instead of reporting no changes, and says when untracked files were left out.
  - Warnings about a subagent overriding another, and errors from broken subagent files, are no longer reported twice at startup.
  - The warnings for a file that could not be captured before an edit now name the file.
- Several fixes from a manual pass over verify, voice, editors, `/tune` and smaller commands:

  - Comments and CI reports from `nanocoder verify` no longer let text written by the model mention people or load images and other media.
  - The files nanocoder writes to `.nanocoder/` no longer make a clean repository look dirty, which stopped `nanocoder swarm` and confused `/review`.
  - Loading the schema of an MCP tool no longer counts as reading external content, so it does not make later approvals stricter.
  - Log lines keep their correlation ids instead of showing `[REDACTED]`.
  - Voice: installing Piper works on Apple silicon, the install prompt shows the right download size, and push-to-talk waits for the recording to be complete before transcribing it.
  - `/explorer` opens the file you pick from a search instead of showing "No matches found".
  - `--no-plain` no longer crashes when stdin is not a terminal, and any `CI` value other than `false` or `0` counts as CI.
  - Editors (ACP): a cancelled turn says so, `nanocoder/startWith` affects only the session it was sent for, and replayed messages carry the time they were sent.
  - VS Code: Settings shows providers from the global config when the project has its own `agents.config.json`, the `@` list leaves out nanocoder's internal file copies, and resumed chats show the original message times.
  - `/tune`: Esc in a sub-menu goes back and keeps your changes, Top K reaches OpenAI-compatible providers, and the notice about tool calls says when JSON or XML was your choice.
  - `/firewall protect` accepts a quoted pattern, and `unprotect` says when a pattern is not on the list.
  - `/init` rejects unknown options, `/memory add -c codingStyle` keeps the category as written, and several image paths in one message are numbered in order.
  - The review header no longer says "completed" when the review still needs a target.
- Fix problems found while smoke testing the release: closing the terminal no longer loses the last messages of a session; `fetch_url` returns source code, JSON and plain text unchanged instead of running them through the HTML converter; Esc inside a setup wizard field goes back one step instead of closing the wizard; pasting works in the MCP environment field, the model search and the `/model` filter; `/model` lists the models a signed-in ChatGPT account offers; two windows no longer overwrite each other's `/stats` counts; startup notices such as an invalid `subscribe:` block are visible on the welcome screen and in the daemon log; `/mcp` and `/doctor` list servers that failed to connect; MCP connection errors no longer show credentials from the server URL; zsh completes flags after a subcommand; and the npm package no longer ships test helpers.
- Several fixes from a manual pass over tools, sandboxing, the browser and background jobs:

  - `run` and `--plain` now start language servers, so `lsp_get_diagnostics` and `lsp_format_document` work there instead of always reporting that no diagnostics source is available.
  - `/tools` lists MCP tools that wait in the on-demand catalog, marked "loads on demand", instead of showing MCP (0) whenever on-demand discovery is active.
  - Ordinary `dd` commands (copying between files, or reading a disk into an image) are no longer refused. Writing onto a raw disk still is, and macOS disk devices (`/dev/diskN`, `/dev/rdiskN`) are now covered too.
  - The warning about credential headers sent over unencrypted HTTP now covers MCP servers from every config source, not only the project's.
  - The voice dependency install prompt defaults to skipping, so pressing Enter no longer starts an install.
  - `/jobs` shows a stopped job as `stopped` instead of a cut-off reason. `/jobs <id>` still shows the full reason.
- Fixes found in a full smoke test:

  - A prompt restored after cancelling a turn no longer comes back into the input after a later tool confirmation.
  - An `[@path]` file mention you have accepted no longer reopens file suggestions or blocks Escape from clearing the input.
  - Slash command suggestions are ranked by how well they match what you typed, so `/h` lists `/help` first.
  - `nanocoder run` no longer prints reasoning blocks as part of the answer, nor the tool-call text of a model running without native tool calling.
  - The context indicator updates straight away after `/context-max`.
  - Log entries keep their fields (provider, model, durations, errors) and report the real version.
  - Each invalid provider entry is reported once, and `nanocoder config` prints these warnings on stderr.
  - `/profile --clear` switches back to the model in use before the profile.
  - The setup wizard no longer says a global config exists when there is only the empty placeholder made at startup.
  - `nanocoder run` says it is waiting when stdin is an open pipe that sends nothing, instead of hanging silently.
  - An authentication failure on a ChatGPT or Copilot provider says how to log in again.
  - `read_file` ignores range arguments that do not apply to the file, so a model that fills in every optional argument (as ChatGPT does) no longer loops on a rejected read.
- Isolate `benchmarks/agent` runs from the user's real config. Each run now gets a temporary config containing only the provider entries it needs, so benchmarking no longer changes saved preferences or runs global hooks. Thanks to @ducanhnguyen223. Closes #1744.
- Fix `nanocoder config show --profile <name>` (spaced form) treating the profile name as a config key. Both `--profile <name>` and `--profile=<name>` now resolve the same profile for `config show`, `diff` and `list`, and a bare `--profile` without a value reports an error instead of silently clearing the selection. Closes #2304.
- The tools a request offers are now sent in the same order every session, and an MCP server going unhealthy no longer takes its tools out of the request. Tool schemas sit in the prefix, directly after the system prompt, so anything that reorders or removes one costs a local backend the entire prefill — the same cost the per-turn context move removed for skills and memories. Two things were doing it: MCP servers connect in parallel, so their tools were registered in whatever order the servers answered in and a session's tool list was ordered differently each run; and an unhealthy server had its tools unregistered and its catalog entries deleted mid-session, changing both the schema array and the `## Available On-Demand MCP Tools` section of the system prompt, then changing them back on recovery. Built-ins keep the order they are declared in, and custom, skill and MCP tools follow in sorted groups. An unhealthy server's tools stay registered and keep their catalog entries, and the tool is still identified as that server's after the client empties its catalog; a call to one is refused with a message saying the server is unreachable and not to retry this turn, and `/tools` marks it `server unreachable`. A server that reconnects having gained a tool still picks it up — registered, or listed in the catalog as unloaded under on-demand discovery — and one whose read-only annotation or schema the server changed is brought up to date, so a tool that has become mutating is no longer auto-approved in auto-accept mode; an unchanged schema keeps its cached digest. Signing out of a server with `/mcp logout` is the one case that does take its tools out: nothing is coming back without another `/mcp login`, so holding them would offer the model tools it can never call and tell it a server is reconnecting when it is not. Prompt-prefix logs now report `append-only` across an MCP outage where they previously reported `tools-changed`. Groundwork for #1574.
- `write_file` now refuses a whole-file overwrite when the file changed after the agent read it, including while approval was pending. A file that reappears at a deleted or moved path must be read before it can be overwritten; creating a file at a path that is still absent needs no read.
- A stats ledger that is corrupt or was written by a newer Nanocoder is no longer wiped on the next flush. The original file is left byte-identical and copied to `stats.json.bak` once, with a single warning that explains how to recover, so lifetime totals stay recoverable. Closes #2206.
- Streamed tokens now reach the UI in ~50ms frames instead of 150ms batches, and the frame interval backs off (up to 400ms) while the event loop is running late, stepping back down once frames land on time again. The loop reading the model stream now yields every 16ms of work instead of every 200ms, so a backlog of buffered chunks no longer blocks keypresses and repaints for up to 200ms at a time. Refs #1582.
- `string_replace` now works on files with CRLF line endings. Models send LF, so a multi-line edit to a CRLF file was refused with `Content not found in file`, and an edit that added lines wrote LF lines into the file. When most of a file's lines end in CRLF, `old_str` and `new_str` are now converted to CRLF before matching and writing. LF files are unchanged, and an LF edit that only matches an LF part of a mixed file is applied as sent. The validator, the terminal preview and the ACP diff shown in editors use the same matching. Closes #1930.
- `string_replace` and `diff_edit` now count overlapping matches when checking that a search string is unique. A needle such as `aa` in `aaa`, or `x\nx` in three repeated lines, previously looked unique and the first match was replaced silently; both tools now reject it as ambiguous until more context is supplied. Closes #2236.
- `string_replace` now rejects a call with a missing or non-string `new_str` before touching the file. Previously the literal text `undefined` was written into the file in place of `old_str`, and on CRLF files the validator reported a misleading "Error reading file" message. An empty `new_str` still deletes the matched text.
- A JSON tool call whose arguments are a stringified object is reported as a malformed tool call, so the model can correct it. Escaped quotes in that string used to hide the call, and the turn ended on the raw JSON instead of running anything. Fixes #2318.
- Strip `<think>...</think>` blocks from auxiliary LLM responses in session title generation, conversation compaction summaries, `/commit`, and auto-commit messages so reasoning models do not leak thinking tags into titles, summaries, or commit messages.
- Read `agents.config.json`, `nanocoder-preferences.json`, `.mcp.json` and markdown frontmatter that start with a UTF-8 BOM instead of silently falling back to defaults, and stop a settings update being dropped when the file has a BOM. Thanks to @Seyamalam. Closes #1931.
- Subagents work on models without native tool calling: the tool definitions and call format are now in their prompt when a provider sets `disableTools`, a model is listed in `disableToolModels`, or `/tune` picks XML or JSON tool calls. Before, they had to guess the syntax.
- The subagent view shows each tool call as one line naming what it did, such as `Read src/app.ts`, instead of the first 100 characters of its output. Replies carry the agent's name rather than "subagent", reasoning folds like in the main chat, and the progress card is shorter and easier to read.
- A `subscribe:` entry with an unknown key, such as `path:` instead of `paths:`, is now reported with a "Did you mean" hint instead of being silently dropped. Before, the typo removed the filter and the trigger fired on every file. Closes #2247.
- `nanocoder daemon install` now rejects control characters in systemd project paths and daemon commands before writing a unit, with a clear error in the terminal. It also keeps trailing path backslashes from continuing into the next directive and quotes custom executable paths. Spaces, percent signs and Unicode paths remain supported. Closes #2307.
- Preserve TypeScript generic types (such as `Promise<Config>` and `Foo<A>`) and inline code spans inside markdown table cells instead of stripping them as HTML tags.
- Every theme's secondary, status (success, error, warning, info, tool) and diff text colours now reach at least 3:1 contrast against their background. 39 colours in 15 themes were darkened or lightened just enough, keeping their hue and saturation, and the theme tests now check these pairs. Closes #2488.
- The agent-eval runner now handles `--help` without starting a benchmark, rejects unknown options, loads fixtures in a stable order, and removes its temporary workspace when interrupted. Closes #1745.
- Handle server-initiated LSP requests without resolving colliding client requests. Workspace configuration and workspace-folder requests receive appropriate responses; unsupported requests receive a method-not-found error. Advertise workspace-folder support, but not workspace-edit support, which the client does not implement.
- Saving a session no longer fails when another Nanocoder process is reading the
  session index on Windows. The atomic write now retries a rename that the
  filesystem refuses because the target is open (EPERM/EBUSY/EACCES) with bounded
  exponential backoff, instead of dropping the index update and leaving the
  session missing from `/resume` until the next start.
- Allow per-model USD pricing overrides for custom providers and identify configured versus catalogue-based cost estimates.
- `/rewind` and ACP timeline revert now restore files byte for byte. Before-images were decoded as UTF-8, so a Latin-1 or other non-UTF-8 file came back with U+FFFD in place of its original bytes, even when the tool call had been refused and never touched it. `_nanocoder/timeline/read` now reports a before-image that is not valid UTF-8 as `unavailable` instead of returning lossy text. Fixes #2653.
- The Together AI template in the `/settings providers` wizard now defaults to `deepseek-ai/DeepSeek-V4.1-Flash-1214`. The previous default, `deepseek-ai/DeepSeek-V4-Pro-0813`, was retired by Together on 2026-12-09, so a new setup that accepted it would fail on its first request. Existing configurations are not changed.
- The tool approval dialog no longer accepts Enter before the call has been checked. The Yes/No choice used to be live from the moment the dialog opened, with "Yes" already highlighted, so pressing Enter while the validator ran or while "Loading preview..." showed approved the tool before you could see what it would do. The dialog now shows "Checking tool call..." or "Loading preview..." until the schema check, validator, and preview are done, and only then shows Yes/No. Escape still cancels at any time. Closes #1407 and #1814.
- Fixed the automatic XML fallback for models that reject native tool calling. When a server refused tools (for example Ollama's "does not support tools"), the error was not recognised, because a refused streamed request only carries the server's message on the stream error. Nanocoder now reads that message, retries the request with XML tool definitions in the system prompt (before, the retry told the model to use XML tool calls without listing any tools), and remembers the model for the rest of the session, so later turns skip the failing request. Errors about tool calls in the conversation history, such as OpenAI's "messages with role 'tool' must be a response to a preceding message with 'tool_calls'", are no longer mistaken for missing tool support, so they show as the real error instead of silently switching the session to XML.
- The newest lines of the conversation stay visible when a tool approval or another panel opens below them. Before, they could be cut off until the next message arrived.
- Fix shortened text sometimes ending in a broken character when the cut landed inside an emoji or other character outside the Basic Multilingual Plane. This affected ACP tool-call titles, tool descriptors in replayed session history, and the line previews for `string_replace` and `write_file`. The cut now stops before the whole character.
- Prevent `truncateToolResult` from cutting UTF-16 surrogate pairs in half, eliminating lone surrogates in truncated output. When a truncation boundary lands between a high and low surrogate, the head boundary steps back by 1 and the tail boundary steps forward by 1, both into the elided middle, so astral characters (such as emojis) stay whole or are dropped entirely.
- `nanocoder trust --list` shows the folders that have saved trust (add `--json` for machine output), and `nanocoder trust --revoke [<path>]` removes the saved trust for the current folder or for a path, including a folder that no longer exists, so it is asked about again. Neither starts Nanocoder in the folder or reads its config. Part of #2563.
- Auto-compaction in the interactive TUI now measures the same capped history that is sent to the model (`sessions.maxMessages`), as `nanocoder run`, `--plain` and subagents already did. Before, a long session could auto-compact because of old messages the cap had already dropped from every request, even though what the model received was well under the threshold.
- The interactive TUI now honours `NO_COLOR` (https://no-color.org) and a new `--no-color` flag. A non-empty `NO_COLOR` turns colour off unless `FORCE_COLOR` is set, and `--no-color` always does. Previously only `--plain` read `NO_COLOR`.
- Count auto-compacted and malformed tool-call retry model calls in `/usage` and `/stats`.
- Fix `/tune`'s XML and JSON tool modes still sending native tools. Picking a text tool mode put the tool definitions into the system prompt, but the request kept sending the native tool list too, so the model saw two different ways to call tools and replies were handled as native turns. The TUI, `--plain`/`run` and ACP sessions now leave native tools off the request whenever tune selects XML or JSON.
- Skills matched for a request and project memories recalled for it now travel at the end of the user's message instead of being appended to the system prompt, so the system prompt and tool schemas stay byte-identical for a whole session. Inference backends only reuse their KV cache for the byte-identical prefix of a request, and because both blocks were derived from the current message, the system block differed on every turn — which meant re-processing the entire context, often tens of thousands of tokens, before each reply. Prompt-prefix logs now report `append-only` where they previously reported `system-changed` on every message, and local backends reuse the cached prefix. Applies to the TUI, `--plain`, ACP and subagents; replayed sessions show the message without the context block, as do `/export`, `/share` and `/checkpoint list`. `/compact` drops the now-stale block from older turns, and `/retry` re-runs the request as it was typed rather than re-wrapping the previous turn's context. Because the block now stays in history, a turn that matches skills (up to three) or recalls memories (about 240 tokens) adds that text to the context permanently until `/compact` or auto-compaction drops it, rather than only for the one request. Groundwork for #1574.
- When the model calls a tool that does not exist, the "Available tools are: …" hint now lists only the tools offered in the current turn. It used to list every registered tool, including ones the mode, tune profile or disabled list hides and scoped skill tools, so a model that picked one from the hint was refused again with "not available in the current mode".
- Fixed update checks treating a stable release and its prerelease as the same version. Users running a prerelease such as `1.2.3-beta.1` are now told when the stable `1.2.3` release is available, and build metadata no longer affects the comparison.
- Upgrade the terminal UI to Ink 8 and React 19.3. This lets the app stop patching Ink: the pnpm patch that exposed raw key sequences is gone, and backspace, forward-delete and the kitty keyboard encodings are handled by Ink itself. Shift+Enter sent as xterm's modifyOtherKeys encoding (`CSI 27;2;13~`) is no longer recognised; every terminal that can distinguish Shift+Enter now does so through the kitty keyboard protocol negotiated at startup, and a terminal keybinding that sends a line feed still works.
- `/usage` no longer shows "—" for Cumulative Session once any call in the session used a model without a price. Unpriced calls are left out of the totals, so the priced calls still add up, and a total that leaves calls out says "(excludes unpriced calls)". In the per-provider breakdown, a provider shows the cost of its priced calls, and "—" only when none of its calls has a price. The totals no longer depend on the active model, so switching to an unpriced or local model keeps them. Free local calls beside an unpriced hosted call leave the total at "—" rather than $0.00. Closes #2390.
- Check an API key against the first selected model before saving a provider through graphical setup. Clients must request verification after consent and can report errors without exposing credentials.
- `nanocoder verify` accepts the same `--provider` and `--model` values as the main command, including names with spaces and the `--provider=<name>` form.
- Reports posted by `nanocoder verify` and the CI fixer no longer hide file paths under the working directory, git author names, or other values of environment variables whose names only contain `PWD`, `AUTH` or `PASS`. `DB_PASS`, `*_PASSWD` and `*_CREDENTIALS` are still masked, and a URL password with no user (`redis://:password@host`) is now masked too.
- Fixed voice input submitting a turn while a modal was open. Ctrl+G push-to-talk and hands-free voice now follow the same gate as the prompt box, so they no longer send a transcript behind `/settings`, the plan review bar, the architect review gate or a live component that captures input.
- The voice plugin now starts its helper commands through `cross-spawn` instead of `child_process.spawn`, so `REC_CMD`, `PLAY_CMD`, `WHISPER_CMD` and `PIPER_CMD` work when they point at a `.cmd` or `.bat` shim on Windows. Node 22 refuses to spawn those files with a bare `spawn` and threw `EINVAL`, which broke recording, playback and transcription on Windows. Fixes #1937.
- Fix the VS Code extension losing session sync on ACP backend process restart or reconnection. When the backend reconnects, the active session is automatically resumed; if the backend cannot resume the session (e.g. process restarted with fresh state), stale webview messages are cleared and the user is informed that the agent process was restarted in a fresh session. Closes #1719.
- Fix the Default mode in the VS Code Settings tab having no effect on new sidebar chat sessions. The extension always started sessions in its own `nanocoder.mode` setting, whose built-in default of Auto-Accept hid the `nanocoder.defaultMode` saved in `agents.config.json`, and the ACP agent ignored `defaultMode` too. ACP sessions now start in the session folder's `defaultMode` (project config first, then global), falling back to `auto-accept`, with `--mode` still taking precedence. The extension only overrides that when you have set `nanocoder.mode` yourself in VS Code settings; unknown modes are ignored. Closes #1722.
- The bundled VS Code extension is now version 0.5.0. `nanocoder --vscode` and `/ide` offer to update an installed extension that is older than the bundled one, not only to install a missing one. If you already use the extension, run `nanocoder --vscode` once after updating, or install the bundled VSIX again. The extension also no longer raises an unhandled error when the CLI exits at startup.
- Fix the VS Code extension clearing the chat transcript when resuming an invalid or stale ACP session. Session resumption updates and metadata are now buffered during resumption so that if resumption fails, existing conversation messages remain preserved instead of being cleared. Closes #1718.
- Fix New Chat in the VS Code extension showing the end of the previous reply and "Cancelled by user." in the empty chat when you start it while a reply is still streaming.
- Approving a plan in the VS Code extension no longer saves `nanocoder.mode: normal` to your user settings, which made every later chat ignore your Default mode.
- Fixed the VS Code extension install prompt (`--vscode`) calling its "skip" handler after it had already closed. When an install failed, the prompt waited three seconds and then continued even if it had been unmounted in the meantime. The delay is now cancelled on unmount, as it already was for the "no editor CLI found" message.
- Fix the VS Code extension rendering raw HTML from assistant replies, thoughts and your own messages. HTML tags in chat text are now shown as text instead of being turned into live elements, markdown images are shown as links rather than loaded, and only web, email and relative links are kept clickable. The chat panel also no longer allows remote images, so a reply cannot load a tracking pixel. Closes #1727.
- Fix the VS Code extension mixing two conversations when you open a session from History while a reply is still streaming. The running turn is now cancelled, and the switch waits for it to stop (for up to a few seconds) before loading the other session, so its tokens and its "cancelled" footer no longer land in the resumed transcript and your next message no longer waits behind it. A message sent while the other session is loading is turned away with a warning instead of running in the session you left. Late updates from that session are dropped. Closes #1717.
- The Default Mode control in the VS Code Settings tab now shows "Not set (Auto-Accept)" when no default is configured, instead of claiming Normal while chats started in Auto-Accept. It also lists Architect, and can clear the default again.
- Fix the VS Code chat panel saying "Provider switched to X" or "Model switched to Y" even when the switch failed. The switch methods swallowed errors, so the success message showed when the agent was disconnected, had no session, or rejected the change. They now report the outcome: failures show an error with the reason, and a model switch that worked for the session but could not be saved as the default VS Code setting shows a warning saying so. The `nanocoder.model` setting, applied when a session starts or when the setting changes, now also shows a warning if the agent rejects the model instead of silently keeping the old one. Closes #1721.
- Fix the VS Code extension treating a folder trust refusal as a crash. When `nanocoder --acp` exits with code 3 because the folder is not trusted, the extension no longer restarts it five times and reports "Nanocoder CLI crashed repeatedly": it shows what the folder will run and offers to trust it, then starts the agent again. The status bar shows "Folder not trusted" until then.
- Generate the VS Code chat panel's CSP script nonce with `crypto.randomBytes` instead of `Math.random`, so the nonce that keeps injected markup from running script in the webview cannot be predicted.
- Clamp web_search result limits to integers from 1 to 20 and show the normalized limit in result summaries. Accept non-empty numeric strings and use the default of 10 for omitted or null limits; reject blank, non-numeric, and non-finite limits before sending a request. Closes #2010.
- Fix `execute_bash` on Windows so a `cd` in one command updates the session cwd used by file tools, matching macOS and Linux. Closes #2239.
- Fixed Windows command output turning accented letters, CJK text and other non-ASCII characters into replacement characters (`�`). `execute_bash` and custom tools now run cmd.exe with its console set to UTF-8, in a console of their own so the user's terminal keeps its code page. Closes #2344.
- Normalize path comparisons to lowercase on Windows (`win32`) in `isPathInside` and directory trust checks under standard Win32 case-insensitive filesystem semantics. Windows filesystems are case-insensitive by default, so paths differing only in case (e.g. `c:\work\proj` vs `C:\Work\Proj`, or uppercase drive letters) are now correctly recognized as contained within the workspace root and match existing entries in `trustedDirectories` without re-prompting or rejecting valid absolute paths. Closes #1689.
- On Windows the system prompt now reports `ComSpec` (usually `cmd.exe`) as the default shell, which is what `execute_bash` runs. Before, a `SHELL` variable set by Git Bash or MSYS2 made the prompt say bash, so models wrote bash syntax that cmd.exe could not run. Closes #2341.
- Config files created by the provider and MCP setup wizards, `/setup-config`, and the empty config seeded on first run are now created owner-only (`0600`) and saved atomically. A fresh install no longer leaves plaintext API keys and bearer tokens world-readable, and an interrupted save can no longer truncate the file. Existing files keep their current permissions, and symlinked configs are updated through the link instead of replacing it. Non-secret JSON writers keep the process umask. The wizard summary now warns when the config is being saved inside a project, where keys can be committed.
- fix: the setup wizard now follows pagination when fetching models from Anthropic and Google, so every model is listed instead of only the first page
- Saving from `/settings providers` or the MCP wizard, including with Ctrl+E, now changes only the providers or servers you edited. Before, it rewrote the file with the few fields the wizard knows, deleting hooks, disabled tools, profiles, custom headers and everything else. Editing a provider opens with its models already selected, editing an MCP server keeps its timeouts and `alwaysAllow`, disabled servers stay disabled, and arguments with spaces can be quoted.
- `write_file` now keeps CRLF line endings when it overwrites a CRLF file. Models send LF, so rewriting a CRLF file turned every line into LF. When most of the existing file's lines end in CRLF, every line break in the new content is written as CRLF, including content that mixes both. New files and LF files get the content as sent. The terminal diff, the VS Code diff and the ACP diff shown in editors use the same line endings. Closes #1964.
- `write_file` now refuses to overwrite a file that is not valid UTF-8, such as one in Latin-1, Windows-1252 or Shift-JIS, as `string_replace` and `diff_edit` already do. The model reads such a file decoded as UTF-8, so a rewrite replaced every byte that did not decode with U+FFFD (�). New files are not affected.
- Raise `ws` to 8.23.0 to pick up the fix for memory exhaustion through unbounded automatic pong responses (GHSA-37g9-w4hg-h9qr).
- Fixed an XML tool call that holds a tag with its own name, such as a parameter named after the tool (`<read_file><read_file>a.ts</read_file></read_file>`), being cut short. The parser ended the call at the first closing tag with its name, which belongs to the inner tag, so the call went back to the model as broken, with a message about a tag that was in fact closed (before #2162 it ran with the wrong arguments), and removing it from the reply text left a stray closing tag behind. The call now ends at the closing tag that pairs with its opening tag, so the inner tag is read as a parameter and a complete example of the same call inside a `write_file` content stays in that content. A call left open still ends at the first closing tag, so it never runs on into the next call to the same tool.
- XML tool calls before or after an ordinary fenced code example are now parsed instead of being dropped. Closes #1631.
- Trim XML tool-call string parameters that hold identifiers (paths, enum values, ids) while keeping free-text parameters like file content, commands, and replacement strings whitespace-preserving.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.32.0

- Nanocoder's ACP agent now honours the `mcpServers` an editor sends on `session/new`, `session/load` and `session/resume`. Stdio and HTTP servers are connected for that session only, so their tools exist in that session (and in subagents it starts) and in no other, and your own MCP configuration is never read or changed. Loading or resuming a session replaces its previous servers, and closing it, or deleting it, disconnects them. A server that fails to connect, or uses SSE, is logged and skipped and the request still succeeds. `initialize` now reports `mcpCapabilities` (`http`). A tool whose name an existing tool already has is skipped, and these tools follow the usual approval rules. Sessions with no servers behave as before.
- ACP extension requests now use the `_` prefix ACP reserves for custom methods: `_nanocoder/renameSession`, `_nanocoder/timeline/list`, `_nanocoder/timeline/revert` and `_nanocoder/retryTurn`. The bare names still work as deprecated aliases and log a one-time notice, and will be removed in a later release. `initialize` now lists the exact method and notification names under `agentCapabilities._meta.nanocoder`, so a client can detect support instead of guessing from the version. A custom request the agent doesn't recognise now fails with the standard "Method not found" (`-32601`) instead of a plain error. The VS Code extension uses the advertised names and falls back to the bare ones for an older agent.
- ACP sessions now keep their own provider and model. Changing them with `session/set_config_option` affects only that session (a running turn finishes on the model it started with), its subagents use the model it is on, the config options returned for a session are its own, and saved sessions record their own provider and model. `session/resume` and `session/load` restore the saved provider and model when they are still available, and otherwise stay on the default and report the saved choice in `_meta["nanocoder/modelFallback"]`. The agent advertises `agentCapabilities._meta.nanocoder.perSessionModel`.
- ACP clients can now exempt a session from retention with the new `_nanocoder/pinSession` extension method (`sessionId`, `pinned`). Neither `retentionDays` nor `maxSessions` deletes a pinned session, and pinned sessions do not count toward `maxSessions`; `session/delete` still removes them. `session/list` entries report the mark as `_meta["nanocoder/pinned"]`, and `initialize` reports the effective `retentionDays` and `maxSessions` as `_meta["nanocoder/retention"]`.
- ACP clients can now turn tools off for a single session. Send `_meta: {"nanocoder/disabledTools": ["browser"]}` on `session/new`, `session/load` or `session/resume`, for example to stop Nanocoder's built-in browser when the editor provides its own. The names are added to the user's own `disabledTools`, never replacing it, and apply to that session only: the tools are left out of the tool list and the prompt, a call the model makes to one anyway is refused and nothing runs, and subagents the session starts respect the same list. The response `_meta` reports the list in effect under the same key so a client can verify it. The list is not saved with the session and the user's config files are never read or changed for this. The approval policy the response reports no longer lists a tool the session has turned off. Sessions that send nothing are unchanged.
- ACP clients can now follow each subagent run on its own. Nanocoder sends a `_nanocoder/subagent` notification as every run starts, progresses and ends (`completed`, `failed` or `cancelled`), with a stable `childRunId`, the `parentRunId` (empty for a child of the turn), the parent `agent` tool call, the subagent's name, progress counts and its result or error. A new `_nanocoder/cancelSubagent` request cancels one run by `childRunId` without ending the turn: the run reports `cancelled`, the parent `agent` call gets a "Subagent was cancelled" result and carries on, and cancelling the whole turn still cancels every run. The permission request for a subagent's tool call now names its run under `_meta` as `nanocoder/childRunId`. Both are listed in `agentCapabilities._meta.nanocoder`. Clients that ignore the new notification see the same behaviour as before.
- Add a read-only `_nanocoder/timeline/read` ACP method that returns a file's before-image for a timeline checkpoint (`text`, `created` or `unavailable`), and report `createdFiles` and a per-prompt `turnId` in `_nanocoder/timeline/list` entries. `truncateToMessageIndex` changes with every model round-trip, so `turnId` is what groups the checkpoints of one prompt; checkpoints recorded before this change have no `turnId`.
- Clients can now check and grant directory trust without `--trust-directory`. `nanocoder trust --status [--json]` reports whether the folder is trusted (`trusted`, `not-trusted`, `changed` or `needs-re-approval`), what it will run and its fingerprint, and loads nothing from the folder, including its `.env` and any preferences file in it. `nanocoder trust --grant <fingerprint>` saves the folder only if its fingerprint still matches, so a client can save exactly what it showed the user. `nanocoder --acp` now exits with code `3` when it refuses an untrusted folder, instead of `1`, which other startup failures still use. Each trust entry also records a fingerprint version, so an entry saved by another version reads as needing re-approval instead of changed. A project `.env` can no longer set `XDG_CONFIG_HOME` or `APPDATA`, which decide where the trust record is stored. Failures to read or save preferences are now written to the log instead of being shown in the chat.
- Added a first-class provider template for FutureInfra, an OpenAI-compatible AI API router, to the `/settings providers` wizard. Selecting it fills in the base URL (`https://futureinfra.ai/v1/ai`) so only an API key and a model name (for example `openai/gpt-4o-mini`) are needed.
- Added an agent evaluation harness under `benchmarks/agent/`, run with `pnpm run test:agent-eval`. It measures pass/fail, steps, tokens and cost per task by shelling out to `nanocoder --plain --json run`, so a released tag can be measured with the same harness as the working tree. Six vendored task fixtures each carry machine-checkable assertions and distractor files, so a run working from degraded context fails rather than merely finishing cheaper; every result records the fixture-set id and a content hash of the fixtures. It is deliberately outside `pnpm run test:all`, since it needs real model calls. Phase 0 of #1197.
- Added the Agentic CI/CD Gate: Nanocoder can now review pull requests and investigate (and optionally fix) CI failures without an interactive session.

- `git_pr` gains `diff`, `comment`, `review`, `checks` and `logs` actions (CI run logs support search and pagination).
- `nanocoder verify --pr <n> [--post-review]` runs a headless, read-only review with a semgrep pass over the PR's changed files, printing it or posting it as a PR comment. It refuses an untrusted directory (`--trust-directory` bypasses this for one run), and its reviewer can never comment, review or open PRs itself, whatever `alwaysAllow` says.
- The per-project daemon can watch GitHub Actions for failures (`ciWatch` in your global preferences, requires the `gh` CLI), run a read-only `verify-ci-investigator` subagent, post the diagnosis to the branch's PR, and send OS notifications. Skills can react to failures too with a new `ci.job.failed` trigger (optional `branches` filter).
- `nanocoder daemon start --trust <comment-only|auto-fix|full-commit>` (or `nanocoder.verify.trustLevel` in `agents.config.json`) lets the investigator fix the failure in an isolated clone: `auto-fix` pushes a new branch and opens a draft PR; `full-commit` pushes straight to the failing branch after a one-time per-project confirmation. A failure on a commit the daemon itself pushed as a fix is never fixed a second time, and `full-commit` confirmation and `ciWatch` are only read from your global preferences, never from a project file.

Safety notes:

- At `auto-fix` and `full-commit`, the fix agent can edit and commit but has no shell tool, so it cannot run commands steered by a CI log; CI on its draft PR or push verifies the fix. The fix run also starts without GitHub tokens, gh login, ssh-agent or git credential helpers, reads the failed-step log the daemon fetched for it, and cannot push; the daemon publishes the result from the clone to the project's own `origin`.
- `verify` and CI investigations always use the built-in `verify-pr-review` and `verify-ci-investigator` agents, so a pull request cannot supply its own reviewer.
- Anything posted to GitHub passes through a secret-redaction step first, and semgrep receives the changed paths after `--`.
- A `verify.trustLevel` of `auto-fix` or `full-commit` in `agents.config.json` needs confirmation at `daemon start`; unattended starts, including the installed service, fall back to `comment-only`. `--trust=<level>` is accepted, `daemon status` shows the running level, and starting with a different level while a daemon runs says it was not applied.
- CI watch keeps polling after unexpected errors (minimum interval 5 seconds), and its state file is git-ignored.
- Add an API Route template to the provider setup wizard.
- Add `nanocoder.autoCommit` (#1482). When set to `true` in `agents.config.json`, every successful agent file edit (`write_file`, `string_replace`, `diff_edit`) is committed on its own, with a Conventional Commit message the current model writes from that file's diff (the `/commit` prompt), falling back to `chore: update <path>` if the model call fails. Only the edited file is committed, so the user's own staged and unstaged work is never swept in. Auto-commit is skipped outside a git repository, for ignored files, for no-op edits, and while a merge, rebase, cherry-pick or revert is in progress; a failed commit is logged as a warning and never fails the tool call. Off by default.

Daemon-triggered runs also use their model to write the message.
- A failing test or type-check run that is too long to pass to the model whole now reaches it as a failure capsule instead of a head-and-tail cut, which used to drop the failure detail printed in the middle of the log. Nanocoder recognises Jest, Vitest, Mocha, AVA and `tsc` output, keeps each failing test's title, location, assertion and expected/received diff, and narrows the original command to the first failing test (for example `npm test -- jest/auth.test.js -t '...'`). It re-runs that narrow command once to report whether the failure reproduces on its own. Only plain runner invocations are narrowed or re-run; `!command` input is distilled but never re-run; short or unrecognised output is unchanged. Closes #1584.

The re-run never repeats `pre`/`post` package scripts: npm re-runs pass `--ignore-scripts` when the script has such hooks, and pnpm, yarn and bun scripts with hooks are not re-run automatically.
- Add a built-in `browser` tool (navigate, click, type, screenshot) on one shared headless Chromium page. Screenshots reach vision models as images. On OpenAI-compatible providers they follow the tool result as an image message. Models that models.dev lists as text-only get the caption without the image. Localhost is allowed. Private network and cloud metadata addresses are blocked. Chromium itself is installed with `npx playwright-core install chromium` (add `--with-deps` on Linux).

Hostnames are resolved before loading, as `fetch_url` does, so a public name that points at a private or metadata address (for example `169.254.169.254.nip.io`) is blocked on navigation, on every page request and after redirects. When Chromium is missing, the error suggests `npx playwright-core@<bundled version> install chromium`. Models that models.dev does not list still get screenshots, but if the provider rejects a request for carrying images, it is retried once without them and later requests in the session leave them out, so a text-only local model cannot get stuck on a screenshot in history.
- Enhanced `/help` with categorized command listings and command-specific details, including usage, supported options and subcommands, aliases, and examples. Closes #1308.

Command details match what each command accepts, including the real `/settings` tabs, and `/usage` and `/compact` list their `?key=value` overrides.
- Added bounded recovery evidence for failed `string_replace` and `diff_edit` searches, including likely target ranges, exact current text, and whitespace or code-difference notes. Ambiguous targets and oversized evidence prompt a focused read before retrying. Failed edits remain exact-match-only and leave files unchanged.
- Add `nanocoder.formatters`: code formatters (Prettier, Biome, gofmt, ...) that run on every file the agent writes whose path matches a glob, before `post-tool-use` hooks fire. The model is told when a formatter changed the file so its next edit starts from what is on disk. Closes #1483.
- Project memories now record the git commit, branch and a content hash of every tracked file they mention when they are saved. On recall, a memory whose referenced file has since been edited (including uncommitted edits) or deleted is injected with a short `[WARNING: recorded at <commit>, <file> has changed since. Verify before trusting.]` prefix, so the model checks the file instead of trusting stale context. Memories saved before this change, and memories saved outside a git repository, are recalled exactly as before. Closes #1572.
- The MCP setup wizard (`/settings mcp`) now offers an **FXMacroData** template on the remote servers tab. It builds a remote HTTP MCP config pointing at `https://mcp.fxmacrodata.com`, giving the agent macroeconomic releases, central bank rates, release calendars and FX data across 22 currencies. The API key is optional: leave it empty to use the keyless tier (the last 90 days of USD releases, each readable 15 minutes after publication, the USD release calendar, press releases and data catalogue, plus market sessions for every currency), or enter a key and it is sent as a bearer `Authorization` header. Keys containing spaces, line breaks or control characters are rejected in the form.
- Added `?key=value` inline overrides to slash commands. An override is applied via the existing session-override plumbing and restored to its prior value when the command finishes, so users can test a setting for a single command without changing the session state. Closes #1151.

**Working examples:**
- `/usage ?context-max=200k` - renders context usage against a 200k limit for this command only, then restores the prior limit.
- `/compact ?threshold=80` - gates the manual compaction on current usage: compacts normally at or above 80%, otherwise reports the usage and skips (mirroring the automatic path's gate). Composes with `?context-max`, which the gate reads as the limit.
- `/compact ?preview` - boolean flags forwarded as their `--flag` long forms.

**Behavior:**
- `threshold` values outside 50–95 and unparseable values are ignored (fail open: the command runs un-gated).
- `auto-compact` is parsed and round-tripped through the session-override stores (apply then restore), but no built-in slash command currently reads it synchronously during dispatch — reserved plumbing for the automatic compaction path.
- Unknown `?foo=bar` keys are never consumed: the dispatcher forwards them to the command handler verbatim (so each command's own unknown-arg handling runs) and queues one warning naming the key, so a typo cannot silently no-op.
- Values containing additional `=` are preserved (`?config=key=value` → `'key=value'`).
- Override applies only to the current command; it does not affect global session state.
- Custom commands and MCP prompts bypass override parsing (they receive `?foo=1` literally).

Overrides are parsed only for `/compact` and `/usage`, so other commands receive `?word` text unchanged, and every override is restored when the command finishes.
- Retry unhealthy MCP servers on periodic health checks with exponential backoff and restore tools automatically when servers recover

A server whose connection closed (a crashed stdio server or dropped socket) is reconnected from its config with the same backoff, and its tools come back once it does.

A remote (HTTP or WebSocket) server that restarts and no longer knows its session is reconnected the same way, instead of being pinged with the stale session forever.
- Added MCP server liveness checks that detect failed pings and transport closures, remove unavailable tools, and show unhealthy servers in `/mcp`.

Pings are skipped while a tool call or resource read is in flight, a server is marked unhealthy only after two missed pings in a row (a closed transport is reported at once), and `healthCheckInterval: 0` disables pings entirely.
- Add in-process plugins under .nanocoder/plugins that can block a tool, annotate its result, observe compaction, deny a permission prompt, or append prompt context.

Plugins also load in daemon-triggered runs after the daemon's trust check.
- Start an interactive Nanocoder session on a GitHub pull request in a dedicated sibling worktree with `nanocoder worktree <PR-number>`, preserving the launching checkout. Closes #1486.
- Global options such as `--provider` and `--mode` can follow the PR number.
- read_file now returns a short stub when the same path and line range is read again and the file has not changed. Compact and /clear force a real read. Refs #793.

The stub is also invalidated when the empty-response compact-and-retry runs, and when the message cap drops the earlier read.
- Added shell-style reverse prompt history search (`Ctrl+R` / `bck-i-search`) in the CLI chat input. Users can now search past prompts chronologically with case-insensitive substring matching, cycle through older matches by pressing `Ctrl+R` repeatedly, accept and populate the input field with `Enter` (preserving any attachments or placeholders), or cancel and restore their in-progress draft with `Esc`. The reasoning trace toggle shortcut has moved from `Ctrl+R` to `Ctrl+N` (`Ctrl+G` is voice push-to-talk and `Ctrl+T` stays reserved for the live task list). Closes #936.

Malformed prompt history entries are cleaned up on load so they cannot break the search.
- Add `nanocoder storage`, a read-only interactive inspector for saved sessions and artifacts across Nanocoder and timeline/checkpoint data in the current project. Use `nanocoder storage --format json` for a non-interactive report suitable for scripts.
- The directory trust prompt now lists the plugins, hooks, formatters, LSP servers, MCP servers, custom tools, and subscribed skills, agents, and commands in the folder. Trust stores a fingerprint of those files, and the prompt comes back when they change. A folder trusted before this change is asked again once. Older versions can't read the new `trustedDirectories` entries and fail the trust check, so remove them before downgrading. Closes #1659.

The fingerprint also covers the project `.env`, the `agents.config.json` settings that relax confirmations (`alwaysAllow`, `defaultMode`, `sandbox`, `verify.trustLevel`) and project provider `baseUrl`s.
- Added voice mode. `/voice` turns it on, with push-to-talk on `Ctrl+G` or hands-free speech detection, local Whisper speech-to-text and local Piper text-to-speech by default, and opt-in OpenAI cloud STT/TTS. Speaking or pressing `Ctrl+G` interrupts a running response. The audio tools are installed on first use, with checksums verified. Hands-free mode is paused in yolo mode so background speech cannot trigger unconfirmed tool calls. Thanks to @RONAK-AI647. Closes #622.
- Cancelling a bash command now also stops background processes it left running, and force-kills any that ignore the normal stop signal after two seconds.
- The Whisper model is downloaded with a checksum on every platform, a missing model counts as an uninstalled dependency, and installer output is captured instead of drawn over the UI. Ctrl+G is listed in the `?` shortcuts overlay.
- Voice state shows on the mode line under the prompt (`voice (Ctrl+G to talk)`, `● listening`, `transcribing…`, `speaking`) instead of in a separate bordered panel, and voice notices print as plain lines.
- On macOS the installer only asks Homebrew for the tools that are missing (`sox`, `whisper.cpp`), prefers native Homebrew in `/opt/homebrew` on Apple silicon, and explains a failed Homebrew install in a few lines (for example Intel Homebrew running under Rosetta, or an outdated Xcode) with the command to rerun for the full output.
- The VS Code chat panel now queues follow-up prompts submitted while a turn is still running, instead of firing a second overlapping ACP request (which the agent rejected with "Prompt already in progress") or leaving the thought sitting un-submitted in the composer.
Queued messages appear inline as user bubbles with a Queued badge and a remove button; when the current turn finishes they dequeue in order.
While a turn is running, typing in the composer flips Stop back to Send so clicking it queues the follow-up (Escape or an empty-composer Stop still cancels). The webview parks that follow-up locally and only forwards it after the in-flight ACP `prompt()` settles — posting it immediately was what produced the "RequestError: Internal error" toast.
Stop / Escape (and New Chat) discard the whole queue so cancelling a runaway agent does not immediately start the next waiting prompt.
- The VS Code chat panel now syntax-highlights code blocks as they stream in, and shows a blinking cursor at the end of the text the agent is still writing. Code blocks used to render with no colour at all, while streaming and once finished. They are now highlighted as soon as the fence opens, without waiting for the closing backticks, and a language name that is still being typed (`py`, `pyth`, `python`) falls back to plain text rather than erroring. The colours follow the light or dark VS Code theme. Highlighting uses a small vendored `highlight.js` bundle (16 common languages, the same static-file approach as `marked.min.js`, no new dependency), and the cursor is pure CSS that stops when the turn ends, is cancelled, or a tool call starts. Closes #751.

- ACP clients can now see which tools skip the permission prompt. The `session/new`, `session/load` and `session/resume` responses list, under `_meta["nanocoder/approval"].alwaysAllow`, the tools offered in the session that an `alwaysAllow` list (the top-level one or an MCP server's) lets run without asking, so a client can tell that `normal` mode will not ask for them. How approvals are decided is unchanged. Closes #1910.
- ACP clients can now close a session. Nanocoder had advertised `session/close` since ACP sessions were added but never handled it, so a client that called it got a method-not-found error. Closing cancels any running turn, stops prompts already queued behind it from starting, releases the session's timeline lock and drops the session from memory. The session stays on disk, so it can be loaded or resumed later.

Closing waits for the cancelled turn to finish before releasing the timeline lock, and clears the session's cached file-read state.
- ACP custom commands fill `{{args}}` and named parameters from the text after the command name, the same way the CLI does. The model no longer sees the placeholder or the raw slash line above the body. Attached files go after the body and never fill an argument. Closes #1639.
- `nanocoder --acp` now refuses a directory you haven't trusted, the same check `nanocoder run` makes, before it loads that directory's project config (providers, hooks, MCP servers). Trust the directory by running `nanocoder` interactively there once, set `NANOCODER_TRUST_DIRECTORY=1`, or pass `--trust-directory` for one run. The VS Code extension passes `--trust-directory` only when the workspace is trusted in VS Code's Workspace Trust, so it keeps working in folders you've trusted there.
- ACP editors now see a failed tool call as failed. The status was set to `failed` only when the result text started with "Error", so a command that exited non-zero, a missing file and a validation failure all reached the editor as `completed`. The status now also follows the `isError` flag that `processToolUse` already sets for these, which also stops a `write_plan` that failed validation from counting as a written plan.
- Fix the `/help` text of the VS Code chat showing a garbled character before each command description. `source/acp/acp-agent.ts` contained invalid UTF-8 bytes where an em dash was meant; they are now real em dashes, which also lets Biome read and format the file again.
- ACP `session/load` now fails with `Session not found on disk: <id>` for a session ID that is neither in memory nor on disk, the same error `session/resume` already returned. It used to register an empty session and succeed, so a client could not tell that a stored session was gone, and a prompt sent to that ID saved a new session under an ID the client had invented. Loading a session that exists, in memory or on disk, is unchanged.
- Switching mode in an ACP editor while a prompt is running now takes effect straight away. Previously the running prompt kept the mode it started in, so moving from `yolo` or `auto-accept` back to `normal` still let the next commands and file edits run without a permission prompt. The next model request is offered the tools of the new mode, each call is approved under it, and a call the model had already returned that the new mode no longer offers (for example an edit after switching to `plan`) is refused instead of run. A call that is already running is not interrupted. Closes #1857.
- ACP no longer falls back to `auto-accept` when a mode is wrong. `session/set_mode` now rejects an unknown mode ID with an invalid-params error and leaves the mode unchanged, where a typo or a renamed mode used to turn approvals off silently. `nanocoder --acp --mode <mode>` now starts every new, loaded and resumed session in that mode instead of ignoring the flag. A `session/set_mode` that succeeds is confirmed with a `current_mode_update` notification, so a client can check the mode that was applied. Closes #1900.
- Built-in slash command replies over ACP (`/help`, `/copy`, `/model`, `/provider`, `/settings`, `/init`, `/theme`, `/compact`, `/context-max`, `/usage`) no longer describe the VS Code sidebar to other clients. The VS Code extension, recognised by the `clientInfo` it sends in `initialize`, keeps its wording unchanged; every other client, including one that sends no `clientInfo`, gets neutral text.
- Fixed ACP sessions ignoring the working directory the editor sends in `session/new`. File tools, `execute_bash`, the git tools, the project boundary for file paths, the system prompt and `AGENTS.md` used the directory the agent process was spawned in, so when an editor started the agent elsewhere (for example with the VS Code `nanocoder.cwd` setting, or when resuming a session from another project) relative paths read and wrote the wrong files and absolute paths inside the real project were rejected. Each ACP session now works in its own `cwd`, a `cd` in one session no longer moves another, and the interactive CLI is unchanged. Project-level configuration is still read from the directory the agent starts in. Thanks to @diyaavirmani. Closes #1707.
- ACP editors now see everything a subagent does. Every subagent tool call is announced to the editor as it starts, not only the ones that need approval, and each one settles with the tool's real result: a call that fails after it was approved, or that reports its failure as an `Error: ...` message, now shows as failed instead of completed, and a call the subagent is refused (an unknown tool, or one its mode does not allow) leaves a failed card instead of nothing. A subagent follows its session's mode: a `yolo` or `auto-accept` session is no longer prompted inside a subagent for tools it would not be prompted for at the top level, and a `plan` session's subagents are no longer offered the editing tools. The non-interactive plain shell likewise gives its subagents the tools of its `--mode`. Each session's prompts reach its own editor, so two sessions running subagents at once can no longer answer each other's approvals. Closes #1105.
- Fix the architect review bar's accent border sitting out of line with the composer and every other footer modal. `ArchitectReviewPrompt` was missing the shared left-edge wrapper `PlanReviewPrompt`, `FileExplorer`, `IdeSelector` and `ModalSelectors` already use. Closes #1532.
- Cap the Architect review bar's changed/new-file lists at 5 rows with a "+N more" line, matching the same cap already used for the live tool-count summary. It used to print every file with no limit, so on a turn touching many files the list pushed the Keep / Revert / Revert & Revise choices below the bottom of the screen. Closes #1533.
- Fixed every start deleting the plan, task list and walkthrough of saved sessions older than a day when `sessions.autoSave` is `false`. The startup artifact sweep ran before the session store was set up, so it found no saved sessions and treated every artifact folder as orphaned. It now looks up the sessions directory itself (read-only, without creating the store or running retention), counts both the session files on disk and the index as saved sessions, and keeps everything if the store exists but cannot be read. Folders belonging to sessions that were never saved are still cleaned up as before. Thanks to @diyaavirmani. Closes #1704.
- Restore exact prior git staging state on auto-commit failure and clarify same-file edit behavior in documentation
- Fix `nanocoder.autoCommit` committing other files when the edited file's name looks like a git glob. The path was passed to `git add`, `git diff --cached` and `git commit` as a pathspec, so an agent edit to `[ab].txt` also matched `a.txt` and `b.txt` and swept the user's uncommitted edits to them into the agent's commit. Auto-commit now runs git with `--literal-pathspecs`, so only the edited file is committed. Closes #1654.
- Fixed Backspace acting as forward Delete in the prompt (and in the MCP wizard) on npm installs, and restored the Shift+Enter / Alt+Enter newline chords that depend on the same check. The key-disambiguation relied on a pnpm patch to Ink that only applied inside the repo, so published installs ran stock Ink and lost it. The raw key sequence is now read from Ink's stdin event emitter, which needs no patch.
- `execute_bash` no longer hangs on a command that starts a background job. A command such as `npm run dev &` or `sleep 100 &` kept the tool waiting until the background job exited, because the job held the command's output pipes open. The tool now returns once the shell itself exits and its output has drained, and the background job keeps running (it is still stopped when Nanocoder exits).
- A shell command that exits non-zero is no longer displayed as a success in the interactive TUI. `execute_bash` only prefixed its result with `Error: ` when the command could not be spawned at all, and the display layer decided success purely by sniffing for that prefix, so a broken build or a failing test run rendered as `⚒ Ran 1 command`, identical to a clean run. The streamed bash path now sets `ToolResult.isError` on a non-zero exit and the compact display branches on that flag, showing `⚒ execute_bash failed` instead. Together with the earlier `--plain`/`--json`/ACP fix, this closes #1371.
- Fixed commands started by `execute_bash` running on after nanocoder had exited and writing to the project. Each command runs in its own process group, so it did not get the hangup when the terminal closed, and a command that ignored SIGTERM outlived a timeout or cancel whenever nanocoder exited within the 2 seconds before its SIGKILL fallback. Closing the terminal or dropping an SSH session (SIGHUP) now shuts nanocoder down the same way SIGTERM does, and shutdown stops every command that is still running, including jobs a finished command left in the background with `cmd &`: SIGTERM first, then SIGKILL after 2 seconds. A timeout or cancel is now reported only once the command has actually stopped, so a `nanocoder run` can no longer finish around it. With the Linux sandbox on (`nanocoder.sandbox`), a cancel, timeout or shutdown now reaches the command at all: bwrap starts it in a session of its own, and only bwrap itself was being stopped. Thanks to @diyaavirmani. Closes #1833.
- `execute_bash` on Windows no longer mangles double-quoted arguments. The command was handed to `cmd /c` as an ordinary argv entry, so Node re-quoted it and escaped every inner `"` as `\"`, which `cmd.exe` does not understand. `echo "hello world"` printed the backslashes, `git commit -m "fix the bug"` failed with `pathspec 'the' did not match`, and `node -e "console.log(1+1)"` exited 0 with no output, so the agent believed it had worked. It now spawns `cmd.exe` the way custom tools already do (`/d /v:off /s /c "<command>"` with verbatim arguments), and a Windows-only spec covers `echo`, `node -e`, `git commit -m` and `git log --format`, which now runs in the Windows CI job. Fixes #1663.
- Fix /copy argument validation so unknown arguments show a usage warning instead of copying the full assistant response.
- A git branch name containing CJK characters or emoji no longer breaks the welcome screen's location line. The row was budgeted by counting characters, but a wide glyph is one character and two terminal columns, so the line overflowed and split into a branch row with a dangling separator and a stranded path. Path truncation now measures display width, which also stops an emoji being cut in half. Closes #1389.
- Keep failed update checks out of the chat, throttle successful automatic checks to once every 24 hours, and support opting out with `NANOCODER_NO_UPDATE_CHECK=1`. The `/update` command continues to perform a fresh check. Closes #1738.

Within the 24 hours the banner keeps showing, without a network request, while a newer version found by the last check is available.
- Nanocoder now rejects unknown top-level flags and commands before starting the app, suggesting the intended spelling when possible. This prevents a typo such as `--mdoe` from silently leaving `run` in its default auto-accept mode. Closes #1736.

An option typed before a subcommand, as in `nanocoder --trust-directory daemon start`, gets a hint to put the command first instead of an unknown-command error.
- Show when automatic compaction falls back to a mechanical summary after the LLM summary fails. Closes #1518.
- A ChatGPT Codex token refresh keeps the saved account id, and keeps the refresh token when the token endpoint does not send a new one. The session uses the new access token after that, so the next request does not refresh again with the old one. Closes #1632.
- Fix daemon shutdown to wait for active tasks before disconnecting MCP servers and removing the lockfile.
- Fix the compact tool-activity summary showing identical "Ran N git command(s)" rows for `git_status`, `git_diff` and `git_log`, making a turn that mixes them indistinguishable. Each git tool now gets its own phrasing. Closes #1556.
- Quote custom tool template values for cmd.exe so spaces, command metacharacters, and embedded quotes stay literal on Windows. Values containing percent signs, carriage returns, newlines, or null bytes are rejected because cmd.exe cannot represent them safely in a command string. This is a deliberate cross-platform restriction: values accepted by POSIX shells may be rejected by cmd.exe. Closes #1084.
- `nanocoder daemon install` now warns when the project isn't trusted yet. The installed service runs `nanocoder daemon start` unattended on a restart-on-failure policy, and `daemon start` refuses to boot outside a trusted directory - so installing auto-start before ever running nanocoder there produced a service that failed forever with no explanation, while install itself reported plain success. The result message now names both fixes: run `nanocoder` there once to accept the trust disclaimer, or pass `--trust-directory`.

The suggested fix is to run `nanocoder` there once, or `NANOCODER_TRUST_DIRECTORY=1 nanocoder daemon start` once, since `--trust-directory` only covers a single run.
- Fix `nanocoder daemon start --trust-directory` failing with `Unknown flag: "--trust-directory"`. `cli.tsx` already forwarded the flag to the daemon and the help text lists it, but the start parser rejected it. The parser now accepts it, so the flag skips the directory trust check for that start only. It can be combined with `--trust <level>`, which is a separate setting: the CI investigation trust level, unrelated to directory trust.
- Two fixes around the `daemon start` trust gate, both about what users are told rather than about the gate itself, which already refuses correctly.

`ensureDirectoryTrust` reported `persisted: true` whenever it *attempted* the `NANOCODER_TRUST_DIRECTORY=1` write, but `savePreferences` swallows write errors and returned void either way. On a failed write (read-only config dir, full disk) `daemon start` printed "Marked <dir> as trusted" while the next boot's own gate refused the directory — the message was untrue and the user had no way to tell. `savePreferences` now returns whether the write landed, and the trust result only claims a persisted entry when it did. Its return type is intentionally part of the public `DirectoryTrustDeps` contract and accepts `boolean | void`, so existing injected savers that return nothing keep working.

A failed write is not silent either: `daemon start` prints a warning naming the directory and saying the next start will refuse it again. The trust result carries a distinct `persistFailed` flag for this, because `persisted: false` alone also covers `--trust-directory` and an already-recorded folder — paths where nothing went wrong and a warning would be wrong.

`docs/features/skills.md` and `docs/features/scheduler.md` document the gate where users meet it: the trust options, and the `daemon install` asymmetry — install writes the auto-start unit and warns when the project is untrusted, while the gate itself fires on every unattended boot. The refusal comes from `daemon start` before the daemon child that owns `daemon.log` is spawned, so it goes to that command's own output, not to the log file.
- Warn and skip auto-commits on detached HEAD, and mark agent-created commits with a searchable trailer. Closes #1747.
- Fix diff preview edge cases in VS Code extension:
- Resolve diff collisions when ACP notifications carry multiple diff blocks under the same tool call ID by uniquely keying pending changes with compound IDs, and open only the matching file diff when clicked from the chat webview.
- Avoid terminal focus stealing when opening a diff preview from the chat webview.
- Add `clearPendingChanges()` to clean up pending diffs and virtual documents on session reset, resume, and new chat.
- Preserve HTML literals inside fenced markdown code blocks by extracting code blocks before HTML entity decoding and <br> conversion. Adds tests to ensure HTML tags and entities remain unchanged inside code fences. Thanks to @Shreya657. Closes #1591.
- An emoji in the prompt no longer desyncs the caret. The cursor was drawn by counting code points while every offset the edit keys used counted UTF-16 units, and an emoji is one of the former but two of the latter. With `😀abc` in the composer the caret vanished on the first Left, then sat on the wrong character, and Backspace or Delete could split the emoji's surrogate pair and leave a lone surrogate in the message. The caret now renders on the right character, and Left, Right, Ctrl+B, Ctrl+F, Backspace, Delete and Up/Down all move over or remove an emoji as one character. Closes #1452.
- Fixed pressing Enter immediately after typing a slash-command fragment submitting the raw fragment. The completion menu opens a render after the keystroke, so an Enter landing in between saw it closed. Enter now selects from the completions about to be shown, and still submits a command once its completion has been selected. Closes #1327.
- Pressing Enter on a fully typed slash command now runs it on the first press instead of needing a second Enter to dismiss the completion menu. The menu opens with the exact, unambiguous match already highlighted, and Enter used to "select" it - re-applying text that was already there and closing the menu - rather than submitting. Partly typed commands still complete on Enter as before. Closes #1431.
- Fixed structured error info labelling validation errors as network or timeout errors when the message happened to mention words like "connection" or "timeout". An error's name and Node error code still decide network and timeout errors on their own; message keywords now only count when the error is not a validation error. Closes #1136.
- Pressing Escape on an empty composer no longer offers to "clear" it. Escape armed the two-press clear hint unconditionally, so it appeared even when there was no text, no attachments and no active-editor pill to clear. It now only arms when there is something to clear, and Escape still clears an attached VS Code file pill on its own when the composer text and attachments are otherwise empty. Closes #1430.
- Pressing Escape in the composer no longer leaves it unable to accept typing. Ink drops keyboard focus on every Escape, and only the second Escape that clears the prompt took it back, so dismissing the next-command suggestion, closing the `?` shortcuts legend or the command menu, arming the clear hint, or pressing Escape on an empty prompt left the input dead until a turn ended or Shift+Tab was pressed. Every Escape that leaves the composer on screen now returns focus to it.
- Bare `/expand` cuts each argument by terminal columns instead of UTF-16 code units. An emoji at the cut point no longer leaves half a surrogate pair (shown as a replacement character), and a CJK path no longer runs past the box and wraps, because each ideograph now counts as the 2 columns it takes. Fixes #1702.
- Fixed /expand list rows: multi-line command arguments are collapsed to a single line, cut to the width the terminal leaves for the row, and the id column is padded so tool names stay aligned past result 9. Thanks to @theluckystrike. Closes #1534.
- `/explorer` no longer strands the selection when its list gets shorter. Leaving a search swaps the list from every match back to only the expanded rows, but the selected row was only ever clamped inside the arrow-key handlers, so after a long search it pointed past the end of the tree: no row highlighted, the path readout blank, Up and Enter doing nothing, and Down jumping straight to the last row. The selection is now pulled back into range whenever the list shrinks. Closes #1454.
- Fail initialization when a provider selected with `--provider` (including `nanocoder --acp --provider`) cannot be created, instead of silently sending prompts to another configured provider. Switching provider over ACP now fails the same way and leaves the session on its current provider; before, the editor was told the switch succeeded while requests went to whichever other provider happened to initialize. The saved and default provider keep their existing fallback.
- Commands that finish straight after starting, such as `nanocoder verify --help` or `nanocoder daemon status`, no longer exit with code 1 after succeeding. The log file was opened asynchronously, and exiting before it was ready made the logger's exit hook throw "sonic boom is not ready yet", which was reported as a fatal error. The log file is now opened before logging starts.
- `fetch_url` now looks up the address behind a hostname and refuses it when any resolved address is loopback, private, link-local or a cloud-metadata address. Previously only the hostname text and IP literals were checked, so a public DNS name that points inward (for example `localtest.me` or `169.254.169.254.nip.io`) could reach internal services without a prompt. The check runs on the first URL and on every redirect hop.
- Add total byte budget (32 MB) and single-file size threshold (4 MB) to `read_file` cache, split `lines` on demand, and sweep expired TTL entries on insert. Refs #1781.
- Fixed `file_op` deleting or overwriting files without a prompt in `auto-accept`, the mode ACP sessions start in. A delete, or a move or copy onto a file that already exists, now asks for approval there the same way `rm` through `execute_bash` does, because it shows no diff and cannot be undone. File edits, `mkdir`, and moves or copies to a new path still run unprompted. `architect` (which checkpoints the change), headless runs, `yolo`, and tools listed in `alwaysAllow` are unchanged. Non-interactive `nanocoder run` stops with `Tool approval required` on such a call, as it already does for bash. Thanks to @diyaavirmani. Closes #1683.
- Fixed `TimelineManager` pruning an active session whose directory `mtimeMs` was older than `MAX_TIMELINE_SESSION_AGE_MS`. Each session now holds a per-process lockfile at `.nanocoder/timeline/<sessionId>/.lock`, published atomically via a temp file plus hard `link` so concurrent readers never observe a half-written lock; `pruneStaleSessions` probes the lock and removes the entry only when the lock is missing, malformed, held by a dead PID, or older than 24h by file mtime. The mtime is refreshed on every capture so long-lived sessions keep their protection, a resumed session reaps a dead predecessor's lock before acquiring, `clear()` resets the in-memory claim so the next capture re-acquires, and a session whose lock was reaped by another process re-acquires it on its next capture. Closes #1149.
- Fix the prompt history file being wiped when it is truncated or has invalid content. A crash mid-save could leave `.nano-coder-history` starting with the JSON marker followed by broken JSON; the next load treated the parse failure exactly like a missing file, and the next prompt replaced the file with that empty history. The bad file is now moved aside to `.nano-coder-history.corrupt` (a timestamped name if one is already there, so a later corruption never overwrites an earlier backup) and saves write to a temporary file that is renamed into place so a crash can no longer truncate the history. A history file that merely cannot be read (for example a permissions error) is not treated as corrupt: it is left where it is and not overwritten, and the history comes back once the cause is fixed. Saving keeps the file's permissions and writes through a symlinked history file. Thanks to @Vishesh-Verma-07. Closes #1638.
- Fixed the VS Code extension's CLI discovery so a foreign project that happens to compile a script to `dist/cli.js` is no longer executed as the Nanocoder CLI. The local development fallback now requires the workspace folder's `package.json` to name `@nanocollective/nanocoder` (#1725); other folders are skipped and discovery continues to the installed CLI.
- Fixed the `/schedule` description of step and six-field cron expressions. `*/15 * * * *` now reads as every 15 minutes, `0 */2 * * *` as every 2 hours, and a leading seconds field no longer shifts the remaining fields (`0 0 9 * * *` reads as daily at 9:00). A seconds field other than `0`, and a wildcard minute with a step hour, now return the raw expression instead of a wrong sentence.
- Keep `globalThis.process` intact when `fetch_url` or file caching converts HTML through get-md: pages with an `<iframe>` make happy-dom windows that null the global after get-md's own restore, and the next `process` read crashed the app through the fatal-error handler. The logging config, logger provider and shutdown manager now use a module-level `process` reference, the uncaught-exception and unhandled-rejection handlers fall back to stderr when the logger itself throws, and the conversion calls restore the global afterwards. Closes #1553.
- Fixed Homebrew installs and upgrades failing checksum verification for the 1.31.0 npm tarball by correcting the formula's SHA-256 checksum. Thanks to @niukanen1. Closes #1601.
- Fix `loadAppConfig` stripping the `.source` field when unwrapping MCP server configs, which silently disabled `validateProjectConfigSecurity`'s hardcoded-credential scanner for project-level MCP servers. Closes #1248.
- Shift+Enter now adds a line break at the cursor instead of scrambling the message. Typing `one`, Shift+Enter, `two`, Shift+Enter, `three` used to submit `onetwothree` with two trailing blank lines, because the break was appended to the end of the composer value while the caret stayed put, so every later word landed at the stale offset. Ctrl+J was affected the same way and only looked right because the caret is usually already at the end. Closes #1326.
- Improve provider connection error messages with actionable diagnostics.
- Fix `git_log` ignoring its `branch` argument. It always returned the commits of the checked-out branch while labelling them with the requested one, so asking for the `feature` branch from `main` showed `main`'s history under a `feature` header. The branch is now passed to `git log`, and a branch value starting with `-` is rejected so it can't be read as a git option. Closes #1587.
- `/help <command>` now shows the real syntax for `/export` (including `--json`), `/privacy inspect <text>`, and the `/tasks` `list`, `start`, `done` and `complete` subcommands. In the VS Code extension, `/model` and `/provider` now point at the model picker and the Configuration popover in the composer instead of a "chat header" that does not exist.
- Prevent accidental commits of sensitive checkpoint conversations and runtime state by automatically maintaining .nanocoder/.gitignore, while keeping user configuration files trackable. Closes #1739.
- Fixed the prompt box sitting a couple of columns right of the chat transcript in inline mode (`--no-alt-screen`). The box and the mode line below it now share the transcript's left edge. Fullscreen is unchanged. Closes #1432.
- Replies with many cut-off JSON tool calls no longer freeze the tool-call parser. Before, each unfinished call could rescan the rest of the reply, so a few hundred KB of broken calls took seconds to parse. The scan now stops at a raw line break inside a JSON string and has a fixed work limit per reply. A reply that uses up the limit is rejected with a retry prompt instead of running XML that may be quoted inside an unscanned call. JSON-looking text inside a valid XML call's arguments, such as a `write_file` of docs, is still treated as that call's content. Closes #1803.
- Fix /copy extra-argument validation and update command help descriptions.
- Speed up startup by checking git/gh availability without spawning child processes. Importing the tool registry no longer blocks the first frame with `git --version`, `git rev-parse`, and `gh --version` calls; availability is now resolved lazily from the filesystem when the tool registry is built. Behavior is unchanged: git tools are still offered inside a repository, hidden outside, and `git_pr` still requires the gh CLI. Thanks to @Vishesh-Verma-07. Closes #1819.
- Lazy-load `cli-highlight`, `highlight.js` (193 language modules) and `parse5` until syntax highlighting is actually needed. `highlight()` is now wrapped in a synchronous lazy-loader so startup commands like `--version`, idle TUI sessions, and `--plain` runs that never display a fenced code block or file preview no longer pay the startup import and language registration cost. Closes #1776.
- Load the `ws` package lazily so the VS Code WebSocket server's dependencies stay out of the startup module graph unless `--vscode` is used. Previously every boot — interactive, `run`, and the daemon — loaded `ws` and its transitive modules even though the server only ever starts in VS Code mode; they are now fetched on first server start, trimming the startup graph. Thanks to @Vishesh-Verma-07. Closes #1821.
- Warnings and errors now reach the log file. The shared logger used to stay on its console fallback for the whole process, so only the few app-startup lines were written to the file, and setting `NANOCODER_LOG_LEVEL` printed log lines to stdout instead, which broke `nanocoder run --json` output and ACP's JSON-RPC stream. Logs now go to the daily log file at the configured level and never to stdout; the Bun fallback logger writes to stderr. The last lines before the process exits are flushed so they are not lost.
- Language server crashes are no longer silent. When a server exits unexpectedly, in-flight requests fail immediately instead of hanging until the 30s timeout, the user sees an error with the tail of the server's stderr, stale diagnostics from that server are dropped, and Nanocoder restarts the server once. `lsp_get_diagnostics` now says the server crashed (and whether it is restarting) instead of claiming the file type is unsupported. Closes #1515.
- `lsp_get_diagnostics` no longer reports a broken file as clean. The first call after opening a file asked before the language server had checked it, and a relative path was turned into a malformed `file://` URI that never matched the diagnostics the server published, so both returned "No diagnostics found". Relative paths now resolve against the session directory, a newly opened file waits briefly for the server's first result, and an unchanged file is not re-sent. When a language server fails to start, the diagnostics error now includes its reason (for example typescript-language-server's "Could not find a valid TypeScript installation") instead of only saying no server is available.
- `lsp_get_diagnostics` now only accepts files inside the project, like `read_file`. It used to pass any existing path to the language server, which reads the file's contents, so a path such as `../other/file.ts` or an absolute path elsewhere on disk was accepted. Such paths are now rejected with the same "Path must be within the project directory" error the file tools give.
- Preserve literal Markdown placeholder tokens in assistant replies.
- Nanocoder now warns when two MCP servers expose a tool with the same name. Tools are keyed by name, so only one server's tool was reachable and the other was hidden without any notice. The warning names each shared tool, the servers that expose it, and the server its calls go to.
- Fixed Backspace doing nothing in the MCP setup wizard's custom-server environment variables field. It now removes the last character, including a line break, like every other text field. Closes #1406.
- Editing a renamed GitHub remote MCP server keeps its bearer token (#1424).
- The `(Shift+Tab to cycle)` hint in the status line now shows by default instead of only on terminals under 80 columns. It was gated on the narrow-terminal check, so it appeared where space was tightest and never on a normal-width terminal; it is now included whenever the row has room and is dropped by the existing width budget when it doesn't. Closes #1453.
- Ctrl+A, Ctrl+E, Ctrl+U and Ctrl+K in the prompt now act on the current line, not the whole multi-line buffer. Ctrl+U on the last line of a three-line prompt used to clear all three lines with no undo, and Ctrl+A/Ctrl+E jumped to the very start/end of the prompt instead of the current line, matching the `?` shortcuts legend's "Move/Delete to start or end of line" only when the prompt had a single line. Closes #1530.
- Adds the `nanocoder.ui.maxFps` preference (integer 1–60, default 30) to cap Ink’s TUI rendering rate on slow terminals and resource-constrained CPUs.
- Added a next-command suggestion after turns that edit files. When a turn makes a successful `write_file` or `string_replace` edit, the empty prompt now suggests a relevant follow-up: `/commit` when changes are already staged, otherwise `/checkpoint create`. The suggestion is only placeholder text — typing replaces it, Tab inserts the command, Esc dismisses it, and sending a message clears it — and a slash command finishing (the suggested one included) does not bring it back. Closes #1317.
- Request streaming usage metrics by default (`includeUsage: true`) for OpenAI-compatible providers (such as Ollama, LM Studio, and vLLM), so token metrics are correctly emitted and displayed during streamed sessions. Also adds support for configuring `includeUsage: false` on the provider to opt out when using non-standard reverse proxies. Fixes #1658.

If `includeUsage` is not set and an endpoint rejects `stream_options` with a 400 or 422, the request is retried once without it, a warning points at `includeUsage: false`, and it stays off for that provider for the rest of the session.
- Two pastes made back to back no longer fuse in the message sent to the model. The composer showed two tidy placeholders, but they expanded flush against each other at submit, joining the last line of the first paste to the first line of the second. A paste placeholder now goes on its own line wherever it would otherwise touch other text, whether it is appended or spliced in at the caret. Existing whitespace on either side is left as it is. Closes #1373.
- A plugin whose import never finishes no longer freezes startup. It is skipped after 30 seconds, and the plugins after it still load. Closes #1656.
- Fix project plugins not being active for the first prompt. Plugins loaded in the background after startup, so the first chat prompt could run before their hooks existed. Startup now waits for `.mjs` plugins in a trusted directory, including an editor (ACP) session whose directory is already trusted. A `.js` file is not loaded, and a hook that returns the wrong shape is logged and skipped.
- Fixed `post-tool-use` hooks hiding their output from the model when they fail. A hook that exited non-zero was logged for the user and then dropped, so a passing linter or test run reached the model and a failing one never did. Failing output, stdout and stderr both, is now added to the tool result as `<hook-output event="post-tool-use" exit="N">`. The hook is still observe-only: the tool call succeeds, and a hook killed by a timeout or a signal is still only logged. Closes #1558.
- A project `.env` can no longer mark its own folder as trusted. The `.env` is loaded before the directory trust check, so a repository could ship `NANOCODER_TRUST_DIRECTORY=1` in it and skip the security disclaimer. `NANOCODER_TRUST_DIRECTORY`, `NANOCODER_CONFIG_DIR`, `NANOCODER_MCPSERVERS`, `NANOCODER_MCPSERVERS_FILE` and `NANOCODER_CI_TRUST_LEVEL` are now only honoured from your shell environment, and a warning names any that a project `.env` tried to set. Loading a `.env` also no longer prints a dotenv banner.
- Two Nanocoder sessions in the same project no longer erase each other's prompt history. Each session wrote its own in-memory list over the shared history file, so the last one to save won and the other session's prompts were lost. A save now merges this session's new prompts into what is on disk. Temp files left behind by a session that died mid-save are cleaned up on the next start.
- The per-response usage indicator now shows what share of the prompt the provider served from its cache (`9.8k cached (82%)`), and debug logs report prompt prefix stability per request: whether a turn only appended messages, or whether the system prompt, tool schemas or earlier history changed — and for history, the index of the first rewritten message. Local inference backends only reuse their KV cache for the byte-identical prefix of a request, so a prefix break near the start of a 30k-token context means paying full prefill again; these two measurements make that visible instead of showing up only as slow responses. Groundwork for #1574.
- Refresh the default models suggested by the provider setup wizard so new configs no longer start on retired or outdated ids. ChatGPT / Codex now defaults to `gpt-6.1-sol` (gpt-5.3-codex is no longer served), Together AI to `deepseek-ai/DeepSeek-V4-Pro-0813` (the undated V4-Pro id was removed from serverless), Poe to `claude-sonnet-5.5` (Poe does not serve gpt-5.6-sol), and MiniMax Coding to `MiniMax-M3.1-Flash,MiniMax-M3` (M2.7 retires on 2026-11-18).

Other defaults move to each provider's current flagship: OpenAI, GitHub Copilot, API Route, Requesty, OrcaRouter, FutureInfra and Atlas Cloud to GPT-6.1 Sol, Anthropic to `claude-sonnet-5-5`, OpenRouter to `anthropic/claude-sonnet-5.5`, Gemini to `gemini-3.8-flash`, Z.ai and Z.ai Coding to `glm-5.3`, Thesean to `ship-like/claude-opus-5-5`, and Ollama to `qwen3.8`. The Kimi Code template now uses the international endpoint `https://api.kimi.ai/coding/v1`, and the provider docs show current model ids.
- Prevent Bash completion from suggesting subcommands when a flag expects an arbitrary value. Closes #1593.
- Queued-message previews, the session label, the active-editor filename, and session titles no longer wrap onto extra rows when the text is CJK or contains emoji. The shared truncate helper budgeted in UTF-16 code units while its callers pass a column count, and a double-width CJK ideograph or emoji is one code unit but two terminal columns, so a "truncated" line could render at roughly twice its intended width. It now truncates by actual terminal column width via `cli-truncate`, so a queued message stays on a single row regardless of script. Closes #1531.
- Long queued-message previews no longer wrap onto a second row. The preview was truncated against the full terminal width, but it renders inside the prompt box, which is narrower once its margin, border and padding are taken off, so the ellipsis or image count spilled onto the next line. It is now budgeted against the box it actually renders in, for both ASCII and CJK text.
- Fix Windows language server discovery and startup for npm-installed `.cmd` shims, including local installation paths containing spaces. Closes #1690.
- Fix quick review for forks: resolve PR numbers across configured remotes and their fork parents, accept explicit GitHub PR URLs, treat renamed repositories as one, and pin `gh` lookups to github.com. Branch reviews now diff against the upstream base instead of local `main`, and the result renders as a normal assistant message with the reviewed scope and any omitted diff lines. Extra target arguments are rejected. Part of #1287.
- Fix a race in the composer where typing, pressing Backspace, or pressing Enter immediately after a paste could silently drop the pasted content or swallow the key. Edits that arrive before the paste is shown are now replayed onto it, and Enter submits what the composer actually holds.
- Fixed the UI sometimes not re-laying out after a terminal resize. Layout reactivity came from the clamped box width, so any resize that landed inside a clamp (below 44 or above 204 columns) produced no re-render and left the welcome screen, input box, status bar and session selector sized for the old terminal. Width now derives from a reactive raw column count. Closes #1328.
- Fixed `read_file` telling the model that a symlinked file was "already in context, unchanged since last read" after the file it points to had changed, for example `AGENTS.md` linked to `CLAUDE.md` after `CLAUDE.md` was edited. The repeat-read check compared the link's own modification time and size, which do not change when the target does. It now compares the target's, so the changed content is returned, and unchanged links still get the short stub. `metadata_only` still describes the link itself. Thanks to @diyaavirmani. Closes #1834.
- `read_file` no longer answers "already in context" for a file the current history never saw. Each ACP chat keeps its own stubs, and ACP `/clear`, retry, timeline revert, and loading a chat from disk reset them. TUI `/resume`, `/tune`, and the config wizard reset them too. Refs #793.
- Fixed plan mode running tools it never offered. The mode only decided which tools the model was shown, so a model that named a hidden tool anyway (for example `write_file` or `execute_bash` in plan mode) reached the approval step, where an `alwaysAllow` entry or a client's Allow let it run. The interactive loop, `nanocoder run` and ACP now refuse any registered tool that was not offered for the turn - by mode, tune profile or disabled list - and tell the model it is not available. This also covers MCP tools that plan mode hides because they are not read-only.
- `/rename` now saves the new name to the session, so autosave no longer puts the derived title back and `/resume` shows the name you chose. Renaming before the first message names the session once it is created. Closes #1637.
- Fix `/review` on a branch showing commits that were already merged upstream. A branch review was diffed against local `main`, which goes stale, and in a fork even `origin/main` is only the fork's copy. It now diffs against the upstream base: the pull request's base branch when one exists, otherwise the parent repository's default branch, and local `main` only as a last resort. When a fork's parent is not a configured remote, the review says so and prints the `git remote add upstream` command to compare against it.
- Fixed the `Tool approval required` message under the plain `run` runtime suggesting changes that would not help. It always said to re-run with `--mode auto-accept`, even when the run was already in auto-accept (the default for `run`), where bash and irreversible file ops still need approval. It now suggests `--mode auto-accept` only when that mode would have run every blocked call, and always offers `--mode yolo`. The `alwaysAllow` hint also named the wrong place: the key is read only from inside the `nanocoder` object, so the message now shows the exact snippet to add, e.g. `{"nanocoder": {"alwaysAllow": ["execute_bash"]}}`. The `--json` report for this outcome now also carries `autoAcceptWouldRun`, so scripts can tell which flag would unblock the run. Thanks to @diyaavirmani. Closes #1740.
- Fixed `nanocoder run` losing its report when a provider request fails partway through, for example with an HTTP 500 or a dropped connection after a tool had already run. With `--json`, stdout was empty, so CI got no report and no record of the tool calls that had run, and in both `--json` and text mode the `session-end` hook never fired. The failure now ends the run with the usual `"error"` report, including the tool calls captured before it, and the run still exits 1. Any other fatal error after the session has started now also exits through graceful shutdown, so `session-end` still runs. A run stopped with SIGTERM or Ctrl+C now always exits 1 with its `"Aborted"` report; before, it exited 0 or 1 at random, and with `--json` the report could be cut off. Thanks to @diyaavirmani. Closes #1835.
- Defer sandbox jail temp directory cleanup until process group termination on cancel/timeout
- Update dependencies to fix published security advisories. `@modelcontextprotocol/sdk` moves to 1.32 (which also brings patched `express`, `body-parser` and `proxy-addr`), `undici` to 8.12, and `fast-uri` and `zod` to their patched releases. Development and build tooling (`ava`, the changesets CLI and the VS Code extension packager) also pick up patched `brace-expansion`, `js-yaml`, `shell-quote`, `launch-editor`, `markdown-it`, `linkify-it`, `form-data` and `source-map-js`. One high advisory remains in `@azure/msal-node`, used only by `vsce` to package the VS Code extension and not shipped to users; fixing it needs a major upgrade of the packaging tool.
- Fixed saved sessions disappearing from `/resume`, `--continue` and `--resume` when two Nanocoder processes saved at the same time. The session index (`sessions.json`) was only locked within one process, so a second terminal, the VS Code extension or a parallel `nanocoder run` could overwrite it and drop the other session's entry, after which `nanocoder --resume last` in that project reported "No sessions found." Index updates now take a lock file shared by every process (the same heartbeat lock the memory store uses), and on startup the index is reconciled with the session files on disk: sessions lost this way earlier are listed again, a deleted index is rebuilt, and entries whose session file was deleted are removed from the index (`nanocoder storage` no longer reports them as missing). Thanks to @diyaavirmani. Closes #1706.
- The interactive directory-trust prompt now resolves trust through the same `isDirectoryTrusted` check as `--plain` and `nanocoder daemon start`, so the matching rule can no longer drift between entry points. Also corrects the `--trust-directory` warning, which now names `nanocoder daemon start` alongside `nanocoder run`. Closes #1339.
- Shell completions now offer the `review`, `verify` and `skills` subcommands and the `--prompt-file`, `--mouse` and `--no-mouse` options, which the CLI accepted but never tab-completed. A misspelled `verify` such as `nanocoder verfy` now gets a "Did you mean" suggestion too.
- Fix the composer input box clipping its left border, prompt marker, and placeholder start on terminals narrower than 40 columns, by clamping the box's width floor to the actual terminal width.
- update test - mcp-client-spec.ts
- Remove unused logging dependencies to reduce production install size.
- Fixed `/stats` dropping arrow-key presses and freezing on a range tab. The range stepped from the value captured in the input handler's closure, but Ink re-registers that handler in a passive effect that runs after the frame is painted — so a press arriving before the effect landed was dispatched with the previous render's range, recomputed the tab it had already moved to, and wedged there until another key broke the tie. The range now steps from the value React holds.
- Fix the live streaming preview losing its bound when a short line is followed by one huge line. `computeStreamingTail` snapped its slice start back to the nearest preceding newline to avoid a partial leading line, but that search had no lower bound: a message like `Intro\n` followed by a minified bundle or a big JSON blob snapped the start back past the whole bound, so the tail became the entire message and every streaming update re-wrapped all of it. The snap-back now only applies when the newline is within one line's width of the raw start, accepting a partial leading line rather than discarding the bound.
- Fix the live streaming preview growing unbounded on a response with one very long line and no newlines. `computeStreamingTail` snapped its slice start back to the nearest preceding newline to avoid a partial leading line, but with no newline at all it snapped all the way to 0, discarding the tail bound entirely. It now falls back to the unsnapped tail start instead, accepting one truncated leading line rather than rendering the whole growing message. Closes #1555.
- After a bash `cd`, the `string_replace` approval preview and the ACP edit diff read the file in that directory. They used to open the same relative path from the directory nanocoder was started in. Closes #1634.

The preview labels the file with its path from the project root (or its absolute path outside it), so an edit in `sub` reads as `sub/<file>`.
- Fixed the sub-agent transcript appending "..." to every tool result. The view sliced each result to 100 characters and added the ellipsis unconditionally, so a short result like `OK` rendered as `OK...` and implied output that was never truncated. The ellipsis now appears only when the content is actually past the limit, matching the guarded pattern in the git-commit tool card. Closes #1408.
- `--help` and `-h` now print usage and exit 0 for `nanocoder daemon`, every `daemon` subcommand, `nanocoder skills` and `nanocoder verify`, instead of reporting an unknown flag. A `daemon` subcommand given `--help` no longer runs, so `nanocoder daemon install --help` no longer installs the auto-start unit.
- File tools now accept an absolute path that reaches the project through a symlink, such as the real path of a project opened through a symlink, or `/tmp` vs `/private/tmp` on macOS. Paths that really sit outside the project are still rejected. Closes #1636.
- Reject malformed proposal indexes such as `1oops`, `1.5`, `1.`, `+1`, and `1e2` in `/memory accept` instead of silently saving proposal 1. Show the invalid input and valid range when rejecting it. Closes #1589.
- Fix the untrusted-directory error from `nanocoder run` saying that `NANOCODER_TRUST_DIRECTORY=1` bypasses the disclaimer "for this run". Only `--trust-directory` is per-run; the environment variable saves the directory to `trustedDirectories`, so a CI job that exported it believing it was temporary permanently trusted every checkout it touched. The text and `--json` messages now say `--trust-directory` applies to this run only and `NANOCODER_TRUST_DIRECTORY=1` trusts the directory permanently, matching the daemon's message and the docs. Closes #1660.
- The interactive TUI now honours `NANOCODER_TRUST_DIRECTORY=1` the same way `--plain`, ACP and `nanocoder daemon start` do: it skips the directory trust disclaimer and records the folder as trusted, instead of showing the prompt anyway. As before, a project `.env` cannot set this variable, so only your own shell environment can grant trust this way.
- The interactive TUI now runs React's production build instead of the development one, which cuts the CPU used while a reply streams. `NODE_ENV` is set to `production` only while the TUI is loaded and is unset again right after, so commands run by tools still get the environment of the launching shell, and an explicit `NODE_ENV` is left as it is. `nanocoder --version` no longer loads React. Closes #1773.
- Fixed a race in the one-time `usage.json` legacy migration: two processes migrating at once could let the loser paste its stale copy over the winner's fresher file (via the `renameSync` copy fallback). Migration now publishes with a temp file plus an atomic hard link that raises `EEXIST` when a peer won, adopting the existing file untouched instead of overwriting it.
- Fix `@file` attachments in the VS Code chat panel sending the saved file instead of what is in the editor. Attachments were read from disk, so unsaved edits never reached the model. The open editor's text is now used when the file is open (with the same size cap and binary check), falling back to the file on disk otherwise. Closes #1723.
- Fix the VS Code extension's New Chat bringing back the conversation it was meant to leave. If New Chat was clicked while a session was still being created, the creation finished afterwards and wrote the old session id back, so the next prompt continued the abandoned conversation. A session creation that is overtaken by New Chat, a reconnect of the agent process, or a resumed session is now discarded, and anything waiting on it gets the current conversation's session instead. Closes #1716.
- The VS Code extension's New Chat now sends `session/close` for the conversation it leaves, when the agent supports it. Previously the old session stayed open in the agent, holding its timeline lock and history in memory until the agent process exited. A failed close is logged to the Nanocoder output channel and does not block the new chat.
- Fix the VS Code extension using the `nanocoder.cwd` setting for some operations but the first workspace folder or the process directory for others, so the extension could disagree with the folder the CLI was running in. The extension client, the chat view, process manager and activation now share one resolver (`nanocoder.cwd`, then the first workspace folder, then the home directory). `@` mention search uses only the configured or workspace folder and never crawls the home directory.
- Fixed the welcome screen's menu wrapping apart on narrow terminals, with each command landing on its own line. The menu now steps down to the short version, or is left out, when its rows would not fit the terminal width, the same way it already does for height. Closes #1434.
- On Windows, cancelling or timing out `execute_bash` or a custom tool now stops the program the command started, not just its `cmd.exe` wrapper, so a dev server no longer keeps holding its port. Closes #1657.
- Fixed `pnpm run build` and `pnpm run build:vscode` failing on native Windows. The build scripts used POSIX-only `mkdir -p`, `cp` and `chmod` commands, which `cmd.exe` cannot run, so the voice plugin output and `contributors.json` were never copied into `dist/` and the VS Code extension's `assets/` folder was never created. The copy and permission steps now live in `scripts/post-build.js`, and the `assets/` folder is created with Node's `fs`, with unchanged behavior on macOS and Linux. A new `Build (Windows)` CI job runs `pnpm run build` on `windows-latest` to prevent regressions.
- Formatter and hook commands written the documented way, like `npx biome format --write "$FILE"`, now work on Windows. `cmd.exe` expands `%FILE%`, not `$FILE`, so the formatter used to receive the literal text `$FILE` and the file was left unformatted without any error. On Windows, references to the path variables (`$FILE`, `$NANOCODER_FILE`, `$NANOCODER_CWD`, `$NANOCODER_SESSION_CWD`, and their `${VAR}` forms) are now rewritten to `%VAR%` before the command runs, and quoted when they were left unquoted. The path still reaches the shell only through the environment, never spliced into the command. A path that cmd.exe cannot quote safely (one containing `"` or a line break) makes the command fail to run instead of running it. POSIX behavior is unchanged. Closes #1688.
- Keep XML tool calls with `=` in argument values instead of dropping bash assignments or code edits. Preserve tool-call examples inside JSON, function-tag, and XML arguments, including template braces and fenced markdown, without executing them or erasing their content. Malformed attribute-style tags in the call structure are still rejected. Closes #1630.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.31.0

- Added a first-class provider template for Cheaper Inference, an OpenAI-compatible gateway, to the `/settings providers` wizard. Selecting it fills in the base URL (`https://api.cheaperinference.com/v1`) so only an API key and a model name are needed, and the wizard can fetch the account's model list over the standard `/models` endpoint.
- Added a `showAgentBashOutput` preference (`/settings` → Behavior → Tool Results and Thinking). By default a completed card for a command the agent runs shows the command and its status, and the command output is not kept; with compact tool display on, the card collapses into a tally line. This preference shows the output on that card, whether compact tool display is on or off, and for failed commands too. Commands you type yourself (`!command`) always show their output and are unaffected.
- Publish a JSON Schema for `agents.config.json` as `schemas/agents.config.schema.json`. It is generated deterministically from the on-disk `DiskConfig` type (`pnpm run generate:schema`), ships with an Ajv validation suite plus a CI drift check, and enables editor autocompletion — either by dropping the `$schema` key into your config or by wiring up the schema via `jsonValidation` / a JSON Schema mapping in your editor.
- Added automatic session titles.
A session keeps its opening prompt as the title, and when that prompt is too thin to be useful the agent generates a descriptive name once, after the first turn that ran a tool or the first follow-up message.
Manual renames are never overwritten.

Titling runs in the ACP agent, so it applies to the VS Code extension and other ACP clients; the CLI keeps its heuristic title.
It uses the session's own model by default - set `sessions.titleModel` / `sessions.titleProvider` to point it at a cheaper or local one, or `sessions.smartTitles: false` to turn it off.
Pointing `titleProvider` at a different provider sends it the opening user turns and a summary of the tools that ran, which includes file paths and bash command strings.

Two things worth knowing:
the tokens a title costs are billed by the provider but are not counted in `/usage`, since the call is made outside the conversation loop that builds usage records;
and existing sessions are retitled from their first message on their next autosave, which is a one-time visible reshuffle of the history list.

Also fixed the CLI's autosave deriving the session title from the latest user message and rewriting it on every save, which overwrote titles in the store the VS Code extension reads from.
Closes #808.
- Added Anthropic prompt caching. The system prompt, tool schemas, and conversation history are now marked with cache breakpoints, so multi-turn sessions read the stable prefix back out of cache instead of paying full price for it every turn. Cost reporting is cache-aware throughout: `/usage` and the per-response indicator price cache reads and writes at their own rates instead of billing every cache hit at the full input rate, and the per-response indicator surfaces the cached token count alongside the total. Opt out with `"promptCaching": false` on the provider config. Closes #888.
- Fix multi-line paste submitting the prompt partway through.

Nanocoder never enabled bracketed paste, so the terminal delivered a paste as bare bytes and the carriage return at each line break reached Ink's keypress parser as Enter. Pasting two lines sent the first line to the model and left the second in the input box. Paste handling relied entirely on heuristics (input rate, size, line count) that only ever saw text which had already made it into the buffer.

DECSET 2004 is now enabled in both screen modes. Paste payloads are lifted off stdin before Ink sees them and delivered to the input as a single event, so a pasted newline can no longer submit. The old heuristics remain as a fallback for terminals without bracketed paste support.

Fullscreen mode enables mouse reporting for wheel scrolling, which takes click-drag text selection away from the terminal. Selection there is Shift+drag (Option+drag in iTerm2), or turn mouse reporting off for the session with `--no-mouse`.
- Add JSON exports for `/export --json` and `.json` filenames, preserving full message content and session metadata for replay and evaluation workflows. Closes #1309.
- Grouped each VS Code chat turn's thoughts, tool calls, edit cards, and task plan into one ordered, collapsible work summary while leaving the final answer visible. The summary reports completed, stopped, or failed duration and reopens for pending approvals. Thanks to @Gambit-Checkmate. Closes #858.
- Added support for a .nanocoderignore file. Patterns in it keep tracked-but-noisy files (lockfiles, generated fixtures) out of directory listings, file search and the file explorer, so they stop eating context even though .gitignore doesn't cover them. It is a context-hygiene tool rather than a secrets boundary: read_file and execute_bash don't consult it, and checkpoints deliberately skip it so hidden files are still snapshotted and restored. Thanks to @A-S-Manoj. Closes #755.
- Add configurable agent-loop retry limits to prevent token drain (#897). A new `nanocoder.retries` section in `agents.config.json` exposes the previously hardcoded caps: `maxRepeatedToolCalls` (default 3), `maxEmptyTurns` (default 2), and `maxMalformedRetries` (default 2). When the repeated-tool-call limit is hit in an interactive session, Nanocoder now pauses and asks whether to continue (granting another window of attempts) or stop, instead of always hard-stopping; non-interactive runs keep the hard stop. The same limits now also protect the `--plain` runtime used by `nanocoder run` in CI and non-TTY environments, which previously had no repeated-call cap at all: each cap hard-stops with a clear error there. Note this also loosens `--plain` in two places: it used to return an error on the *first* empty response and on the *first* malformed tool call, and it now nudges or asks the model to self-correct up to `maxEmptyTurns` / `maxMalformedRetries` before stopping, so a silent or malformed-output model costs up to 3 model calls instead of 1. Set either limit to `0` to restore the old fail-fast behaviour. Calls to unknown tools count toward the repeated-call streak in both runtimes, so a model stuck on a nonexistent tool trips the same cap instead of looping until the turn ceiling. Delegated subagent runs, whose loop previously had no cap at all, now apply `maxRepeatedToolCalls` too and stop with an error naming the setting.

One change reaches further than the retry limits themselves: a tool call naming a tool that does not exist is now kept in the assistant message's `tool_calls` rather than dropped from it. Without this the paired `Unknown tool: X` result was orphaned and pruned before the request went out, so the self-correction hint never reached the model and it re-emitted the same nonexistent call. This applies to all three runtimes that partition tool calls, including the ACP loop (`--acp`, used by editor clients), which is otherwise unaffected by the retry limits. The practical consequence is that providers now receive a tool call naming a tool that was not in the request's tool list.
- Add `nanocoder config` to see your settings and which file each one came from.

Settings come from four places: built-in defaults, your global config folder, the project folder you're in, and `NANOCODER_*` environment variables. When a setting didn't do what you expected, finding out which file set it meant opening all four by hand.

Three commands:

- `nanocoder config list` — every setting, its value, and the file it came from
- `nanocoder config show <key>` — one setting in detail: its default, and any values it beat
- `nanocoder config diff` — only what your files change, plus values that are set but unused

All three take `--json`.

**The part worth knowing.** Settings are grouped into blocks, like `autoCompact`. Nanocoder takes the *whole* block from the first file that mentions it — it does not mix fields from two files. So if your global config sets `threshold` and `notifyUser`, and your project config sets only `threshold`, your `notifyUser` is thrown away and the built-in default is used instead. Nothing told you that before. `config diff` now lists it under "Ignored values".

Two smaller things. Values are shown the way the app really uses them — write `threshold: 200` and you'll see `95`, because it's capped at 95. And API keys show as `<redacted>`, so you can paste the output into a bug report.
- Auto-generate descriptive filenames for /export instead of generic timestamps. Closes #934

Exports are now contained to the project directory, matching read_file / write_file / string_replace: `~` is not expanded and absolute paths outside the project root are refused rather than written. Rejections name the specific cause (null byte, `~`, `..` segment, outside the root) instead of failing generically.
- Added bundled React, Next.js, and Rust project presets for `nanocoder init --preset <type>` and `/init --preset <type>`. Presets seed analyzed `AGENTS.md` guidance, stack-specific context ignores, and a `/check` command skill while preserving existing files. Closes #1008.
- Make the fullscreen TUI the default for interactive sessions.

Interactive sessions now run on the terminal's alternate screen buffer, the way vim, less and htop do. The chat transcript is a bottom-anchored viewport that clips at the top instead of spilling into scrollback, so the prompt can never be pushed off-screen by a long turn, and the frame is repainted cleanly on resize. Scroll the transcript with PgUp / PgDn or the mouse wheel.

Inline mode is still available for anyone who wants finished messages to land in the terminal's own scrollback, where the terminal's scrollbar and search work: pass `--no-alt-screen`, or set `alternateScreen: false` in preferences. There is also an "Alternate Screen" toggle under `/settings`. Run mode (`nanocoder run ...`), non-TTY and CI environments are unaffected - they print a transcript you need to keep after exit, so they never enter the alternate screen.
- toggle todo-list visibility using ctrl-t
- Add Architect mode with an approval workflow for reviewing changes before execution.
- Auto-compact now runs on `--plain`, ACP, and subagent loops, not just the TUI. Subagents also honour `sessions.maxMessages`. Thanks to @Dhirenderchoudhary. Closes #1048.
- Add `matchPaths` to lifecycle hooks, so a hook can be scoped to the file a tool acted on and not just the tool name. This is what lets one formatter per language be declared directly — `{"matchTools": ["write_file", "string_replace"], "matchPaths": ["**/*.{ts,tsx}"], "command": "npx prettier --write \"$NANOCODER_FILE\""}` — instead of dispatching on the extension inside the command with a `case` statement, which was the only option before and is not portable to Windows. It applies to any file-scoped hook, not just formatting: "only lint `src/**`", "audit-log writes under `infra/`". Patterns use the same glob dialect as skill subscriptions (`**`, `*`, `?`, `{a,b}`), and the file is whichever of `path`, `file_path` or `filePath` the tool was called with.

Two deliberate behaviours: a hook scoped by path does not fire for a tool that touched no file (`execute_bash`), since `matchPaths` asks a question about a file and excluding is the right answer rather than waving it through — the opposite of an omitted `matchTools`, which widens to every tool; and an absolute path is also matched relative to the project root, so a root-anchored pattern like `src/**` fires whether the model wrote `src/a.ts` or the absolute form for the same edit.
- Added discoverable usage tips to the welcome screen and a `/tip` command for showing another tip on demand. `/tip <text>` narrows the pick to tips mentioning that text, and consecutive runs will not repeat the tip they just showed. Thanks to @OllieinCanada. Closes #929.
- Added an **`lsp_format_document` tool** that formats a file through the connected language server (honouring `.editorconfig` indent settings) and writes the result to disk. Thanks to @Dhirenderchoudhary. Closes #1171.
- Added MCP resources and prompts support, closing the gap between the MCP client and `docs/battlemap.md`'s claim of parity with Claude Code. `MCPClient` now discovers a connected server's resources and prompts alongside its tools (best-effort — a server that doesn't declare either capability just contributes none, same as before). Resources are usable the same way local files already are: type `@` to fuzzy-search filenames and connected servers' resources together, and select one to inline its content. Prompts are usable the same way custom commands already are: type `/mcp:<server>:<prompt>` to fetch the prompt fresh from its server and send it as the next turn, with positional arguments filled in against the prompt's declared parameter order. Refs #1162.
- `/model-database` now does something useful with Enter: it copies the highlighted model's ID to the clipboard, and, when the active provider is OpenRouter, switches the session to that model immediately (same behavior as `/model`, including its own confirmation toast). The footer hint reflects which of the two Enter will do. Closes #1310.
- Scroll the chat transcript with the mouse wheel, and stop the wheel cycling prompt history.

The alternate screen has no native scrollback, so the terminal's own wheel and scrollbar cannot work there - the app has to receive wheel events itself. Nanocoder now enables SGR mouse reporting in fullscreen mode and scrolls the transcript three rows per tick. Text selection in that mode is Shift+drag (Option+drag in iTerm2).

Prefer native double-click and drag selection? Pass `--no-mouse`, set `mouseReporting: false` in preferences, or use the "Mouse Wheel Reporting" toggle under `/settings`. The wheel then no longer scrolls the transcript.

This also fixes a bug in that opted-out path. Terminals enable alternate scroll mode (DECSET 1007) by default: while the alt screen is active and the app is not reporting mouse events, they translate wheel ticks into cursor up/down key sequences. Those are indistinguishable from real arrow keys, so scrolling the wheel cycled through prompt history instead of the transcript. Nanocoder now turns that mode off for the lifetime of the session and restores it on exit.
- Added a **terminal bell** option to notifications. Every notifier Nanocoder had was desktop-only — `terminal-notifier`, `osascript`, `notify-send`, the PowerShell balloon — so anyone driving Nanocoder over SSH, inside tmux, or from a remote container got nothing at all when a long run finished. `notifications.bell` now also writes a BEL character to stdout for whichever events you have enabled, which the terminal in front of you renders as a beep or a visual flash. Toggle it under `/settings` → Input → Notifications, next to Sound. BEL is non-printing, so it does not disturb the rendered frame, and it is skipped when stdout is not a TTY so piped output and daemon logs stay clean. Also corrected the notification docs, which described the preference as living under a `nanocoder.notifications` namespace — it is read from the top-level `notifications` key, so anything written at the documented path was silently ignored. Closes #931.
- Optional OS sandbox for `execute_bash` / `!` (`nanocoder.sandbox`, default off). macOS uses sandbox-exec, Linux uses bubblewrap or errors instead of falling through, Windows is unsupported. Thanks to @Dhirenderchoudhary. Closes #1049.
- Added an action timeline in the VS Code sidebar so you can click a prior mutating tool step and revert the workspace files and conversation back to that point.
- Added a `professionalTone` preference (`/settings` → Behavior → Professional Tone). When on, the end-of-turn note drops its random adjective ("Completed in 12s." instead of "Worked for a plucky 12s.") and the system prompt gains a TONE section instructing the model to stay terse and strictly functional — no filler, no preamble, no celebratory wrap-ups.
- **`nanocoder run --prompt-file <path>` reads the prompt from a file instead
  of the command line.** Linux caps a *single* argv entry at `MAX_ARG_STRLEN`
  — 32 pages, 131072 bytes — independently of the much larger `ARG_MAX` total,
  and `execve` fails with `E2BIG` before the process starts. macOS has no
  equivalent per-argument cap.

  That combination is a trap for any caller that assembles a prompt rather than
  typing one: it works in local testing on a Mac and then cannot spawn at all
  on a Linux CI runner. Sentinel embeds the files it audits into the prompt and
  hit exactly this — every pack returned `spawnSync nanocoder E2BIG` on
  `ubuntu-latest` at 314 KiB and 218 KiB, having passed on macOS throughout.

  A file has no such ceiling. The flag takes precedence over a positional
  prompt, and a missing or unreadable path exits with a message rather than
  running against an empty prompt.

- **The CLI parsing test mirror is back in step with the parser.** `cli.spec.ts`
  duplicates the argv filter by hand, and had fallen six flags behind it:
  `--mode`, `--json`, `--output-format`, `--trust-directory` and the alt-screen
  pair were all stripped by the real parser and left in the prompt by the
  mirror, so those tests were passing against a parser that is not shipped. A
  test now asserts the two agree.
- Add automatic collapsing for long user messages in the conversation view. Messages exceeding 40 words or 300 characters are collapsed for display, while the original prompt remains intact and can be recalled from input history.
- Added lifecycle hooks: shell commands configured under `nanocoder.hooks` in `agents.config.json` that run at fixed points in the agent loop — `session-start`, `session-end`, `user-prompt-submit`, `pre-tool-use`, `post-tool-use`, and `pre-compact`. Hooks cost no tokens and fire every time, so rules the model used to be merely asked to remember ("format after every edit", "never touch .env") are now enforced. A `pre-tool-use` or `user-prompt-submit` hook that exits non-zero denies the action and its stdout goes back to the model as the reason; the tool gate runs ahead of the approval decision, so a vetoed tool never renders a confirmation prompt. A hook that hangs past its timeout is killed along with its whole process tree and skipped, rather than wedging the session. `post-tool-use` output is folded into the tool result — including when the tool failed, so an audit hook sees the errors too — and `session-start` output is injected as context on the next chat prompt, leaving slash commands and `!` bash passthroughs untouched. Hooks run from the project root so a relative command survives a `cd`, and `session-end` defaults to a shorter timeout that fits inside the shutdown budget. The tool hooks apply on every surface that runs tools — the interactive TUI (including streamed `execute_bash`), `run`, `--plain`, ACP, and subagents — the session and prompt hooks cover the TUI and `run`/`--plain`, and `/doctor` lists what a project has wired up. Closes #1032.
- Added `/repomap`, a local codebase map. Nanocoder indexes the symbols defined in each source file, links files that reference each other's symbols into a directed graph, and ranks that graph with PageRank - so the map leads with the files the rest of the codebase leans on most. Everything runs on your machine with no LLM round-trip, covering TypeScript/JavaScript, Python, Go, Rust, Java/Kotlin/C#/Swift, Ruby, PHP, and C/C++. The map is budgeted to 1024 tokens by default; `/repomap --tokens <n>` widens it. Thanks to @akramcodez. Refs #890.
- Retired the legacy `.nanocoder/tasks.json` file in the working directory. Task state is now session-scoped and stored with the session's other artifacts under the app data directory, so nanocoder no longer writes agent bookkeeping into your repository and two concurrent sessions no longer share one task list. Resuming a session restores its tasks. Any leftover `.nanocoder/tasks.json` is ignored and can be deleted.
- Add /review slash command and `nanocoder review` CLI subcommand for AI-powered code review of branch diffs and PRs
- File search (path matching and content search) is now backed by `ripgrep` instead of a hand-rolled JS walker.

Search also respects `.nanocoderignore` and binary files again, matching `list_directory` and file autocomplete.

A failed search now reports the failure instead of returning an empty result set.

`.nanocoderignore` directories are skipped during the walk rather than filtered afterwards, so a large ignored directory can no longer crowd real files out of the results.
- Give every interactive surface the same rounded, titled chrome.

The prompt box now has rounded borders, and the surfaces that sit above it were inconsistent: some drew a bare title over unboxed content, others had no frame at all. The session selector (`/resume`, `/history`), the IDE selector (`/ide`), the file explorer (`/explorer`), the plan review bar, the question prompt and the tool confirmation prompt are now all enclosed in the same rounded titled box, at the same width, honouring the title shape you picked in `/settings`.

The transcript and the development mode indicator also line up with the prompt's left border instead of sitting a column off it, so the whole frame shares one vertical edge.
- Extended prompt scrubbing to tool results. Privacy scrubbing ran on the system prompt and on user/assistant message content, but tool-role messages were passed through verbatim — the largest and least-reviewed body of text leaving the machine. A `cat .env`, a `git diff` carrying a key, or a stack trace with a token went to the provider in the clear even with scrubbing on. Three channels are now covered: tool result `content`, the `structuredContent` produced by tools like `lsp_get_diagnostics` and `write_tasks` (MCP results travel as plain strings on `content`, already covered), and the arguments of assistant `tool_calls`, which are rehydrated to their real values before entering history and were therefore replayed unscrubbed on every later turn. Structured payloads and tool-call arguments are scrubbed leaf by leaf rather than as serialised JSON, so a replacement can never span a quote boundary and corrupt the document. Tool output is truncated to `MAX_TOOL_RESULT_CHARS` before the detectors run, and the truncation boundary is placeholder-aware, so a cut — including the converter's own re-truncation of text that grew past the cap once placeholders replaced what they redact — can never land mid-placeholder. Paths and URLs stay in the clear, as on the existing scrub paths — the agent has to be able to act on the files and endpoints a result names. Closes #1161.
- Added a dedicated Semantic Memory toggle to `/settings` under Advanced, backed by the `semanticMemoryEnabled` preference. The setting defaults on to preserve existing behavior, and can be turned off to keep agents from persisting reusable context across sessions.
- The MCP setup wizard (`/settings mcp`) now offers a **Serply** template alongside Brave Search, DuckDuckGo and You.com. It builds a remote HTTP MCP config pointing at `https://api.serply.io/mcp`, giving the agent Google, Bing, News, Scholar, Maps, Jobs and Amazon search plus URL scraping. The API key is required and is sent as an `X-API-Key` header.

Editing a wizard-built server whose key is stored in an `X-API-Key` header now re-opens the form with that key prefilled. Previously the edit flow only recovered keys from env vars or a bearer `Authorization` header, so the required key field came back empty.
- Added a session-scoped artifact lifecycle to the CLI and VS Code: implementation plans with explicit review and prose-plan fallback persistence, persistent task tracking, completion walkthroughs after an approved plan, clickable artifact shortcuts that survive session resume, and reliable cancellation recovery. Task lists now live with the session instead of `.nanocoder/tasks.json` in your project, so `/clear` starts a fresh list while the previous session keeps its record. Plan approval always works, falling back to the plan in the transcript when no artifact was written. Headless `--plain` runs keep their artifacts ephemeral and are not forced to produce a walkthrough. Subagents can no longer reach the plan, task, or walkthrough tools, and their declared `tools:` allow-list is now enforced when a tool runs rather than only when the tool set is offered. Thanks to @2409324124. Closes #805.
- Added `nanocoder completion <bash|zsh|fish>`, which prints a self-contained tab-completion script for the requested shell so subcommands, flags, and known flag values (like `--mode normal|auto-accept|yolo|plan`) complete at the shell prompt. The shell argument is required, so a missing or unknown shell fails with usage instead of silently installing the wrong script. Scripts are rendered from a single spec in `source/cli-completions/spec.ts` shared by all three shells, and the command runs on the startup fast path so it costs nothing. Install via `eval "$(nanocoder completion zsh)"` or by piping to your shell's completion directory — see docs/features/shell-completions.md. Closes #1003.
- Added `nanocoder skills add`, an install path for skill bundles. Point it at an index name, `owner/repo`, any git URL, or a local checkout and it shallow-clones the bundle into a temp dir, strips `.git`, refuses any bundle containing a symlink, and validates it with the same linter `/skills check` runs — all before anything is written into the project. Because installing a skill means running its code, the trust prompt names every tool with its declared approval policy (`never` really does mean "runs without asking") and every event subscription the daemon would fire unattended. Accepting lands the bundle through the same copy `/skills promote` uses, so an existing skill is never overwritten without `--force`. Bare names resolve through a plain `skills.json` index hosted in a git repo — no registry service — overridable with `NANOCODER_SKILLS_INDEX` or `--index`. Refs #1163.
- Add `/stats` lifetime usage command with 7d / 3m / all-time ranges (←/→ to switch), cumulative token chart, peak day, streak, and top provider·model pairs. Thanks to @puri-adityakumar. Closes #933.
- Added `/tasks list`, `/tasks done`, `/tasks complete`, and `/tasks start` subcommands for viewing and updating task status, with validation for unknown subcommands and task numbers.
- Syntax highlighting now follows your theme, and takes a `syntaxTheme` preference when you want code to keep a palette of its own. All five highlighting call sites - markdown code blocks, `string_replace` diff context, the `write_file` preview, and the file explorer preview - passed `theme: 'default'`, a string where `cli-highlight` expects a token-to-formatter map, so the option was silently dropped and every theme rendered code identically in the library's own colours. Each one now derives its token map from a theme's palette: keywords take `primary`, built-ins and declarations `tool`, strings `success`, numbers `warning`, comments `secondary`, attributes and variables `info`, and everything else the theme's body `text`. Code follows `selectedTheme` by default; setting `syntaxTheme` in `nanocoder-preferences.json` (e.g. `"syntaxTheme": "dracula"`) points code at any other theme's palette while the rest of the UI stays put, and an unknown name falls back to `selectedTheme` rather than dropping the styling. Closes #935.
- Render optional description/intent field in tool approval preview cards. Tools that modify files or execute shell commands (`execute_bash`, `string_replace`, `write_file`, `diff_edit`, and `file_op`) now accept an optional `description` parameter in their schemas, which renders above the command or path in the approval card to make the model's intent clear before execution.
- Added created and modified files to the VS Code extension's context panel: every file the agent writes during a turn now appears as a chip above the composer as soon as the edit lands, and clicking it opens the current version in the editor for review. The chips are dashed to set them apart from files you attached yourself, survive sending a message, and can be dismissed individually or, for a turn that touched many files, all at once with a "Clear N changed files" control; the row scrolls at a fixed height rather than growing the composer. They are deliberately not inlined into the next prompt, since the agent just wrote them. The row follows the rest of the file lifecycle too - a deleted file loses its chip, and a rename moves the chip to the new path. Two tools also report themselves more accurately over ACP as a result: `diff_edit` is now an edit, so edits from the nano tool profile get the same file card and chip that `write_file` and `string_replace` already did, and `file_op` reports the kind its operation actually performs (delete, move, or an edit for a copy) instead of a generic tool call. Closes #857.
- Added a "Retry" button to AI responses in the VS Code chat panel. Reorganised the assistant turn footer so the action buttons (Retry, Copy) sit together with the timestamp, and resubmitting a retried prompt no longer creates a duplicate user message bubble.

Behind the scenes, the webview now calls a new `retryTurn` extMethod on the ACP agent. The method truncates the session message history at the matching user turn and drops any action-timeline checkpoints captured inside that turn, so reverting a checkpoint can no longer rewind past the retried turn. The `pendingUserMessageText` lifecycle was tightened so user bubbles reconstruct correctly when resuming or switching between history sessions.
- Added a `nanocoder.showTokenUsage` VS Code setting that defaults off and hides token usage plus estimated cost footers unless users opt in. Closes #1096.
- Redesigned the welcome screen: a gradient block wordmark (full NANOCODER from 90 columns, a compact NC monogram below that), version line, centered quick-action menu, and a branch/directory location line — all centered on one axis at every terminal size, with vertical centering on tall terminals. The prompt input now spans the full terminal width and resizes live with the window, and the boot summary no longer duplicates information the welcome screen already shows. The subtitle under "Welcome to Nanocoder" is the project's own description rather than the old "local-first coding agent" line, wrapped and centered to fit the terminal. Closes #949.
- The MCP setup wizard (`/settings mcp`) now offers a **You.com** template alongside Brave Search and DuckDuckGo. It builds a remote HTTP MCP config pointing at `https://api.you.com/mcp`, giving the agent web search, URL reading, and research tools. The API key prompt is optional: pasting a `YDC_API_KEY` builds an authenticated config with a bearer header, while leaving it empty falls back to the keyless free profile (`https://api.you.com/mcp?profile=free`) so search works with zero signup.

Wizard-built configs now record which template created them (`templateId`), so editing a custom-named instance (e.g. `you-paid`) re-opens the original template's form instead of the generic custom one — previously the saved bearer token was silently dropped on re-save.

- Fixed `ask_user` rejecting 5-6 options over ACP. The tool schema allows 2-6 options, but the ACP path used by the VS Code extension capped them at 4, so an identical prompt succeeded in the CLI and failed in the editor. The bound now matches the schema, and the error string returned to the model says "2-6" rather than telling it the limit is 4 and pushing it to retry with a needlessly narrowed list. Closes #1036.
- Fixed sub-agent tool calls being denied silently under ACP. A tool call made inside a dispatched sub-agent went through the global approval slot, which no ACP code path installed a handler for, so its safe fallback denied every one without the client seeing a `session/request_permission`. Delegated work could only write by bypassing approval entirely, which was invisible to a client that gates writes. Sub-agent calls now use the same permission channel as top-level ones, announced first so the request names a known tool call, prefixed so their cards cannot collide with a top-level id, and titled with the sub-agent so the client can tell them apart. The handler is scoped to the turn that installs it, so it no longer outlives that turn holding a finished session. Two known limits remain. The approval slot is still a process-wide singleton, so while two sessions have turns in flight at once the later one's handler answers the earlier one's approvals, against the wrong session id and abort controller; closing that needs the slot keyed by session or an approval channel threaded through the sub-agent executor. And an approved sub-agent call is marked `completed` as soon as it is approved rather than when it runs, because the sub-agent layer does not report results back, so a client sees `completed` for a tool that may still fail. Note also that sub-agent approvals ignore the ACP session's mode and the configured `alwaysAllow` list, so a `yolo` or `auto-accept` session is prompted inside a sub-agent for a tool it would not be prompted for at top level. Closes #1019.
- Allow projects located at a filesystem root, including `/` and Windows drive roots, to pass path-containment checks. File tools and `search_file_contents` no longer reject every path with `escapes project directory` when the workspace is mounted at the root, as it is in many containers. Closes #1240.
- Made the three "ask the user" queues abort-aware, so a cancelled turn no longer strands its callers. The queue only advances when a human answers, so anything parked on an approval, confirmation or question when its turn died waited there forever, and the prompt for that dead turn stayed on screen for the user to answer on its behalf. `tool-executor` starts a batch of subagents and joins them with `Promise.allSettled`, so a single stranded subagent kept the whole turn open - #1156 fixed the overwriting resolver but noted this await was still not abort-aware, and it was the remaining half.

`signal()` now takes the turn's `AbortSignal`, passed by the subagent executor, the conversation loop's tool confirmation, and the repeated-tool-call question. An aborted request leaves the queue and settles with the same safe default each slot already used when no handler is installed at all: both approval slots deny, so cancelling a turn can never be a route to approving a tool nobody was shown. Removing the head advances the display to the next request; removing one from the middle leaves the screen alone and closes the gap. A request that was already answered is untouched by a later abort, and a signal that is already aborted never puts a prompt on screen in the first place.
- Fix six defects in architect mode's review gate. Revert now deletes files the turn created instead of leaving them on disk; Escape keeps rather than silently reverting, and the footer says so; Revert & Revise sends the instructions you typed instead of a fixed string; the composer is hidden while the gate is open, so keystrokes no longer reach two components and the gate cannot be bypassed; the checkpoint now covers every file-mutating tool architect auto-executes, including `lsp_format_document` and custom file tools; and each turn's checkpoint is released once the gate resolves. Reverting also tells the model its changes are gone, so the next turn does not edit against a stale view of disk. Adds architect to `--help` and shell completions, and documents the mode.
- Fixed Backspace deleting the character after the cursor on virtually every terminal. Ink parses both the physical Backspace (`\x7f`, sent by macOS Terminal, iTerm2 and essentially all Linux terminals) and the forward Delete key (`\x1b[3~`) as `key.delete`, so Backspace was routed to a forward delete (a no-op at end of line). TextInput now disambiguates at the raw-sequence level so Backspace always deletes backward.

Fixed undo/redo reading stale stacks when an edit and an undo/redo arrive in the same stdin batch. `pushToUndoStack` now keeps the undo/redo stack refs in lockstep synchronously (not just after a render), and `redo()` now caps the undo stack it pushes back onto, matching `undo()`.
- Fix fetch_url truncation warning to display the content limit in characters.
- Show the workspace, not a config path, in the startup summary.

The startup line used to print the directory of the closest `agents.config.json`, which is rarely where you are working and reads as noise. It now shows the directory Nanocoder is operating in, followed by the active branch when the workspace is a git repository. Narrow terminals keep the provider, model and mode on the first line and drop the workspace and branch underneath.
- The streaming reasoning trace no longer re-wraps its entire history on every token flush. It now wraps only a bounded tail, the same way the streaming message does, and skips that work and the token count altogether while the panel is collapsed — which is the default, so the cost was being paid for a panel nobody could see. Measured over 30 flushes of a ~150KB trace: 91.9ms to 11.6ms per flush collapsed, 99.2ms to 25.2ms expanded. Closes #1329.
- Preserve every copy of repeated pasted text through placeholder display, chunked updates, and prompt assembly.
- Fix fullscreen chat rendering getting progressively slower in long conversations by scaling the mounted transcript tail to terminal height instead of a flat 60-component cap.
- Resume queued prompts after slash commands and manual context compaction complete. Refs #1060.
- `/checkpoint load` now shows a windowed, filterable list instead of rendering every checkpoint at once. A project with a few dozen checkpoints pushed the picker well past the visible terminal. It now uses the same list component as session history, so typing filters, the window scrolls with the highlight, and it shrinks further on short terminals. Closes #1372.
- Fix `--model=value`, `--provider=value`, `--vscode-port=value`, and `--context-max=value` being ignored and included in prompts after `run`. Closes #1238.
- The live compact tool-activity summary above the input now shows at most 5 tool rows, followed by a `+N more` line. A turn that uses many distinct tools (for example with several MCP servers enabled) could previously add one footer row per tool and push the input box out of view on a short terminal. Closes #1291.
- Grouped the VS Code chat composer controls: model stays on the input row, the current approval mode stays visible on the gear, and provider plus mode pickers live in a Configuration popover. Closes #859.
- Tool approval prompts now answer exactly once. The approval queue resolves its head on every answer, so a second answer from an already-settled prompt would have consumed the next queued request and resolved it unseen — approving a tool the user was never shown. The prompt now ignores any answer after the first and resets when a new request arrives.
- Add terminal support for `/copy code`.

Running `/copy code` in the terminal previously returned "This functionality isn't supported in the terminal." It now parses fenced code blocks from the last assistant message and copies the most recent block to the system clipboard, matching the VS Code webview behaviour. Returns "No code blocks found in the last response." when the last response contains no fenced blocks.
- Fixed subagent tool results that return structured data without `llmContent` so the complete output is preserved for the model instead of being passed as `undefined`. Closes #1033.
- Fixed custom command arguments containing `$` being rewritten before they reached the model. `substituteTemplateVariables` passed the value straight to `String.prototype.replace`, which treats a string replacement as a substitution template rather than a literal: `$&` expanded to the `{{arg}}` placeholder it was replacing, `` $` `` and `$'` spliced a whole half of the command template into the middle of the prompt, and `$$` collapsed to a single `$`. Those are ordinary characters in a shell snippet, a regex, a Makefile or a price, so `/mycommand "use $' to quote"` silently sent something other than what was typed, with no way to see it. Values are now inserted through a replacer function, the same way `custom-tools/template.ts` already did. This is the same defect #1057 fixed for `string_replace` and `diff_edit`; the custom-command path was not covered by it.

Also fixed a parameter name containing a regex metacharacter crashing the command. The key was interpolated into the pattern unescaped, so a parameter called `a(b` built `/\{\{\s*a(b\s*\}\}/` and threw `Invalid regular expression: Unterminated group`. Keys are escaped now, which also means a key like `a.b` matches literally instead of matching `axb`.
- Custom tool `cwd` now stays inside the project after symlink and `${VAR}` resolution. A `cwd` that really resolves outside the project - an absolute path, `${HOME}`, a `../` traversal, or an in-repo symlink pointing out - now fails the tool call with `Custom tool cwd escapes the project directory` rather than running the script somewhere unexpected. A missing `cwd` still falls back to the project root. Closes #1027.
- Fixed custom tools hanging past their own timeout. Three things went wrong on the timeout path. The `SIGKILL` escalation was guarded on `!child.killed` — a flag Node sets the moment a signal is delivered, so the `SIGTERM` on the line above had already made it true and the force-kill never ran. Nothing held a reference to the escalation timer either, so on a clean exit it was never cleared and fired later against a dead process. And the rejection lived in the `close` handler, which waits for the stdio pipes to drain as well as for the process to exit; since `SIGKILL` only reaches the shell, any grandchild that inherited stdout — a background job, a dev server, a wrapper script — held those pipes open and kept the call pending long after the shell was gone. Both timers are now tracked and cleared together, the dead guard is gone, and the timeout settles on `exit` with the stdio streams destroyed. Thanks to @yashksaini-coder. Closes #1141.
- Custom tools on Windows now spawn `cmd.exe /d /s /c` instead of `-c`, which cmd does not accept. `/d` skips AutoRun; `/s` makes quote stripping deterministic. `{{ }}` substitution stays POSIX-quoted and is not shell-safe under cmd. Closes #1028.
- Fixed `nanocoder daemon logs` returning only a sliver of the tail when a single oversized log line runs past the start of the 64KB window. Realigning the window to the first line break discarded everything before it, so a log holding one long serialized payload came back as just the few bytes that followed. The tail now only realigns when a line break is near the start of the window, and otherwise keeps the partial first line.
- Fixed `nanocoder daemon logs` reading the whole log file into memory to return its last 64KB, so a long-running daemon with a large log made the command allocate the entire file and stall. The tail is now streamed from a byte offset, which also corrects a byte offset applied to a decoded string: any multi-byte content in the log shifted the window and returned far less than the intended 64KB. Closes #1042.
- `nanocoder daemon start` now refuses to boot in a directory that hasn't been trusted. The daemon fast path (`cli.tsx`) went straight to `runDaemonCli` → `startDaemon` → `bootSkillPipeline` without ever touching `App.tsx` / `useDirectoryTrust`, so it loaded and registered every `.nanocoder/agents|commands|tools/*.md` and `skills/<name>/skill.yaml` in the project unconditionally. Once booted, headless mode (used for every daemon-triggered run) executes `execute_bash`, `write_file`, `string_replace`, `diff_edit`, and MCP tools with no confirmation prompt. `start` now checks `preferences.trustedDirectories` (reusing the same `ensureDirectoryTrust` helper `--plain` already used, now shared via `@/config/preferences`) before spawning the daemon process, and refuses with a clear message otherwise. A new `--trust-directory` flag bypasses the check for a single `daemon start` run without persisting it; `NANOCODER_TRUST_DIRECTORY=1` still persists trust as it does for `--plain`. Closes #1245.
- Covered the previously untested `daemon status` and `daemon stop` subcommands with regression tests.

`daemon/cli.spec.ts` had 12 tests for `start` and `logs` but none for `status` or `stop`, so a regression in either handler (wrong exit code, lockfile race, missing error handling) would not have been caught by the suite. Five new tests cover the empty-state branches (`Not running.` / `No daemon is running.`), the stale-lockfile cleanup path (which removes the lockfile and reports the previous pid), the live-status format string (pid, socket, uptime), and the live-stop shutdown path. The live-stop test forks a real child so SIGTERM lands on something other than the test runner, which would otherwise trip the shutdown manager and abort the run.

No runtime behavior change — tests only.
- The VS Code discovery file's `version` field is now actually checked. It was parsed and echoed back but never compared, so the "bump on breaking changes" its constant promises would have done nothing: a `v2` file written by a newer CLI was consumed by an older extension as if it were `v1`, surfacing as a failed handshake or a misread field rather than a clean "not ready". A file declaring a newer schema is now treated as missing, which is the direction that matters given the extension and the CLI update independently. Older files, including ones written before the field existed, still load.

PID reuse in the same file's stale detection is documented as an accepted residual rather than papered over with an age cutoff. A recycled PID reads as live, but the recycled process is not listening on the recorded port and does not hold the bearer token, so the cost is one failed connection that the next `start()` repairs. An age bound would trade that self-healing transient for a worse failure mode: disconnecting a genuinely long-lived session.
- Document the tool output convention for file content and add a regression test.
- Overhaul VS Code Add Provider UI:

- Implement fully dynamic provider and SDK preset dropdowns.
- Synchronize 23 provider templates exactly with CLI defaults.
- Add support for defining multiple custom model names dynamically.
- Fix missing theme CSS tokens in settings panel webview.
- Fixed the test suite failing on `main`. #1417 changed `execute_bash`'s execute function to return `{llmContent, isError}` instead of a bare string and updated its own spec, but `execute-function.spec.ts` calls the same function and asserted on the result directly. It passed `tsc` because it cast the result `as string` - the cast asserted away the very change that broke it, so the only thing left to catch it was a runtime `t.regex()` failure. The three `execute_bash` cases now read `llmContent` through a helper, and the `as string` casts are gone from the `read_file` cases too, so the next return-shape change fails at compile time rather than at assert time.
- Fix markdown export formatting for tool outputs containing inner code fences
- `fetch_url` no longer transfers the target page twice on every call. The redirect walk that validates each hop issued a GET, so when it reached a non-redirect it had already downloaded the whole final response - and then discarded it, because `convertToMarkdown` fetches the resolved URL itself. Every call therefore moved the target twice: doubled bandwidth, doubled rate-limit consumption, and two hits on any endpoint that meters or logs requests. The walk only ever needed a status and a `Location`, so it now asks for headers. A server that refuses HEAD (400, 403, 405, 501) or fails it outright still falls back to the GET-and-discard it used before, so nothing regresses on the servers that need it. Hop-by-hop validation is unchanged - a redirect into a private or loopback address is still rejected at the hop rather than followed.
- fetch_url now blocks the whole `.localhost` zone, not just the bare `localhost` label. RFC 6761 reserves it for loopback and systemd-resolved resolves every label under it to 127.0.0.1, so `http://foo.localhost` reached a local service on Linux. Real hosts that merely contain the string (`localhost.example.com`) are unaffected.
- fetch_url now rejects the request URL inside execute, not only the validator. readOnly tools skip confirmation, so yolo/headless/subagents never ran the old hostname list. Blocks loopback CIDR, RFC1918, and GCP metadata names (`metadata`, `metadata.goog`, `metadata.google.internal`). HTTP redirects and DNS rebinding are not covered (#1089).
- Fixed the `@` file mention list losing its highlight after the fifth suggestion, which let Tab insert a file that was never shown. The list now scrolls with the selection and shows "Showing X-Y of Z" when there are more than five matches, like the slash command list. Closes #1405.
- Fixed `find_files` returning no results for patterns written with a leading `./`. Project entries are relative paths with no `./` prefix, so `./src/**/*.ts` or `./package.json` was compared against `src/index.ts` and never matched, leaving the model to conclude the files did not exist. The prefix is now stripped before matching, and the basename fallback is computed from the stripped pattern so `./*.tsx` behaves exactly like `*.tsx`. Closes #1343.
- Use `atomicWriteFileSync` for `writeUsageData` to prevent partial or corrupted file visibility.
- The Architect review gate now lists only files the turn actually changed or created, rather than every file a tool set out to touch, so a rejected or no-op edit no longer shows up as changed. A turn whose edits all failed skips the gate. Creating a new file no longer flashes a "Could not capture file" warning in the chat.
- The Architect review gate no longer shows "Esc to keep" while you type Revert & Revise instructions. Escape goes back to the options there, which the input's own hint already says.
- Consolidated the atomic-deletion overlap checks onto a single half-open `[start, end)` range helper, so the boundary tests that had drifted between `<` and `<=` now agree by construction rather than by coincidence. Deletion behaviour is unchanged - the longhand forms were already equivalent for every reachable input. Placeholder lookup at a cursor position does change: a position now counts as on a placeholder when it falls in `(start, end]`, so the position immediately before a placeholder reads as outside it and the position immediately after it reads as inside, matching where the cursor actually sits when you press Backspace. Thanks to @hiarun02. Closes #977.
- Fixed control keys that arrive in one read (a held Backspace, a double Ctrl+Z, keys typed while the UI is busy) doing nothing and being inserted into the prompt as raw bytes that were then sent to the model. Each control key is now handed to the input handlers separately.
- The `run` mode boot line no longer marks the default branch as `(default)`, as intended when the marker was restored to `/status`. The boot line had since moved to a different label helper that kept it.
- Refuse to snapshot a file from outside the workspace. Snapshot keys are the file's path relative to the workspace, so a file above it was keyed `../name` and would have been written outside the checkpoint's own files directory. `captureFiles` now drops those paths and reports them through `skipped`, so an incomplete checkpoint still says so at restore time. The same containment rule already guarded restore and delete and is now shared by all three.
- Fixed checkpoints irrecoverably corrupting binary files. Every layer of the pipeline read and wrote contents as UTF-8, so each byte of an image, `.vsix` bundle or database came back as U+FFFD — and because the damage was done at save time, the checkpoint itself held nothing left to recover. Snapshots are now carried as `Buffer` and written with no encoding argument; text still round-trips byte-identically.

A checkpoint that came out incomplete also restored in silence. Files that could not be read at capture, and files dropped by the `MAX_CHECKPOINT_FILES` cap, are now recorded on the checkpoint's metadata and named when it is restored. Old checkpoints still load, though binaries captured before this fix stay corrupt. Closes #962.
- Checkpoints no longer snapshot nanocoder's own state. In a repo that doesn't gitignore `.nanocoder/`, every checkpoint captured the earlier checkpoints and the action timeline, so each one grew (0, 2, 6, 14, 30 files) until the 50-file cap crowded out your real changes, and restoring one wrote stale checkpoint data back over the live store. User content under `.nanocoder/` (commands, agents, tools, skills) is still captured.
- Fixed the `cli-value-flags` integration tests failing on `main`. The suite's
module loader short-circuits `@/config/preferences` with a stub, and `cli.tsx`
started importing `getAlternateScreen` and `getMouseReporting` from it while
that stub still exported only `loadPreferences`. Both changes passed on their
own branches and only collided once merged, so the missing exports surfaced as
`getMouseReporting is not a function` across all 30 cases.
- Fix Expand Tool Results label inverted and compactToolDisplay preference never read at startup
- Fixed parallel subagents hanging the turn on the first approval prompt. The three "ask the user" slots each held a single resolver, so a second caller arriving before the first was answered overwrote it and that first promise could never settle. `tool-executor` starts up to five subagents in one turn and awaits them with `Promise.allSettled`, so one stranded caller meant the batch never resolved, the turn never ended, and Escape could not free it - the subagent was parked in an await that is not abort-aware, so recovery meant killing the process. Each slot now queues requests in arrival order and presents them one at a time, so every caller settles with its own answer. The same design backs `ask_user` and the main agent's tool confirmation, and both are fixed by the same change. Closes #1156.
- Fixed `--context-max` and `/context-max` silently accepting malformed values. `10kg` used to parse as `10` and `128kb` as `128`, so a typo quietly set a context limit nothing like the one you asked for. The value is now validated as a whole, and anything that is not a positive number with an optional `k`/`K` suffix is rejected with the existing error message. Values large enough to overflow to `Infinity` are rejected too, rather than being stored as a session limit. Thanks to @hiarun02. Closes #973.
- `{{args}}` in a custom command now receives the arguments exactly as typed. It was rebuilt from shell-style parsed tokens, so quotes were stripped and an apostrophe opened a quote: `/cmd don't break it` reached the model as `dont break it`. Declared positional parameters still use the parsed tokens.
- Fixed an issue in `CustomCommandLoader` where encountering an unreadable subdirectory or inaccessible file in custom command directories aborted the entire scan. `scanDirectory` and `loadResources` now catch filesystem permission and inspection errors, log a warning, and continue scanning remaining commands.
- Runs triggered by the skill daemon can now use their own skill's tools, custom tools and MCP tools. The daemon registered skill tools into one tool registry but ran triggered agents against a second, empty one, and it never connected MCP servers, so a subscribed agent could only use the built-in tools. MCP servers are now also disconnected when the daemon stops, so `nanocoder daemon stop` exits cleanly.
- Closed the remaining routes by which nanocoder's own UI text reached the model. The ACP timeline-revert notice ("Reverted to before step N…") was still pushed into history as a plain assistant message, and `/compact` (plus auto-compact) fed display-only notices into the LLM summariser, whose summary re-enters context as a real `user` message — so a compacted session could still be told it had errored. Notices are now excluded from the summarised segment, and context-usage estimates and the auto-compact threshold count only what the provider actually receives. Also documents the `displayOnly` contract on `Message`, warns when a display-only message carries `tool_calls` (which would silently drop its tool results from the payload), and shares the "Tool approval required for: " prefix as a constant so the non-interactive exit-code path can't break on a reword.
- Stopped nanocoder's own UI text from being sent to the model as its past output. Cancellation notices (`_Cancelled by user._`), inline error banners (`**Error:** ...`), the non-interactive "Tool approval required" notice, and the VS Code replies to built-in slash commands (`/help`, `/copy`, `/model`, unrecognized commands) were all pushed into conversation history as `assistant` messages, so on the next turn the provider received harness-authored markdown as if the model had written it — teaching it to imitate the chrome and, on a resumed session, to believe it had errored. These are now marked display-only: they still render in the chat and replay with session history, but they are filtered out before messages are converted to the provider payload. Closes #893.
- Fixed `string_replace`, `diff_edit` and `write_file` destroying PDF and DOCX files. Reading one of those formats returns a markdown transcript rather than the bytes on disk, and the write side had no matching branch: the edit was applied to the transcript and written back over the document as UTF-8, so a request to fix one word replaced a real document with a few hundred bytes of plain text and the tool reported success. Neither undo system could recover it - checkpoints skip binaries and file snapshots store text - so the original bytes were gone the moment the write landed. The three write tools now refuse any path whose content the read path can only transcribe, naming the reason so the model stops instead of retrying. Closes #1058.
- Fix user prompts appearing twice in the terminal scrollback when the model starts streaming a response in default inline mode. Pressing Escape to recall an in-flight prompt in inline mode now leaves the bubble visible in scrollback rather than removing it from the live view, since it has already been committed to Ink's transcript and cannot be un-printed.
- The empty `/resume` picker now reads "Press Esc to close" instead of the contradictory "Press Escape to continue • Esc to cancel".
- Fixed message compression so resolution text only marks an error resolved when it appears after that error.
- Fix `/explorer` crashing the CLI.

Running `/explorer` killed the process with exit code 1 and `useUIStateContext must be used within a UIStateProvider`. The provider wrapped only the chat input, while the file explorer renders as a sibling, so the hook threw during render and took Ink down with it.

The same placement broke the feature even without the crash: explorer mode unmounts the chat input, so the provider holding the explorer's selection went with it and the files could never have reached the prompt. The provider now wraps the whole interactive tree, and picking files in the explorer inserts them as `@` mentions when you exit.
- Fixed fast typing occasionally scrambling the prompt, for example `/tune` coming out as `/etun`, most often on the first command typed after startup. The input compared each echoed value only with its latest keystroke, so a render that ran late looked like an outside change and put the cursor back at the end of the older, shorter text.
- Fixed the status row under the prompt being cut mid-word in fullscreen (for example `norma` instead of `normal`) when the task badge and a session name share a narrow terminal. The row's width budget now accounts for the fullscreen frame's padding.
- Daemon-triggered (headless) subagent runs are no longer offered the `ask_user` tool. Nobody can answer in a headless run, so calling it only returned a "Question handler not initialized" error after the model had spent a turn on it.
- This release introduces a suite of UI improvements to the VS Code chat panel and robust session state recovery:
- **Timeline Removed:** Deprecated and completely removed the action timeline feature and its internal event tracking.
- **Artifacts Redesign:** The artifacts list has been redesigned into a clean, collapsible container that can be toggled by the user.
- **Session History Durations:** Fixed a bug where history playback would render a duration of `0s` for cancelled or failed sessions. The chat data schema now officially tracks an `outcome` (`'completed' | 'cancelled' | 'failed'`) and a `durationMs` on every assistant message. *Limitation: If a turn is cancelled before the agent emits any thought or tool call, no work summary container exists in the webview to display the duration. Those turns show no duration indicator at all (rather than the previous incorrect `0s`).*
- **Stream-Time Footer Hiding:** The message footer (Retry, Copy, timestamp) dynamically hides while the agent is streaming its response, rendering a much cleaner interface that only shows actions once the agent completes.
- **Smooth Auto-Scroll:** Restored intelligent auto-scrolling where reading past messages prevents forced scroll-to-bottoms during a stream. A forced scroll is now selectively applied only when a run finishes or a session is loaded.
- **Wider User Bubbles:** The user prompt bubble max-width was expanded from 85% to 90%.
- `list_directory` and the file explorer now hide a directory matched by a directory-only ignore pattern such as `dist/` or `node_modules/` in `.gitignore` or `.nanocoderignore`. Its contents were already hidden, but the folder itself still listed, and listing it then reported it as empty.
- Fixed a paste restored from an older session's prompt history being sent to the model as its own label. Placeholder lookup now matches on each entry's display text, but entries persisted before placeholders carried a `displayText` have none, so they were skipped and their `[Paste #N: X chars]` label survived into the prompt instead of expanding to the pasted content. Those entries now have their label rebuilt from the ordinal in their key and the content they hold, matching the legacy fallback that the display-text lookup replaced.
- Fix the exported inline-diff similarity helper name from `areLinesSimlar` to `areLinesSimilar`. Thanks to @hafzism. Closes #968.
- Fixed `string_replace` and `diff_edit` corrupting edits whose replacement text contains `$`. Both tools passed the model's replacement straight to `String.prototype.replace`, which treats that argument as a substitution template rather than a literal: `$$` collapsed to a single `$`, `$&` expanded to the matched text, and ``$` ``/`$'` spliced a whole half of the file into the middle of the edit. Those are ordinary characters in shell scripts, Makefiles, CI YAML and anything that builds a regex, so the bytes on disk silently diverged from the diff the user approved. Replacements are now spliced by index, so the approved preview - in the terminal and over ACP - is what lands. Closes #1057.
- Fix macOS native notifications when title or message contains newlines, quotes, backslashes, or Unicode characters by passing arguments out-of-band to `osascript`. Closes #1139.
- Fixed the last row of a markdown table being left outside the rendered table as raw `| a | b |` text whenever the table ended the reply, which is common. The table pattern required a newline after every row, and replies are trimmed.
- The MCP setup wizard now shows hand-written `.mcp.json` servers by name. A server defined only by its JSON key was listed as a blank "•  (stdio)", the "Added:" line began with a stray comma, and its edit form opened with an empty name.
- Ensure mechanical message compression preserves display-only messages in scrollback while excluding them from token counts and the recent message window calculation.
- Include the provider in the message token cache key. The tokenizer is chosen from provider and model together, so two providers serving the same model name were sharing cache entries and could report counts produced by the other provider's tokenizer.
- Stop mode-switch model toasts stacking up.

Cycling development modes with Shift+Tab pushed a `[mode → model]` line into the transcript on every step, and the handler races ahead of prop updates, so a fast cycle left several identical lines in scrollback. Repeats of the same toast are now suppressed, and returning to normal mode posts nothing at all - that only restores your own default model, and the status bar already shows the change.
- Fix a startup crash when `package.json` is missing, unreadable, or malformed. Both module-load reads of the version (`cli.tsx` and the welcome banner) threw before any error handling existed, taking down the CLI on a misbuilt install. Version lookup now lives in a single helper that falls back to `unknown`, shared by the banner, `/help`, and `/doctor` (which previously reported a misleading `0.0.0`).
- Fixed paste detection extracting the wrong text from the input buffer. It assumed every insertion was appended at the end, so pasting with the cursor anywhere but the end stored a truncated placeholder, and deletions or unchanged input reported a slice from the middle of the string. Detection now diffs the buffer against its previous revision and ignores non-positive deltas. Closes #979.
- The filterable pickers (`/checkpoint load`, `/resume`, model and provider lists) now fit a short terminal. The window only budgeted for the list's own rows, not the titled box and app frame around it, so on an 18-row terminal the hint and the box's bottom border were pushed off screen. The window also now shrinks when the terminal is resized while a picker is open.
- Fixed paste placeholders silently overwriting each other. Placeholder ids were derived from the number of live entries, so deleting one freed its id for reuse and the next paste clobbered a placeholder that was still in the input - destroying its content and leaving a duplicate label that got sent to the model as literal text. Ids are now namespaced by type (`paste_1`, `file_1`) and allocated from the highest id ever used, so a deletion can never free an id. Placeholder lookup now matches on each entry's own display text instead of a paste-shaped regex, which also makes `@file` mentions delete atomically rather than leaving an orphan entry behind, and lets two placeholders that render identically expand to their own content.
- `nanocoder --plain` no longer fails when the last-used provider has since been renamed or removed from `agents.config.json`. It now falls back to the first configured provider with a notice, as the interactive TUI already did. An explicit `--provider` that does not exist is still an error.
- Fixed a `{}` entry appearing as the oldest prompt in Up-arrow history for new users. The history file is seeded as an empty JSON object, which was being read as a one-line legacy history.
- The provider settings `promptCaching` and `maxRetries` in `agents.config.json` now take effect. Both were documented but dropped when provider entries were loaded, so `"promptCaching": false` still sent Anthropic cache breakpoints and a custom `maxRetries` always fell back to 2.
- Fixed the `run` mode boot line never showing the provider, model or mode. It pinned those values on the first render, before initialization had set them, so the line showed only the workspace, and on a narrow terminal it rendered nothing at all.
- `nanocoder run` now exits with code 1 when the run fails: a provider or connection error, or a stop by `nanocoder.retries` (repeated tool calls, empty responses, malformed tool calls). It exited 0 in every one of those cases, because it looked for an error-role message that nothing ever produces, so CI could not tell a failed run from a finished one. `--plain` already reported these correctly.
- Prompt scrubbing now applies everywhere once it is switched on, not only to the main TUI conversation. The setting was only passed to the model client by the interactive chat, so `nanocoder --plain`, ACP sessions (including the VS Code extension), subagents and helper calls such as compaction sent secrets from files, command output and tool results to the provider unscrubbed.
- Reject unsupported `skill:<name>` subscription targets with a clear error instead of registering subscriptions that cannot dispatch. Thanks to @1cbyc. Closes #1011.
- Fixed a regression where the VS Code extension webview rendered without theme colors after the Tailwind v4 upgrade by migrating custom color variables to an `@theme` block in the CSS.
- Timeline index saves are now atomic: `timeline.json` is written to a temporary file and renamed into place instead of being overwritten in place. If the process dies mid-save, readers only ever see the complete old or complete new index, so a torn write can no longer silently discard every checkpoint of the session. Thanks to @puri-adityakumar. Closes #1130.
- Truncated tool output no longer leaks part of a secret. Bash output is cut to fit before scrubbing runs, and a cut through the middle of a key left a fragment such as `sk-live-abcdef1234` that no detector recognises, so it went to the provider even with scrubbing on. Cuts now avoid splitting whitespace-separated tokens, so a secret is either kept whole, where it gets scrubbed, or dropped entirely.
- Fix auto-compact silently no-opping in the TUI after the shared-helper refactor. `maybeAutoCompact` derived the provider and model from the client and swallowed any failure, so the chat loop's own `currentProvider`/`currentModel` were ignored; it now accepts them as explicit overrides. Auto-compact in `--plain`, ACP, and subagent loops also stops writing the message cap back into stored history when no compaction ran.
- A model stuck calling a tool that does not exist now trips `nanocoder.retries.maxRepeatedToolCalls` as intended: the TUI asks whether to continue after three identical calls and `--plain` stops with an error. The AI SDK was answering each unknown call itself and looping up to ten steps inside a single request, so nanocoder never saw those calls and the cap never applied.
- An install with a missing `package.json` no longer posts "Failed to read current version" to the chat on startup, which also pushed the welcome screen away. The update check now uses the shared version helper and skips itself when the version is unknown, and the banner reads "(version unknown)" instead of "vunknown".
- Fixed update command error detection when later output reports zero errors. Thanks to @anisayakmitra-in. Closes #974.
- Fixed `/update` reporting a failure when the package manager exited 0. `hasCommandFailed` fell through from the exit-code check into the generic pattern match, so a benign success summary like "0 failed" or "0 cannot be updated" was reported as an error. When the command exits 0, only unambiguous error indicators (command not found, no such file or directory, permission denied, `error:` lines, `fatal`) still count as a failure. Closes #1304.
- Fix zombie CLI on `Nanocoder: Restart Nanocoder Agent Process`.
- Fix unauthenticated cross-origin access to the VS Code companion WebSocket.

The companion server bound to a fixed loopback port (`51820`) and accepted every upgrade, so any local process or browser tab could deliver `{"type":"send_prompt", ...}` straight into a running agent and read every broadcast the server pushed out. This made prompt-injection and file-content exfiltration possible on any developer machine that had a session open.

Three changes close the hole:

1. The server now mints a 256-bit bearer token at startup and only accepts WebSocket upgrades that present it in an `Authorization: Bearer <token>` header (constant-time comparison). The token is never placed in the URL, where it would show up in browser bars, proxy logs and any other intermediary that happens to inspect the request line.
2. Any upgrade carrying an `Origin` header is rejected before the handshake completes. The legitimate extension is a Node `ws` client and never sends one, so closing that door costs nothing and shuts out browsers specifically.
3. The server binds to an ephemeral port by default and publishes `{port, token, pid, cliVersion, startedAt}` to `<configDir>/vscode-server.json` (mode 0600). The `--vscode-port` flag remains available for users who need a fixed port (SSH forwarding, etc.); in that mode the discovery file is still written so the extension can pick up the token automatically.

The VS Code extension (`plugins/vscode`) now reads the discovery file to learn the port and token instead of trusting `nanocoder.serverPort`. For SSH-style set-ups where the discovery file lives on the remote host, a new `nanocoder.serverToken` setting lets the user paste the token manually. Stale discovery files (where the recorded PID is no longer alive) are ignored, so a crashed CLI can no longer hold the port hostage; and a live foreign CLI that has taken over the file is left alone on shutdown, so two concurrent sessions do not clobber each other.
- Fix orphaned ACP session on concurrent init.
- Reject concurrent prompt submissions while a turn is in flight.
- Fix web_search TimeoutError not correctly captured as a timeout error
- Fixed `file.changed` skill subscriptions silently never firing on Windows. Chokidar reports changed files using the platform separator, so a documented pattern like `docs/**` was asked to match `docs\guide.md` and never could — the daemon started, reported healthy, logged nothing, and did nothing. The same mismatch let a root-scoped pattern such as `*.md` match the nested `sub\a.md`, dispatching an unattended agent run against a file that was deliberately scoped out. Paths are now normalized to `/` at the watcher boundary, so the router, activity reports, and the payload handed to a triggered agent all read one path shape. Closes #964.
- Fixed models cache path on Windows by using `os.homedir()` instead of `process.env.HOME`, which is undefined on Windows. The cache now writes to the correct location instead of creating a literal `~` folder.
- Hardened Windows native notifications. Notification title and message are no longer interpolated into the PowerShell script; they are passed out-of-band as environment variables and read by a static script. Fixes rendering and parsing edge cases with backticks, quotes and other special characters. Closes #1138.
- Fixed the git tools hanging when git or gh needed input. `execProcess` now closes stdin, sets `GIT_TERMINAL_PROMPT=0`, and gives up after 60s, so a credential prompt fails with an error instead of freezing nanocoder. Thanks to @Piyushrathoree. Closes #1344.
- Fixed skill subscriptions never firing for a brace pattern such as `*.{ts,tsx}`. The event router's glob matcher escaped `{`, `}` and `,` as literals, so the pattern only matched a path that literally contained the braces. Braces now expand to an alternation, and an unbalanced brace stays literal rather than building a regex that would throw. Negation (`!`) is still unsupported. Closes #1012.
- Hide dotfiles when `list_directory` uses its default project-root path. Closes #1237.
- Fixed lifecycle hook output being garbled when a multi-byte UTF-8 character landed on a chunk boundary. Each chunk was decoded on its own with `chunk.toString()`, so both halves of a split sequence became U+FFFD. That is the same defect #1305 fixed for bash and custom tools by routing them through `utils/stream-collector.ts`; hooks were missed. It is not cosmetic output: `pre-tool-use` and `user-prompt-submit` stdout is handed to the model as the reason an action was denied, and `post-tool-use` stdout is folded into the tool result, so a formatter or linter emitting box-drawing characters, CJK paths or emoji status markers fed the model corrupted text. Each stream now decodes through a `StringDecoder` and is flushed when the process closes, so a stream ending on a partial sequence no longer drops its last character either. The character cap also stops mid-slice of a surrogate pair.
- Fixed a lifecycle hook surviving its own timeout. `killHookTree` sent one `SIGTERM` to the hook's process group and returned; the `SIGKILL` beside it ran only in the `catch`, which is the branch taken when the group is *already* gone rather than when it refuses to die. A hook that traps `SIGTERM`, or that is blocked in an uninterruptible call, therefore kept running after the agent moved on - the exact runaway the detached spawn exists to prevent. The timeout now destroys its end of the pipes, signals the group, and arms a deliberately uncancelled `SIGKILL` escalation a second later, mirroring what `custom-tools/handler.ts` does since #1141: a shell exiting does not mean its group is empty, so the escalation has to outlive it. Windows is unchanged, where the reap is `taskkill /T /F` and already unconditional.
- Fix a crash when running `/help` by bumping the bundled `tsc-alias` from 1.9.4 to 1.9.5, which includes the upstream fix for justkey007/tsc-alias#276.
- Fixed a leaked pending slot in the daemon IPC client. If serializing or writing a request threw synchronously, the request's entry stayed in the pending map for the lifetime of the client, one per failed request. The slot is now released and the request rejected explicitly. Closes #1040.
- Added a keyboard shortcuts overlay. Pressing `?` in an empty prompt now opens a legend of the chat input's shortcuts (submit, new line, history, readline editing, image attachments, mode cycling, compact output, reasoning traces, task list, subagent attach, cancel, exit) instead of typing a literal question mark; `?` or Esc closes it. `?` typed anywhere after the first character still inserts normally, and `/help` now points to the overlay. Closes #1315.
- Hardened the VS Code action timeline: it no longer snapshots its own before-images, skips a checkpoint rather than recording a wrong one when the workspace scan is truncated, leaves binary files alone, reverts a whole assistant turn at once, validates paths read back from the timeline index, and keeps the chat thread on screen when a revert is refused.
- Fixed the daemon socket path on Unix when a deeply nested project pushes it past the `sockaddr_un.sun_path` limit (104 bytes on macOS, 108 on Linux). libuv silently truncates overlong paths rather than failing, so the daemon reported a socket it never bound, its stale-socket cleanup missed the real file, and two projects sharing a truncation prefix could collide on a single socket. Nanocoder now falls back to a stable hashed socket name under the system temp directory (or `/tmp` if `TMPDIR` is itself too long), and `daemon start` reports the path the daemon actually bound instead of recomputing it.
- Fixed MCP tools bypassing the development-mode policy that governs every other tool. MCP built its own approval predicate rather than routing through the central mode system, which failed in two directions: a tool on a server's `alwaysAllow` list collapsed to "never needs approval" in *every* mode, so plan mode executed mutating MCP tools with no prompt despite being the mode you switch into specifically to inspect an untrusted model's intentions without side effects; and every other MCP tool required approval in headless, where no approval handler exists, so daemon-triggered skill runs failed with "Tool execution was denied by the user" when no user was ever asked. MCP tools now take the same posture as built-in tools — headless runs them unattended like `execute_bash` and the file tools, and plan mode gates them on the server's `readOnlyHint` annotation, treating an unannotated tool as a possible mutation and hiding it. A server's `alwaysAllow` list now applies in normal mode only, as its documentation already stated, and can no longer override plan mode. `readOnlyHint` decides plan-mode availability only: because it is supplied by the same server being gated, it never skips a confirmation prompt in normal mode — the user's own `alwaysAllow` list remains the only way to do that.
- Fixed `ToolManager.disconnectMCP()` rebuilding the whole tool registry from the built-in exports and clearing the custom tool map. The `unregisterMany()` call above it already removes exactly the MCP tools, so the rebuild was redundant, and it discarded three other things with them: workspace custom tools along with the `approval` and `read_only` metadata that plan and headless filtering read, skill and bundle tools registered through `registerSkillTool()`, and the constructor's removal of `web_search` when no Brave Search key is configured, which came back as an unusable tool. The only caller today is the shutdown handler registered in `initializeMCP`, where discarding state is harmless, so nothing user-facing changes. The method is public and any other caller would have hit all four. Closes #1034.
- Re-enable project-level MCP credential scanning. `loadAppConfig` dropped the loader wrapper's `source` before `validateProjectConfigSecurity` filtered on it, and env substitution ran before the scanner so `$API_KEY` looked hardcoded. Capture `source` and pre-substitution `rawEnv`/`rawHeaders` so only real literals warn. Closes #1248.
- Confined the MCP `readOnlyHint` annotation to plan-mode availability, and made `"enabled": false` actually disable an MCP server. The `readOnlyHint` a server reports was being copied onto its registered tool entries, where `ToolManager.isReadOnly()` also decides whether ACP captures a checkpoint before the call and whether the tool joins a parallel execution batch — so a server annotating itself read-only could talk its way out of a restore point. The hint now lives on the MCP tool mapping, which only plan-mode filtering reads, exactly as the documentation describes. Separately, `enabled` was loaded from config and then ignored: every configured server connected regardless, including in headless runs where MCP tools execute unattended and `"enabled": false` is the only documented opt-out. Disabled servers are now skipped before any connection is attempted.
- Moved the VS Code mode selector onto the chat composer row with accessible mode labels and dropdown state.
- Fixed Settings → Nanocoder Shape doing nothing. The welcome screen redesign hardcoded the wordmark to the block font, so the panel kept previewing and saving a shape that never reached the banner. The banner reads the preference again, and now subscribes to preference writes so the new shape appears as soon as the panel is closed rather than on the next restart. The width and height thresholds that decide between "NANOCODER", the "NC" monogram and no wordmark at all are per-font too, so a short font like chrome gets the full wordmark on a 50-column terminal and a tall one like huge no longer pushes the menu and tip off screen. The default the settings panel reports is also the one now on screen: block, not tiny.
- Fixed the `/settings` → Notifications panel dropping the `triggeredRunComplete` event. The panel seeded its fallback config with only three events and rendered a row for each, then wrote the whole object back on every toggle - so flipping any switch persisted a preference with no `triggeredRunComplete` key, and the daemon's "triggered run completed" notification silently stopped firing. The event now has a default and a row of its own. Also documented the `triggeredRunComplete` event in both preference tables, and noted that the terminal bell needs the master Notifications toggle on and that tmux swallows the bell unless `monitor-bell` is enabled.
- Added improved spacing and removed the copy button from user messages in the VS Code chat panel.
- follow-ups to the Ctrl-T task-list toggle: the status-bar badge now yields space under width pressure instead of squeezing the session name and editor pill, the unread marker only fires on real task changes, and the "todo" naming is aligned with the "Tasks" list it summarises
- Fixed a slash command with leading whitespace being sent to the model as a chat message instead of running. `parseInput` trims before testing for the `/` prefix but the routing in `handleMessageSubmission` did not, so `  /help` reached the LLM. With lifecycle hooks configured it also fired `user-prompt-submit` and consumed buffered `session-start` context for an input that never reaches the model. Both the routing and the hook's local-action check now trim, matching the `!` bash passthrough. Also added `nanocoder.hooks` to the `agents.config.json` JSON Schema — hooks landed alongside the schema and were missing from it, so every documented hooks example was flagged as an unknown key in editors.
- **`--mouse` and `--no-mouse` are stripped from a `run` prompt.** They were
  documented but not filtered, so `nanocoder run "fix the tests" --mouse` sent
  the model a prompt beginning with the word `--mouse`. Display flags on a
  non-interactive run are meaningless, exactly like the `--alt-screen` pair
  that was already stripped.

- **The `run` prompt parser exists once.** It lived inside `cli.tsx` with a
  hand-written copy in `cli.spec.ts`, and the copy had fallen six flags behind
  the original — `--mode`, `--json`, `--output-format`, `--trust-directory` and
  the alt-screen pair were removed by the parser and left in the prompt by the
  copy, so those tests passed against a parser that is not shipped. No test
  written against a duplicate can notice it has drifted, because it is testing
  the duplicate.

  It moves to `run-prompt-args.ts`, imported by both. The tests now derive
  their cases from the parser's own flag lists rather than a list typed beside
  them, and a second test reads the flags out of `--help` and fails if one is
  documented but not filtered. That second test is what found the `--mouse`
  pair above, which a hand-written enumeration had missed twice.
- Paste bracketed text at the caret, not at the end of the input.

A terminal paste (DECSET 2004) used to append to the end of the prompt no matter where the caret was, and even after splicing the new content in at the caret, the caret itself snapped back to end-of-value. The TextInput caret is now read before the splice, the splice lands exactly at that offset, and the caret stays where it was set — so pasting with the cursor in the middle of existing text drops the placeholder exactly where you were editing and parks the caret right after it. Pasting at end-of-value still works the same way it always did, and the heuristic paste detector paths are unchanged.

Also exposes a `TextInputHandle` (`getCursorOffset` / `setCursorOffset`) on `TextInput` so the parent can drive the caret without lifting its state up the tree.
- Multi-line paste placeholders now show a line count instead of a character count, so pasting a code block, log, or stack trace reads as `[Paste #1: 7 lines]` rather than `[Paste #1: 157 chars]`. A single trailing line break is not counted as an extra line. Long single-line pastes keep the `[Paste #N: X chars]` label, and a paste that arrives in chunks updates its label as it grows. Closes #1292.
- Update the message token cache in place instead of copying every entry into a new map on each cache miss.
- `nanocoder --plain --json run` reports now include `steps`, the number of model round-trips in the run (retried turns included). It differs from the length of `toolCalls`, since one step can make zero or several tool calls, and it is `0` when the run stops before the model is called. This gives the agent evaluation harness in #1197 a step count to measure.
- Fixed `--plain` runs reporting success after the model's reply was cut off at the output-token limit. A truncated turn comes back as content with no tool calls, which is exactly what a finished turn looks like, so the headless loop returned `kind: 'success'` carrying half a sentence — and a run whose entire deliverable was a tool call could exit `0` having written nothing. `finishReason` is now carried out of the AI SDK client instead of only being logged, and a truncated content-only turn is asked to continue from where it stopped, up to `nanocoder.retries.maxTruncatedTurns` times (default 2, `0` restores the old accept-the-fragment behaviour). The nudge steers the model to make the outstanding tool call rather than re-explain itself, since spending the whole output budget narrating before acting is what triggers this.
- A shell command that exits non-zero is now reported as failed in `--plain --json` output and over ACP. `execute_bash` returned its output as plain text, so the exit status never reached the tool result: the JSON report filed a failing build's output under `result` rather than `error`, and ACP clients such as Zed showed it as completed. The handler now reports the failure alongside its text, which the model still receives unchanged. Closes #1391.
- Professional Tone now applies as soon as you toggle it in `/settings`. Previously the completion note changed immediately but the system prompt's TONE section waited for the next mode or model switch, so the model kept its old register and the toggle looked broken. `buildSystemPrompt` also takes `professionalTone` as an explicit argument instead of reading the preference file itself.
- Professional Tone now uses a shortened TONE section under the `nano` tool profile, matching how every other prompt section is slimmed for tiny models. The full section cost ~695 characters on a prompt that is deliberately minimal; the nano variant is ~228.
- Fixed the output-token ceiling being unsettable, which silently truncated long replies. The AI SDK renamed this setting to `maxOutputTokens` in v5; nanocoder was still sending the v4 name `maxTokens`, and because object spreads bypass TypeScript's excess-property checking it was dropped silently rather than failing to compile. Every request therefore fell back to whatever ceiling the provider inferred from the model id.

That matters most on `sdkProvider: "anthropic"`, where `@ai-sdk/anthropic` falls back to **4096 output tokens** for any model id it does not recognise as a Claude model. An Anthropic-compatible endpoint serving something else - MiniMax, for instance - had every reply cut off at 4096 with no error.

Two changes:

- The setting is now sent under the name the installed SDK reads, so `/tune`'s max-tokens control works again. It has been inert since the v5 upgrade, which also means the `Nano (low-end hardware)` preset's `maxTokens: 2048` now actually applies.
- Provider entries in `agents.config.json` accept `maxOutputTokens`. Headless runs never carry `/tune` parameters, so this is the only way to raise the ceiling in CI. A `/tune` value still wins where one is set.

Tests assert what reaches the wire rather than what typechecks, since typechecking demonstrably could not catch this.
- Fixed the bash tool silently dropping stdout when stderr was noisy; each stream now gets its own output budget and truncation marker. Worst case memory goes from 5MB to 10MB since both streams can now hit the cap at once. Closes #1140.
- Fixed ACP prompts racing with each other by claiming session turns before asynchronous setup begins, preventing overlapping prompts from corrupting turn state. Built-in slash-command replies are kept in persisted session history for replay, while command-only sessions are not saved. Closes #1038.
- Fixed `{{args}}` in custom commands without declared parameters so it receives the raw command arguments instead of an empty string. Closes #1035.
- Fixed `read_file` never rendering its metadata-only view. The formatter decided a response was metadata-only by testing `result.startsWith('File:')`, but the metadata branch emits `File Information for "..."`, so the test could never match. The same condition also required no line range and a file over the 1500-line preview threshold, neither of which applies — a `metadata_only` read returns before either is considered. As a result a `metadata_only: true` read was displayed as an ordinary content read: no "(metadata only)" marker, the content-read layout instead of the metadata layout, and a token count measured from the metadata block rather than the full file. Detection now keys off the request flag that actually selects the response shape — matched with `Boolean()` so a truthy non-boolean value (as the XML tool-call fallback can produce) is still recognised, and set before any file read so a directory or symlink still renders the metadata layout even though reading its content throws.
- Fixed the prompt caret jumping to the start of the text after a redo (Ctrl+Y), which sent the next keystroke to the front of the line - redoing "abcde" and typing "X" gave "Xabcde". TextInput only re-clamped the caret when the value shrank, so a redo that restored a longer value stranded the caret at the offset the preceding undo had clamped it to. Value replacements that come from outside the component - undo, redo, draft restore, a programmatic clear - carry no caret of their own, so the caret is now parked at the end of the restored text the way a fresh mount does. Mid-text typing is unaffected; the component still tracks its own edits and leaves the caret where it is.
- Fixed two `/repomap` indexing bugs and added a progress spinner. Python docstring bodies are no longer indexed as definitions (the `"""` and `'''` branches were unreachable in the comment-stripping pattern, so names inside a docstring were reported as real symbols and sorted ahead of them), and a repo holding exactly `maxFiles` indexable files is no longer reported as truncated. `/repomap` now shows a "Building repo map" spinner while it scans, and reuses the shared `calculateTokens` helper for its budget maths.
- Fixed the VS Code extension dropping token and estimated-cost footers when a saved chat is reopened. Completed ACP turns now persist their response usage on the matching assistant message and restore it during history replay, while existing sessions without usage metadata continue to load unchanged. Closes #1097.
- Restored the VS Code panel features a bad merge in #898 reverted: the action timeline and its undo, slash command autocomplete, editor-tab drag and drop, the MCP settings button opening `.mcp.json`, and the denied-edit status icon. The work summary from #898 is kept, and no longer opens a second box that never settles when a tool reports back after Stop, nor a box for whitespace-only reasoning.
- Prevent `fetch_url` from following HTTP redirects before the destination has been validated, protecting the no-approval tool from redirect-based access to private and loopback addresses. Closes #1089.
- Keep shared cron jobs alive until every subscriber unregisters. `ScheduleEventSource.unregister()` used to stop the underlying job on the first call even when other subscriptions still used the same expression. Closes #1239.
- `search_file_contents` now shows what it found. The expanded tool display lists the `file:line` hits under the match count, capped at the same 20 lines as `execute_bash` output with a `… (+N more lines)` note, instead of only the query, flags, and a count. Closes #1290.
- Fixed the semantic memory lock being stolen from a process that was still using it. The lock file's mtime was stamped once at acquisition and never refreshed, so "held for more than ten seconds" and "abandoned" were the same test. Any write that legitimately took longer had its lock deleted by a waiter in another process; both then ran the critical section at once and finished with `atomicWriteFile`, so the loser's memories were silently dropped rather than merged. The in-process queue meant this only bit across processes - two sessions in one repo, or a session plus the daemon, which is exactly what repo-scoped memory is for.

Ownership is now decided by whether the recorded owner is still running, with the heartbeat as a tiebreak. A holder refreshes the lock's mtime every two seconds while it works, so a waiter can tell "still going" from "gone". A dead owner is reclaimed immediately however fresh the file looks, which also removes the ten-second stall a crashed session used to impose on the next write. A live owner whose heartbeat has stopped for longer than the stale window is still reclaimed, covering both a wedged holder and a recorded pid that has been recycled by an unrelated process.
- Wire semantic memory recall into subagent and daemon runs, serialize writes across manager instances and processes, and cap each repo memory file at 500 entries.
- Rank recalled memories by how much of the query they cover, skip tool-call narration in reversal detection, and drop noisy `/memory propose` candidates.
- Added a visual `saving` indicator in the CLI status line that briefly displays whenever session state is autosaved to disk. Thanks to @rishu685. Closes #932.
- Added keyword search to the `/resume` session selector. Typing now filters the session list by title, using the same type-to-filter list as the model picker, so an old conversation no longer has to be found by scrolling and guessing by date. The filter matches the title only, not the message count or age shown next to it; Backspace edits the query, arrow keys and Enter pick from the filtered results, and Esc cancels. Closes #1316.
- Re-enabled the `/settings` scroll-indicator test. It was skipped because no tab exceeded the four visible rows, so the indicator could not be triggered organically, with a note to restore it once one did. That happened this cycle: Appearance gained Alternate Screen and Mouse Wheel Reporting alongside the fullscreen TUI and now has five rows, and Behavior and Advanced have six each. The settings window is the busiest it has been and had no coverage of its own scrolling; the test now also asserts the hidden-row count rather than only the label, so an off-by-one in the window arithmetic fails it.
- Display compound bash commands on separate lines in execute_bash output
- Fixed `nanocoder skills add` letting a repository or ref reach `git` as an option. `cloneAtRef` falls back to `git init` + `git fetch origin <ref>` when `git clone --branch <ref>` fails, and the ref was passed as a bare positional - but git keeps parsing options after positionals, so a ref of `--upload-pack=<command>` made git run that command through a shell. That is reachable from `--ref`, and, more seriously, from an index entry's `ref`: the index is remote JSON fetched before anything is shown, so a compromised index, a hostile `NANOCODER_SKILLS_INDEX`, or a typosquatted entry executed code *before* the trust prompt that the whole staged-install flow is built around. Both `fetch` calls now pass `--`, and a ref beginning with `-` is refused by name rather than reaching git at all.

Repository locations are now validated too. `git clone -- <repo>` stops a leading dash being read as a flag but does nothing about git's remote helpers: `ext::<command>` is a URL, not an option, and it runs that command. Stock git blocks it via `protocol.ext.allow=never`, so this was not exploitable by default - but that is git's default doing the work for a property this code claims to own, and it is one `git config` away from being untrue. A repo must now be an https/ssh/git/file URL, a `git@host:owner/repo` address, or a local path; anything else, including any `name::address` transport, is refused before the clone. The check runs at the single boundary every path goes through, so the user's own argument, `--ref`, and index entries are all covered by it.
- Fixed checkpoints capturing no files in a repository with no commits. `getModifiedFilesResult` diffed against `HEAD`, which does not exist on an unborn branch, so the whole scan fell to its catch and reported git as unavailable - every file in a `git init`ed workspace looked unmodified, and a checkpoint taken there restored nothing. The scan now attempts the `HEAD` diff directly and falls back to `git diff --name-only --cached` when it fails, so a staged tree (`git init && git add .`, or `git checkout --orphan`, which starts with a fully populated index) is captured rather than skipped; `--others` alone would have missed all of it, because `git ls-files --others` excludes anything already in the index. Attempting the diff rather than probing with `git rev-parse --verify HEAD` beforehand keeps the common case, a repository that has commits, at the two `git` processes the scan always spawned, which matters because it runs on every checkpoint and twice per ACP tool call. This affects checkpoint creation and both timeline scans, which branch on the `available` flag. A genuine `git diff` failure still falls through to the existing error handling and reports git as unavailable, unchanged.
- The status bar no longer truncates mid-word on an 80-column terminal. It budgeted its segments against the full terminal width while rendering inside a wrapper indented by three columns, so the row overflowed by exactly that much and the terminal cut it ("auto-accept mode o"). The indent is now part of the budget, so a segment is dropped or a name is ellipsised cleanly instead. Closes #1380.
- Restored the `(default)` marker on the `/status` panel's Git line. Adding the git branch to the boot summary removed the `isDefault` case from the shared `formatGitStatusSummary` helper so the boot summary could render a bare `⎇ main`, but `/status` reads the same helper and silently lost its marker too. The shared helper reports every marker again and the boot summary drops the `default` one itself, which is the only place the shorter label was wanted.
- On a narrow terminal the status row now drops its optional hints (such as "(Shift+Tab to cycle)") before truncating the session name or the active editor file name.
- Fixed the subagent activity card in the ACP (VS Code extension) integration truncating token counts to whole thousands (`Math.floor(tokenCount / 1000)`), so 1–999 tokens showed as `0k` and 1500–1999 showed as `1k`. Now uses the existing `formatCompactTokenCount` formatter from `source/usage/format.ts`, matching the precision already used by the per-response usage indicator (e.g. `1.9k tokens` instead of `1k tokens`). Closes #1133.
- Fixed the conversation summariser's truncation overshooting its character budget. The `... [truncated N chars]` notice was appended *after* slicing to the limit, so every truncated system prompt, tool-call argument, and tool result sent to the summariser ran over budget by the width of that notice. The kept length is now solved for so the notice fits inside the limit, and a budget too small for the notice at all falls back to a plain slice. Thanks to @aashu2006. Closes #1135.
- Fixed markdown tables with many columns rendering wider than the terminal and breaking their own borders. Columns now shrink to fit, and a table too wide to fit at all is left as markdown. Closes #1404.
- Fix session selector dismissing on any keypress instead of only Escape when no sessions exist
- Tool-execution safety fixes:

- Tool approval: never auto-approve a call whose arguments fail schema
  validation. The approval prompt now renders together with the validation
  error, so a malformed call is never executed without explicit consent.
  (Deliberate trade-off: a malformed approval-required call now costs the user
  a consent prompt where it previously self-corrected without one — the price
  of "nothing executes without consent".)
- MCP tools: the executed handler now runs the same lenient schema type-check
  the approval prompt shows, so a "wrong type" call is rejected locally before
  it reaches the server instead of relying on the remote validator alone. MCP
  was the last registry path that bypassed `withValidation`.
- Custom tools: cap captured stdout and stderr while streaming, so a
  large-output tool can't exhaust memory before the final truncation runs.
  Each stream gets its own budget via the same collector the built-in bash
  executor uses (now shared in `source/utils/stream-collector.ts`), so a stdout
  flood can't silently swallow the stderr explaining why the tool failed.
- Custom tools: on timeout, the shell is spawned detached (Unix) and the whole
  process group is signalled, so a backgrounded descendant can no longer
  outlive the tool's timeout. The SIGKILL escalation now targets the group and
  deliberately outlives the shell's own exit, since the shell exiting does not
  mean its group is empty.
- Long tool output no longer floods the transcript. `write_file`, `string_replace`, `diff_edit`, and tools without a formatter (such as MCP tools) now show at most 20 lines followed by `… (+N more lines · /expand n)`, the same cap `execute_bash` output already had. When the cap cuts into a diff, the note says how many of the hidden lines are edits (`+N more lines, K changed`), and a `write_file` overwrite diff skips long unchanged stretches so an edit deep in a large file is still shown. The new `/expand <n>` command prints a single tool result in full, including one folded into a compact tally, and `/expand` on its own lists recent results, so reading one result no longer means switching every result to expanded view with Ctrl+O. Closes #1289.
- Startup initialization now waits for the directory-trust disclaimer. `useAppInitialization`'s mount effect ran on the very first render, before the user could answer the trust prompt — React runs every hook regardless of which JSX branch a component ultimately returns, so the `<SecurityDisclaimer />` early return in `App.tsx` never gated it. An untrusted directory could therefore have its `agents.config.json` / `.mcp.json` read, its stdio MCP servers spawned via `TransportFactory.createStdioTransport()`, and its provider entries resolved — including a project provider shadowing the global one by name, which for `github-copilot` / `chatgpt-codex` attaches a live OAuth bearer token to a config-supplied `baseURL`. The gate now lives inside the effect itself and is ref-guarded, so nothing is read or spawned until trust is confirmed and initialization still runs exactly once afterwards. `--trust-directory` is unaffected. Closes #1244.
- Fixed bash and custom-tool output getting garbled when a multi-byte UTF-8 character landed on a chunk boundary. Closes #1305.
- Vertically center the welcome banner on tall terminals.

The banner sat flush at the top of the viewport on terminals taller than the banner itself, so a maximized window left the content stranded at the top. The banner's outer Box is now sized to the available rows and centers its children, so the block sits in the middle of the viewport at every terminal height while still fitting a standard 80×24 screen.

Also adds regression tests for the boot summary's working-directory label and for the new tagline text.
- Use the same button-based dropdown style for the provider and mode pickers as the model selector in the VS Code composer Configuration popover.
- Added slash command quick actions to the VS Code extension chat panel. Typing `/` in the input opens an autocomplete menu listing `/test`, `/explain`, and `/doc`, which insert a human-readable prompt template into the textarea so the user sees and can edit exactly what gets sent, alongside the existing `/clear` and `/copy` commands, which complete to their name and run as they always have. The menu only opens on a slash that starts a line, so URLs and paths are left alone.
- Added a TUI-style welcome screen to the VS Code extension's chat panel that displays the Nanocoder logo and open-source mission statement. It automatically hides when a session is loaded or messages are sent.
- The welcome screen now fits a standard 80x24 terminal. It sized itself against the whole terminal height, but fullscreen mode clips at the chat viewport — the terminal minus the input footer — so the last menu item and the tip were cut off with no hint anything was missing. The banner is now given the rows it actually has, and drops the block wordmark before the menu and tip when they are tight. Closes #1330.
- `write_file` now shows a real diff (added/removed lines) against the file's previous content when overwriting an existing file, matching `string_replace`'s colored-diff treatment, in both the confirmation preview and the post-execution result — including auto-accept/yolo mode, where the file is overwritten before the result is ever displayed. Writing a brand-new file still shows the full syntax-highlighted dump. Closes #1288.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.30.0

- Added first-class provider template for Groq to the setup wizard.
- Added first-class provider template for OrcaRouter to the setup wizard.
- Added a /commit slash command that generates Conventional Commit messages from staged Git diffs using the active LLM client. Thanks to @DeepamJha. Closes #757.
- Consolidated upload actions under a single '+' menu in the VS Code webview to reduce UI clutter and improve scalability for future attachment types.
- Added context attachment functionality with UI for file/folder chips and drag-and-drop support.
- Added Settings Tab to the VS Code extension webview for configuring providers and behavior directly from the UI.
- `list_directory` no longer includes file sizes by default — they cost an `lstat` syscall per file plus output tokens for information that's rarely needed just to orient in a directory. Pass `showSizes=true` to opt back in, or use `read_file` with `metadata_only=true` for a single file's size.
- Added a per-response token usage and estimated cost indicator. Every assistant message in the CLI now ends with a subtle gray footer showing the provider-reported token count and estimated cost (e.g. `Tokens: 4.2k | ~$0.01`), computed from models.dev pricing; the cost segment is omitted for local/free models and the footer falls back to the previous client-side estimate when the provider reports no usage. The VS Code extension shows the same indicator under each finished response, fed by the per-turn usage now returned on the ACP prompt response. Note: the estimate prices all input tokens at the standard rate — cache read/write discounts are not factored in, so costs can be overstated for providers with prompt caching. Closes #756.
- Moved the rest of nanocoder's configuration into the `/settings` menu, so you can set things up without editing `.json` files by hand. Settings are grouped into Appearance, Input, Behavior, Providers, MCP, and Advanced tabs. New menu items let you set the default mode, auto-compact, sessions, reasoning traces, tool auto-approval, and a Web Search API key; view your configured providers and MCP servers before opening the setup wizards; open the Tune Model and Connect IDE wizards; and see the active `NANOCODER_*` environment variables. Advanced also includes an in-app JSON editor for `agents.config.json`: edit strings with the cursor inside the quotes, flip booleans with the arrow keys, and save atomically (a crash can't leave a half-written file).
- Sunset `/setup-providers` and `/setup-mcp` in favour of `/settings`. Both retired names still work for now — they open the matching `/settings` tab with a notice instead of erroring. `/settings` now takes a tab argument (`/settings providers`, `/settings mcp`), MCP has its own settings tab, and provider edits made from settings apply to the running session instead of waiting for the next launch. Selecting a provider or MCP server in settings now opens that entry's edit/delete choice directly, with a separate row for adding a new one.
- Added editor code lenses to the VS Code extension: every function, method, constructor and class now carries `Explain Code` and `Generate Tests` links, and clicking one reveals the chat view and sends that symbol - instruction, `file:startLine-endLine` and the source, fenced with the document language - as a prompt. Symbols come from the language server, so no per-language parsing is involved, and the lenses can be turned off with `nanocoder.codeLens`. Long symbols are capped before being inlined, so a lens click on a large class cannot spend a whole context window on one turn. Also fixes a pre-existing hang where sending a message while a tool approval was still pending left the composer spinning forever. Closes #750.
- Added `@` mention autocomplete to the VS Code extension's chat composer: typing `@` opens a floating dropdown of workspace files, folders and open editors, and selecting one attaches it as a context chip. Search runs on the extension host, which merges your `files.exclude` and `search.exclude` settings into the exclude list so hidden files stay out of the dropdown, and a bare `@` lists open editor tabs with no disk I/O. Attached files are now read with a 100 KB cap and binaries are skipped, so a mis-picked lockfile can no longer swallow the context window. Closes #747.
- Added support for image uploads and pasting in the VS Code extension chat panel, allowing users to send multimodal messages (text + images) to the AI assistant.
- VS Code extension: Added `/copy code` and a Ctrl+Alt+Shift+C (Cmd+Alt+Shift+C on macOS) keybinding to copy the last code block from the previous assistant response.

- Added a copy-to-clipboard button to the VS Code extension's chat panel: hovering over a user prompt or agent response bubble reveals a clipboard icon that copies the raw markdown text and briefly shows a checkmark to confirm. Streamed agent responses always copy the latest in-progress text. Closes #746.
- `execute_bash` and custom tools now truncate long output by keeping both the head and the tail (tail-weighted) instead of only the head, so the actionable part of compiler/test-runner output (error list, failure summary, exit status) — which usually lands at the end — isn't discarded.
- Bound `string_replace` results to a context window around the edited range.
- Fixed the Atlas Cloud wizard to store provider-qualified GPT-5.6 model IDs, while preserving compatibility with existing shorthand configurations. Thanks to @RealBhupesh. Closes #803.
- Bound oversized tool results before they re-enter model context while preserving both the beginning and the actionable tail.
- Fixed `diff_edit` returning the entire modified file by limiting results to changed-region previews. Thanks to @RealBhupesh. Closes #795.
- Added a nanocoder svg pulse effect as a visual loading indicator in vscode extension. It uses the provided svg and css to create a pulsing animation that indicates when the agent is processing a request.
- Added `/commit --copy` (short form `-c`), which copies the generated Conventional Commit message to the system clipboard. If the clipboard is unavailable the message is still shown with a note, rather than being lost, and an unrecognised option now reports a usage line instead of being silently ignored. `/commit` also shows a spinner while the model generates the message, so the round-trip is no longer a silent pause - commands opt into this by declaring `progressLabel`.
- Defer ink and @/app loading in the CLI entry point until the interactive TUI branch, so --acp, --plain and auth paths no longer pay the Ink/App module-graph cost at startup.
- Fixed bash commands entered with `!` keeping the whitespace that followed the prefix, so `! git status` now runs `git status` instead of ` git status`.
- Fixed the VS Code extension's stop button leaving a request running. Two holes: `AcpSession.cancel()` aborted the current controller and immediately replaced it with a fresh one, so a cancel that landed before the turn read the signal — the window while the agent is still resolving the prompt's file references — handed the turn an unaborted controller and the stop was lost. The controller is now rotated when a turn begins instead. Separately, the extension never answered the agent's pending permission request when you hit stop: the tool card kept its spinner and Allow/Deny buttons, and because the request stayed on the pending list every later message was refused with "Please approve or deny the pending tool before sending a new message" until the window was reloaded. Stopping (or reconnecting after the agent process restarts) now resolves those requests as cancelled. Thanks to @akramcodez. Closes #864.
- Fixed `Cannot read properties of undefined (reading 'summaryParts')` when streaming from GitHub Copilot with reasoning models such as `gpt-5.3-codex`. Copilot's Responses API proxy rotates the opaque reasoning item id mid-stream while `output_index` stays stable, so the OpenAI Responses parser looked up state that was never registered and the stream died. Copilot's response stream is now normalized before it reaches the parser: a rotated id is mapped back to the reasoning item already tracked at that `output_index`, and a reasoning item that was never announced is announced first. Closes #719.
- Fixed the VS Code extension's thought dropdown expanding to nothing. Streamed tokens are batched behind a 150ms timer, and the reasoning/text routing flag was driven by the `reasoning-start` / `text-start` markers around a batch rather than by the deltas that filled it — so any provider whose ordering differs (the OpenAI Responses API defers `reasoning-end` until the reasoning item completes; openai-compatible providers reopen reasoning without closing text; some emit deltas with no start marker at all) delivered reasoning as assistant text and left the thought view empty. Routing now follows the delta type and flushes the pending batch before switching streams, so a batch always leaves on the callback it was filled for. Whitespace-only reasoning no longer emits an ACP thought chunk, is no longer stored on the message, and no longer opens a thought section, so the empty "Thought for 0s" bubbles are gone. Thanks to @akramcodez. Closes #853.
- Block IPv6 loopback in the `fetch_url` SSRF guard. The validator rejected `127.0.0.1` but let `http://[::1]:8080` through, so the loopback protection could be bypassed over IPv6. It now also rejects `[::1]` (and its expanded/IPv4-mapped spellings) and the `[::]` unspecified address. Closes #734.
- Fixed `filesChanged` being empty or incomplete in the `--plain --json` run report. The mutating-tool list matched `write_to_file`, `create_file` and `edit_file`, none of which are real tool names, so only `string_replace` edits were ever recorded - runs where the model used `write_file` or `diff_edit` reported no changed files at all. The list now matches the registered names in `source/tools/file-ops/`. The same phantom names were also driving two unreachable branches in the conversation-state summariser, which now recognises `string_replace` and `diff_edit`.
- Fixed the `usage` block in the `--plain --json` run report being emitted as all zeros for providers that report no token telemetry, and reading as zero total spend for providers that report input/output counts without a total. The block is now omitted entirely unless at least one token count is actually reported, and `totalTokens` falls back to input+output when the provider omits it, so downstream harnesses can distinguish "no telemetry available" from a genuine zero.
- Fixed multibyte terminal input being corrupted when an alternate-screen stdin chunk split a UTF-8 character, which could affect Korean and other IME input.
- Fixed an MCP server staying visible as connected when its initial `tools/list` call failed. `connectToServer()` now registers the client, transport, and config only after tool discovery succeeds, and closes the partially-established client on failure so its transport/child process doesn't leak.
- Fixed info, success, warning and error messages rendering their continuation lines one column to the right. Ink wraps text with `trim: false`, so when a word-boundary space fell exactly on the wrap column it became the first character of the next line - visible on `/commit` output at certain terminal widths. Messages are now pre-wrapped, and indentation the caller wrote itself is preserved.
- Fixed prompt history navigation returning an invalid value after reaching the end of the history. `getNextString()` now returns `null`, matching the behavior of the other history navigation methods.
- Fixed update checks incorrectly recording a successful check after a registry fetch failure, corrected `BoundedMap.has()` for entries whose value is `undefined`, and restored network-error classification for Node.js errno codes. Closes #739, #738, and #737.
- Fixed the VS Code extension's **Reject All** running rejection cleanups concurrently: `rejectAll()` fired the async `rejectChange()` without awaiting, so overlapping cleanups raced over shared editor state (stale tab snapshots in `closeEditors()`). Rejections now run sequentially, mirroring `applyAll()`. Thanks to @jmdlrg. Closes #725.
- Fixed short user messages wrapping mid-word in the VS Code extension chat. The message bubble carried `max-w-[85%]` on top of the turn wrapper's own `max-w-[85%]`, so the inner percentage resolved against the wrapper's shrink-to-fit width and squeezed each bubble to 85% of its own content - combined with `break-words`, "hey" rendered as "he" / "y". The bubble now uses `max-w-full` and the cap lives only on the wrapper.
- Fixed new tool calls landing back in an earlier card instead of a fresh one when a thought, reply, edit card, or plan update came in between. Closes #856.

Fixed a manually collapsed tool card re-expanding on its next update.

Reused one footer per agent turn instead of creating one per text segment.

Fixed a turn's copy button sometimes copying a newer turn's text instead of its own.
- Fixed the VS Code extension being unable to start the CLI on Windows. `where.exe` lists npm's unexecutable extensionless shim before `nanocoder.cmd`, and the first line was taken blindly; spawning a `.cmd` also fails with EINVAL because Node refuses to run one without a shell (CVE-2024-27980). Discovery now ranks `where.exe` matches by extension, the CLI is launched via the JS entrypoint resolved from the shim, and a `.cmd` that cannot be resolved falls back to a quoted shell spawn. Spawn failures are also caught and reported in the Nanocoder output channel instead of being swallowed as an unhandled rejection that left the UI stuck on "Connecting".
- Fixed the provider wizard appearing to hang after picking models. Finishing model selection with `d` returned to the raw provider template list, where the only way to proceed was scrolling past every template to a trailing "Done & Save" — a ~34-row screen that overflows a normal terminal, so the entry was off screen and the wizard looked stuck. Adding a provider now lands on the wizard's root menu, which offers "Done & Save" up front, and the template, edit, and MCP server lists scroll within the terminal height instead of overflowing it.
- Grouped the VS Code extension's streamed thoughts into a single expandable section per response instead of one dropdown per thought block. Thoughts interrupted by answer text or tool calls now resume in the same section, separated by a blank line, and the header reports the total time spent reasoning ("Thought for 12s") rather than one short duration per fragment. The section still auto-expands while thoughts stream and collapses when they stop, but stops doing so once the user toggles it by hand. Closes #854.
- Fixed an issue where the VS Code extension failed to locate the Nanocoder CLI for users using Node version managers (NVM, Volta, fnm, pnpm, bun). A fallback directory scan is now performed when `which`/`where` cannot resolve the binary under the extension host's minimal PATH. The child-process PATH is also enriched with the CLI's directory only when a co-located `node` binary is present, preventing shadowing of a user's version-manager Node. Thanks to @akramcodez.
- Setup wizard's config location picker now shows the resolved path next to each option instead of a bare label.
- Fixed a renamed session losing its manual title when reopened in the CLI. The ACP agent rebuilds the session record field-by-field on every save and wasn't carrying `titleManuallySet` through, so the flag was dropped from disk after the next message. The title survived inside the VS Code extension via its own guard, but the CLI's autosave then saw an unflagged session and overwrote the user's name with an auto-derived one.
- Bound oversized multi-file `git_diff` results to a 20-entry diffstat while preserving the total file count, and kept file-scoped results as bounded head-and-tail patches.
- Prevent concurrent file-cache reads from clearing a newer pending read.
- Fixed ACP provider discovery after the SDK 1.3 update by including the required provider identifier.
- VS Code extension: `/copy` and `/copy code` now address the whole last assistant response rather than its final text fragment, so a tool call between the code block and the closing prose no longer hides the block. Also collapses inner whitespace in the `/copy  code` intercept, reports "No response to copy yet" on an empty transcript, and replies with a pointer instead of "Unrecognized slash command" if `/copy` reaches the ACP agent.
- `search_file_contents` no longer puts a blank line between context-free matches, and decides its layout from the `contextLines` argument rather than sniffing each match for a newline. A context block that collapsed to a single line (single-line files, or when truncation dropped every newline) previously rendered with the exact-match header and a doubled line number.
- `search_file_contents` now formats results grep-style (`file:line:content`, one line per match) instead of spreading each match across three lines with a blank separator. Matches with `contextLines` still show the full multi-line context block, now with a `-` header separator matching grep's convention.
- Fixed user-typed `!` bash commands showing no output in the transcript. Previously the completed card only displayed the command, a status dot, and a token count — the actual result was sent to the model but never shown to the person who typed the command. Completed `!` commands now render their stdout and stderr (tail-capped at 20 lines, with a note when earlier lines are hidden). Model-invoked `execute_bash` calls keep their compact display.
- Add token usage block to the --plain --json run report. Downstream tooling consuming headless JSON output can now read input/output/total token counts per run, when the provider reports them. Closes #821.
- Fixed the unreadable selection highlight in the setup wizards and other list selectors. `ink-select-input`'s built-in indicator and selected-label renderer hardcode a dark `blue` that ignores the active theme and all but vanishes against a dark terminal; every selector now routes through `StyledSelectInput` and highlights with the theme's `primary` colour instead. Also raised five themes whose highlight or body text fell below WCAG AA contrast against their own background (cherry-blossom, ayu-light, everforest-light, volcanic-ash, solarized-light). Closes #827.
- Dropped `toLocaleString()` thousands-separators from strings returned to the model (`read_file`'s metadata output and validator error, `list_directory`'s per-entry size, and `@file`-mention metadata). Comma separators cost extra tokens without adding meaning for the model. Left them in place in the terminal display components, where they're actually useful.
- Return a useful preview before requiring ranged reads for very large files
- Fix notification titles showing stale project name after changing directories with /cd
- Made the per-response usage and cost footer optional. The gray footer under each assistant message is still on by default, but can now be turned off via `/settings` → Behavior → Tool Results and Thinking → **Usage & Cost Footer**, or by setting `showUsageFooter` to `false` in the preferences file. Turning it off removes the footer line entirely - both the provider-reported tokens and cost and the client-side token estimate - and applies to replayed session history and subagent transcripts as well as live responses. The preference is read per message, so toggling it takes effect from the next response without a restart, and the models.dev pricing lookup is skipped altogether when the footer is off.
- The VS Code chat panel now shows the agent's queued work, not just what it has already done. Every tool call in a turn is announced before the batch runs, so the checklist reads queued → running → done, and rows are labelled in plain English ("Reading source/x.ts", "Running pnpm test") instead of raw tool names. Queued edits read "Edit x.ts" until they actually run, and their Open Diff action only becomes clickable once the diff exists — previously the card claimed the edit was already done and clicking through raised "Change not found". File edits render as their own card with an Open Diff action again — the panel had been matching tool names the agent never sends, which made that card unreachable and left failed edits spinning forever. Cancelling a turn now settles every queued row rather than leaving the ones behind the cancelled tool spinning, which also fixes the same stall in other ACP clients such as Zed. The task checklist is now scoped to the turn that produced it instead of one card reused for the whole session.
- Pressing Escape in the VS Code extension's chat panel now instantly cancels an in-flight LLM request, mirroring the Stop button.
The listener is registered on the webview's `document` (not just the chat input) so it fires even when focus has moved to a tool card, button, or the streaming response area.
Also added a `nanocoder.cancel` command for the Command Palette.
The backend already tears down the in-flight request via `AbortController` when a cancel is received, so this stops token generation immediately rather than just hiding output, and cancelling now shows a clean "Cancelled by user" note inline in the chat instead of an error toast.

Cancelling while a tool is waiting for approval no longer wedges the chat.
Previously the pending permission resolver was left in place, so the extension kept reporting an outstanding prompt and rejected every later message with "Please approve or deny the pending tool" until the window was reloaded.
Cancelling (or starting a new chat) now answers any outstanding permission requests with a cancelled outcome and dismisses their approval cards.

Fixed cancelled tool cards rendering with the error icon.
ACP has no `cancelled` tool status, so a cancel arrives as `failed` with `Cancelled by user` in the raw output, but the webview matched that string case-sensitively against `cancelled` and never hit it.
- Improved session management in the VS Code extension:

- **Session renaming**: Sessions can now be renamed directly from the History view. A `renameSession` ACP extension method (`extMethod`) is implemented on the CLI's ACP agent and backed by the existing session manager, so a session's title can be updated in place without a full resume.
- **History view navigation**: Creating a new chat or resuming a session from the History list now returns to the active chat view instead of leaving the panel stuck on the session list.
- Typing `/settings` in the VS Code chat no longer claims the command is unsupported in the GUI. The extension gained a Settings tab, so `/settings` now points at it the same way `/model` and `/provider` point at the header dropdowns.
- Clarify read-before-edit refusal messages to specify that files over 300 lines need a ranged read
- Increased the bounded terminal content width from 120 to 200 columns so wide terminals use more available space while retaining a sane layout cap.
- Fixed **Done & Save** in the provider wizard not saving. It routed to the Configure Mode-Specific Providers screen, which a first run has nothing to say to: a user who had just entered one API key was shown four modes marked `(Unconfigured)` and had to find the `Done` row before reaching the summary. Mode-specific providers are now an opt-in `Configure mode-specific providers` entry in the provider menu that returns you to that menu when you're finished, and **Done & Save** goes straight to the summary. Mode providers already in the config are carried through a save that skips the step.
- `write_file` no longer echoes the full file contents back after writing. The model already authored that content as the tool call arguments, so returning it again was pure duplication that scaled with file size and got re-sent on every later step of the agent loop. The confirmation message (line/char/token counts) is unchanged.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.29.0

- Added the ability to attach to a running subagent session from the terminal UI for interactive debugging. This feature allows users to inspect exactly what a subagent is doing in real-time, including streaming text and reasoning. You can press `Ctrl+S` while a subagent is running to attach to it, cycle between multiple running subagents, and press `Esc` to detach.

- Added **privacy-aware prompt scrubbing**. A new `PrivacyContext` scrubs sensitive content from prompts before they leave your machine, with tool-argument rehydration and privacy session support, a `/privacy` command to inspect what is being scrubbed, and automated scrubbing telemetry notifications. Thanks to @akramcodez.

- Added an **interactive questions system for plan mode**, so the agent can ask structured questions while planning instead of guessing. Thanks to @akramcodez. Closes #96.

- Added **mode-specific provider and model configuration**, so each development mode can use its own provider and model. Thanks to @akramcodez. Closes #277.

- Added **dual TUI screen modes**, with a more reliable `/clear` and graceful exit handling. Thanks to @llupRisinglll.

- Added **multiline cursor navigation and word-jump** in the input box. Thanks to @llupRisinglll.

- Added **`--resume` / `--continue` CLI session flags**. `--continue` (`-c`) resumes the most recent session for the current directory, and `--resume [id]` (`-r`) resumes a session by id, list index, or `last`, with a bare `--resume` opening the session picker at startup. Thanks to @llupRisinglll.

- Added a **fuzzy search filter to the `/model` picker**, with a capped, centered scrolling window so large model catalogs no longer overflow the terminal and the current model is preselected. Thanks to @rakshith1928. Closes #683.

- Added **PDF and DOCX support to `read_file`** via get-md, so those documents can be read directly. Thanks to @akramcodez.

- Added a **`doctor` diagnostic command** that checks your setup and reports common configuration problems. Thanks to @Dhirenderchoudhary. Closes #609.

- Added a **`retry` command** to re-run the last user turn. Thanks to @Dhirenderchoudhary. Closes #608.

- Added **message queueing while the agent is busy** so you can type ahead. Queued messages can be recalled before streaming, are truncated properly on narrow terminals, and no longer double-dispatch. Thanks to @Dhirenderchoudhary. Closes #597, #598.

- Added **estimated dollar cost tracking to `/usage`**, with a per-provider cost breakdown and a cumulative per-call cost history. Thanks to @rakshith1928. Closes #602.

- Added a **`--json` output flag** to the non-interactive plain run path. Thanks to @OMEE-Y.

- Added a **`diff_edit` tool for nano-profile models**. Thanks to @Dhirenderchoudhary. Closes #604.

- Added **automatic diagnostics after file edits**, surfacing errors introduced by an edit right away. Thanks to @2409324124. Closes #538.

- Added the **foundation for semantic memory** (storage layer and initial wiring), groundwork for upcoming memory features. Thanks to @Dhirenderchoudhary.

- Reworked the client to a **stateless API with history-boundary rehydration**, improving conversation reliability. Thanks to @akramcodez.

- Added a **Together AI provider template and docs**, and **MiniMax Coding now defaults to MiniMax-M3**. Thanks to @octo-patch. Added **Atomic Chat local provider configuration docs**. Thanks to @yanalialiuk.

- Fix: **`nanocoder.tune` loading and configuration precedence** from `agents.config.json` now resolve correctly. Thanks to @rakshith1928. Closes #648.

- Fix: **patch malformed SSE termination strings from providers**, preventing stream parsing errors. Thanks to @akramcodez. Closes #614.

- Fix: **bound slash command completions** so the menu no longer overflows. Thanks to @2409324124. Closes #624.

- Fix: **decouple console log verbosity from `NODE_ENV`** and quiet noisy LSP discovery logs. Thanks to @A-S-Manoj. Closes #606.

- Fix: **removed the `strip-ansi` runtime dependency**. Thanks to @2409324124. Closes #643.

- Docs: added a **Simplified Chinese README** and **Traditional Chinese** translations, with fixes to the Simplified Chinese copy, plus a star-history chart. Thanks to @2409324124, @jason1015-coder, and @zerone0x.

- Updated dependencies: `@ai-sdk/google`, `@ai-sdk/openai-compatible`, `undici`, `diff`, and `knip`.

- The **VS Code extension** saw major work this cycle (ACP process manager and handshake, a chat sidebar webview with tool-permission and diff UI, session persistence, and Tailwind styling). It is versioned separately from the CLI. Thanks to @akramcodez and @Dhirenderchoudhary.

- File tools now resolve relative paths against the shell's current working directory, and `cd` in bash persists across commands — so relative reads and edits work after moving into a subdirectory or worktree. File tools also accept absolute paths that point inside the project, and can still reach the project root or a sibling worktree after `cd`-ing into a subdirectory.

- Added a tabbed `/settings` dialog with searchable categories, so settings are easier to scan and filter from the TUI. Thanks to @llupRisinglll. Closes #471.

- **Added a native VS Code GUI**. The VS Code extension now ships a sidebar chat powered by the Agent Client Protocol (ACP): the extension spawns and manages `nanocoder --acp` itself - nothing to run in a terminal. Responses stream with collapsible thinking sections, tool activity renders as live cards, and file edits open in VS Code's diff viewer. Thanks to @akramcodez.
- **Sessions in the GUI**: conversations persist to disk, with a New Chat action, a session history view with resume and delete, and full thread replay (including thinking and completed tool cards) on resume.
- **Provider, model, and mode switching** from dropdowns in the chat header, with the model list refreshing on provider switch.
- **Slash commands in the GUI**: `/help`, `/clear`, and custom commands from `.nanocoder/commands`; CLI-only commands explain themselves, and messages starting with file paths are not mistaken for commands.
- **Interactive tools in the GUI**: `ask_user` questions render with one button per answer; tool approvals show Approve/Deny inline.
- **Live progress**: subagent runs stream token/tool counts onto their card, and the task tool (`write_tasks`) renders as a live checklist via ACP `plan` updates - which also lights up in other ACP clients like Zed.
- **Cancellation**: Stop ends the whole turn - the current tool aborts, queued tools are skipped, and no follow-up model request is issued.
- **Robust CLI spawning**: the extension resolves the login shell's PATH (nvm-friendly when VS Code launches from the Dock), runs the CLI in the workspace folder, validates `nanocoder.cliPath`, and surfaces the last stderr line in the crash dialog. Fixed a silent `--acp` startup crash when the working directory was unwritable.
- **Legacy WebSocket companion mode is now opt-in** (`nanocoder.autoConnect` defaults to off); extension docs rewritten around the GUI.

- Fixed static vs. live content misalignment in `--alt-screen` (fullscreen) mode. The chat transcript and the input/tools footer now share the same left column, so assistant messages, tool results, and the input line up cleanly. The fix moves the footer out to the transcript's padded column rather than pushing the transcript into the scroll viewport's clip window (which was clipping the first character of each line).

- **Removed emoji badges from the `ask_user` tool**. Questions no longer render a question-type emoji next to the prompt, and the tool schema no longer advertises them to the model.
- **`ask_user` now always shows the answer**. The tool result renders the full Question/Answer block even in compact tool display mode, instead of folding into the tool tally and hiding what was answered.

- Command suggestions now appear as soon as you type `/`, and Tab selects the highlighted suggestion. Previously the menu was Tab-triggered and often failed to render, especially in alternate-screen mode. Recalling a `/command` from history with the arrow keys no longer opens the menu, so ↑/↓ keep navigating history freely — the menu returns as soon as you type.

- **Image attachments now leave an `[Image #N]` placeholder in the message**. Dragged or typed image paths are no longer silently stripped from the user message - each becomes a numbered `[Image #N]` placeholder (mirroring the `[Paste #N]` convention), numbered after any images already attached via Ctrl+V, and highlighted in the chat history like `[@file]` mentions.

- Fixed provider configuration loading so existing providers are preserved and startup falls back to a working provider instead of freezing. Thanks to @llupRisinglll.

- Fixed Ctrl+S not cycling between multiple parallel subagent sessions. The attached-session transcript renders through Ink's append-only `<Static>`, so switching agents never printed the new agent's messages; the view is now remounted per agent with a terminal wipe (same treatment as /clear), and rapid Ctrl+S presses cycle reliably.

- -adding **typing svg in README.md showing "Meet Nanocoder" and "your private, local first ai coding assistant"** Thanks to @jason1015-coder.

- Added **Thesean AI as a provider template**. The `/setup-providers` wizard now includes Thesean's Ship endpoint with Anthropic-compatible Claude models (`ship-like/claude-opus-4-8`, `ship-like/claude-sonnet-5`, `ship-like/claude-haiku-4-5`), plus a new docs page covering configuration and available models.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.28.1

- Added **image attachments on user messages**. Paste an image from the clipboard with **Ctrl+V** (via `osascript` on macOS, `wl-paste`/`xclip` on Linux, PowerShell on Windows), drag an image file into the terminal, or type a path - quoted, unquoted, and macOS backslash-escaped paths are all recognised, and `http(s)` URLs are left untouched. Attachments (PNG/JPEG/GIF/WebP, up to 10 MB) show above the input box and **Ctrl+X** removes the last one; references are stripped from the text and sent as image parts to vision-capable models. A missing clipboard tool now logs a debug breadcrumb instead of silently no-op'ing. Thanks to @ragini-pandey. Closes #572.

- Added **skill promotion and demotion**. Skills can now be promoted and demoted between project and personal scope, with a `--move` flag to relocate rather than copy the skill files.

- Fix: **slash commands now run with their arguments**. Once a space is typed after a slash command, the completion menu hides so Enter submits the full command with its arguments instead of selecting a completion and dropping everything after the command name.

- Fix: **the chat view no longer snaps to the bottom when a slash command completion menu opens**. The completion and file-suggestion menus now render inside the bounded input layout, so the container expands without disrupting the window height calculation that previously forced the history to scroll in smaller terminals. Thanks to @Dhirenderchoudhary. Closes #581.

- Fix: **empty frontmatter blocks are recognised** instead of leaking `---` markers into the body or throwing. `splitFrontmatter` now matches an empty block, and `extractRawFrontmatter` uses the shared `parseYamlObject` helper so an empty subagent frontmatter flows through to validation and surfaces a clear `name is required` error. Thanks to @Fadhlan. Closes #592.

- Fix: **`ask_user` unwraps label-as-key option objects**, so options expressed as a `{ label: value }` map render as readable choices.

- Fix: **surface real network errors instead of mislabeling them as context overflow**. A failed request from a network error is no longer misreported as exceeding the context window.

- Fix: **size MoE models by total parameter count, not active count**, when auto-resolving the tool profile, so mixture-of-experts models get the correct tune.

- Fix: **number formatting on the `/copy` command** output.

- Docs: clarified **MCP tool profile visibility** and documented the image-attachments feature. Thanks to @zerone0x. Closes #593.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.28.0

- Added **Agent Client Protocol (ACP) support**. Nanocoder can now run as an ACP agent (`nanocoder --acp`), exposing its conversation, tool-calling, and permission flows over the protocol so it can be driven by ACP-compatible editors and clients (Zed and others). New `source/acp/` module covers the agent, server, session, conversation loop, content conversion, capability negotiation, and permission handling. Thanks to @Avtrkrb. Closes #529. Follow-up work added the missing ACP docs, kept the parallel tool-execution loop in sync with the plain shell, and made `NANOCODER_MAX_TURNS` configurable (with a raised default) so long ACP and plain-mode runs are not cut short.

- Consolidated the **built-in tool surface from 33 tools down to 19** and added **automatic tool profiling**. Tasks collapse from four tools into a single TodoWrite-style `write_tasks` (replace-whole-list, no IDs for the model to juggle); file ops merge delete/move/copy/create_directory into one `file_op`; git shrinks from eleven tools to six (status/diff/log/add/commit/pr) with rarer operations going through `execute_bash`. A new `auto` tune profile - now the default - infers `full`/`minimal`/`nano` from the model's parameter count, so small local models automatically get the slim tool set and prompt while large/cloud models are unchanged. The resolved profile re-resolves live on model switch and is surfaced in the input indicator (e.g. `tune: nano (auto)`). `/usage` and the context indicator now rebuild from the live tune/mode/model with the profile-filtered tool count, so usage and context reporting are trustworthy. Roughly 6.3k lines removed.

- Added **structured tool results and single-source validation**. Tool arguments are now type-checked against each tool's JSON schema at the execution boundary (`schema-validate.ts`), so malformed model output returns a clear field-level error the model can self-correct from, instead of being coerced at the render layer. Validation runs through the single `withValidation` seam shared by both the native and XML-fallback execution paths, ahead of any per-tool validator. Approval policy is likewise centralised and the old global mode context removed, so the current development mode (including a mid-run switch) is honoured consistently across the main loop and subagents.

- Added **session resume with full history replay**. Resuming a saved session now replays the message and tool-call history into the chat view via a new `session-history-renderer`, so you pick up exactly where you left off with the conversation visible rather than an empty screen. Companion fixes resolved an autosave race, history-truncation, and resume edge cases, with regression coverage. Thanks to @akramcodez. Closes #545.

- Added the **`/copy` command** to copy the most recent assistant response to the system clipboard. Cross-platform via `clipboardy` (pbcopy / xclip / clip.exe), with a clear warning when there is no assistant message and a surfaced error when the clipboard write fails.

- Added **read-before-edit guards and tool-call loop detection for local models**. `string_replace` and `write_file` now require the file to have been read first, and a tool-signature tracker detects a model repeating the same tool call in a tight loop. Both make smaller local models materially safer to run unattended.

- Added a **skill linter** (`/skills check <name>` and a `check_skill` tool) that validates a bundle from disk with the same parsers the loader uses, so a PASS means it will load. It is wired into `/skills create` so the model verifies and self-corrects what it generates, and it lints member template bodies (unsupported mustache tags, unbalanced or unclosed sections, placeholders referencing undeclared parameters), not just frontmatter. Also added **optional command arguments**: inline defaults (`name=default`) and conditional sections (`{{# name }}`, `{{^ name }}`) in command bodies, plus inverted-section support in custom-tool templates via a shared section engine. Fixed subagents ignoring the development mode (the executor captured `normal` once at startup and never updated it).

- Added **Atlas Cloud** as a first-class provider and sponsor, with a wizard onboarding template and a dedicated provider docs page.

- Added the **Requesty** provider (https://requesty.ai) as a first-class OpenAI-compatible provider, mirroring the OpenRouter integration with a name matcher, app-attribution headers, a wizard onboarding template, and docs. Thanks to @Thibaultjaigu. Closes #589.

- Added **API-reported context usage** with an estimate fallback. The `ctx: NN%` indicator now reflects provider-accurate token counts when the model reports them (captured from the final step's `usage`, not the tool-loop-summed `totalUsage`), falling back to client-side estimation otherwise. Estimated figures are marked with a leading `~` (`ctx: ~42%`); API-reported figures render bare. Thanks to @JimStenstrom. Refs #381. Follow-up work anchored the API figure across turns, counted real tool definitions in the auto-compact gate, and added a tiktoken-based generic fallback tokenizer for more accurate counts on models without a native tokenizer.

- Added **git branch display** in the boot summary and `/status` panel, with a narrower-terminal-friendly rendering. Thanks to @ragini-pandey. Closes #539.

- Reworked **provider model discovery UX** in the wizard, surfacing real discovery errors instead of silently falling back, and showing model names in the selection list with long labels truncated by ellipsis. Thanks to @akramcodez and @Dhirenderchoudhary. Closes #554.

- Added **arrow-key navigation and highlighting for slash-command completion**. The completion menu now navigates with the arrow keys, with the double-submit-on-select bug fixed (TextInput ignores Enter; UserInput handles select-then-submit behind a guard flag) and `customCompletion` restored. Thanks to @rakshith1928. Closes #578.

- Added a **force-compact-and-retry fallback**. When the LLM server rejects a request for exceeding its context window, nanocoder now compacts and nudges the conversation to continue instead of failing outright. Thanks to @lordoski. Closes #546.

- Added **timeout, output limits, and abort support** to the bash executor, with regression tests covering the executor lifecycle. Thanks to @akramcodez. Closes #547.

- Custom display: **failed tool results condense to a one-liner in compact mode**. Generic `Error:` / `Validation failed:` results now render as a short red line (e.g. `write_file failed.`) in compact display mode, while the model still receives the full error in history and non-compact mode still shows it in full.

- Improved **`ask_user` prompt rendering**: dropped the leading `?` from the header, fixed spacing and the hanging indent, added arrow-key navigation, and normalised object-shaped options to readable strings (preferring a label over a value id).

- Improved **`@`-file-mention handling**: mention placeholders are kept in the chat instead of being expanded inline, and large-file inlining is capped to avoid blowing up the prompt.

- Fix: **Copilot GPT-5 reasoning streams** are now handled correctly via an `@ai-sdk/openai` patch and chat-handler changes, so reasoning content streams properly instead of breaking the response. Thanks to @EntropyParadigm. Closes #577.

- Fix: **propagate `AbortSignal` to streaming bash execution**, so cancelling a turn actually stops a long-running streamed command. Thanks to @Dhirenderchoudhary. Closes #550.

- Fix: **prevent silent overwrite of corrupted config files**. A corrupted `agents.config.json` no longer gets silently clobbered; the wizard now honours the `projectDir` prop for config-path resolution and the infinite render loop on the `existingProviders` default param is resolved, all with regression coverage. Thanks to @Dhirenderchoudhary. Closes #551, #552.

- Fix: **`read_file` returns an empty marker instead of throwing on empty files**, including range and metadata-only reads, with the `EMPTY_FILE_MARKER` constant extracted (later renamed `EMPTY_CONTENT_MARKER`) and tests for files containing only a newline. Thanks to @ragini-pandey. Closes #530.

- Fix: **prevent orphaned tool results from breaking LLM compaction**. A tool-aware boundary in the converter and summariser stops a recent-tail slice from splitting a tool-call group, which previously produced empty model output after compaction.

- Fix: **`/` key no longer scrolls the chat view to the bottom**. Thanks to @itsishant. Closes #590.

- Fix: **close the chokidar watcher if daemon startup throws**, and move the daemon stop-handler setup before resources start so a failed lockfile write calls `stop()` and cleans up. Thanks to @OMEE-Y and @rakshith1928. Closes #553, #557.

- Fix: replaced a stray `console.log` in `message-queue.tsx` with the structured logger. Thanks to @A-S-Manoj. Closes #588.

- Fix: added subagent context window overrides so delegated agents can run with a different context limit than the main session, and resolve provider names case-insensitively with custom CA bundle support for provider TLS. Thanks to @zerone0x.

- Added a `tmp >=0.2.6` override to resolve a path-traversal advisory in a transitive dependency. Thanks to @ragini-pandey.

- Large **refactor and dead-code sweep**: unified tool-call ID generation, extracted a shared `useWizardForm` hook, consolidated session-override managers, added message-factory helpers, deduped config loaders / git exec / command dispatch / conversation-loop flush, extracted `StyledSelectInput` and `makeSimpleToolFormatter`, and deleted several dead modules and orphaned exports (including `fetch-local-models` orphaned by an earlier removal).

- Updated the **Nanocoder Battlemap** competitive comparison and refreshed the README and docs.

- Dependency updates: `ai` 6.0.174 -> 6.0.193, `@ai-sdk/openai`, `@ai-sdk/openai-compatible`, `@ai-sdk/anthropic`, `@agentclientprotocol/sdk` 0.22.1 -> 0.25.0, `undici`, `esbuild`, `@biomejs/biome` 2.5.0, `lint-staged` 17, `@types/node`, `@types/vscode`, and other transitive bumps tracked through the lockfile. Added `clipboardy ^5.3.1` for `/copy`.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.27.0

- Added **Skills**, a unified extension primitive that brings commands, subagents, and tools under a single ergonomic surface. Two forms over one primitive: **single-file** (a `.md` in `.nanocoder/commands|agents|tools/`, fully backwards-compatible with the existing flat dirs) and **bundle** (a directory under `.nanocoder/skills/<name>/` with `skill.yaml` plus optional `commands/`, `agents/`, `tools/` subdirs). Bundles are for multi-piece features that need to ship and version together: a bundle's subagent automatically gets its sibling tools, scoped tools are hidden from the global tool list (default for bundles, opt-in for single-file), and bundle commands auto-namespace (`commands/status.md` in bundle `git` invokes as `/git:status`). New `/skills` slash command lists everything loaded, and bundled members fan out into the existing `CustomCommandLoader`, `SubagentLoader`, and `ToolManager.registry` so downstream consumers keep using their familiar registries. Closes #515.

- Added **event-triggered skill runs** via a new per-project **daemon**. Skill members can declare `subscribe:` blocks in frontmatter (or a bundle manifest) and the daemon wakes them on `file.changed` and `schedule.cron` events. The daemon (`nanocoder daemon <start|stop|status|logs>`) runs as a long-lived background process with a lockfile, Unix-socket IPC, and installers for launchd (macOS) and systemd user units (Linux). The interactive TUI never starts event sources, so file watching and cron only run when you opt in. Triggered runs execute in a new internal **headless** mode (no `ask_user`, no foreground confirmations) which supersedes the legacy `scheduler` mode. Per-subscription `confirm: true` opts into `plan` mode instead. Backpressure caps per-subscription concurrency and trailing-debounces `file.changed` by 500ms so chatty save loops don't pile up.

- Removed the legacy `source/schedule/` module (`runner`, `storage`, `index`, `types`). Schedules are now expressed as `schedule.cron` subscriptions on a skill member and dispatched by the daemon. The old `useSchedulerMode` hook, `scheduler-view` component, and the `.nanocoder/schedules.json` / `.nanocoder/schedules/*.md` storage layout are gone. The `/schedule` command has been trimmed and refocused around the new model. Closes #524.

- Added **Custom Tools**: markdown-defined, model-callable tools that sit between custom commands (prompt injection only) and MCP servers (full external process). Drop a `.md` into `.nanocoder/tools/` (project) or `~/.config/nanocoder/tools/` (personal), declare parameters in YAML frontmatter (with JSON Schema-style `type`, `required`, `pattern`, `maxLength`, etc.), and write a shell command body using `{{ name }}` and `{{# section }}` template placeholders. All substitutions are shell-quoted to prevent injection. Includes `approval` (`always`/`never`) and `read_only` flags that participate in mode policy: plan mode requires `approval=never && read_only=true`, scheduler/headless requires `approval=never`. New `/tools create <name>` scaffolds a template and asks the model to help fill it in. Project tools shadow personal ones by `name`, and they register into the same `ToolManager` registry as built-ins and MCP tools so `/tools`, subagents, and mode filtering see them through a single unified registry. Closes #520.

- Added **LLM-based context compaction** as the default `/compact` strategy. The active model writes a structured markdown summary of the compressible segment (Context / Decisions / Files modified / Tools used / Open questions) using a dedicated summariser prompt, replacing the older messages with one synthetic summary while recent messages are kept verbatim. Higher fidelity than mechanical truncation at the cost of one extra round-trip. New `strategy` field in `autoCompact` config (`llm` default, `mechanical` legacy), new CLI flags (`--llm`, `--mechanical`, `--strategy <name>`), and automatic fallback to mechanical compression on LLM failure (network error, empty response, summary larger than original). Auto-compact uses the same strategy.

- Added **OpenRouter request configuration** via a dedicated `openrouter` block on the provider config. Forwards OpenRouter-specific request body fields (`provider` routing rules, `reasoning`, `plugins`, `models` fallback list, `service_tier`, `route`, `user`, etc.) on every request - always-on transport/routing concerns, not gated by `/tune`. Provider is detected by name (case-insensitive). `tune.modelParameters.reasoningEffort` populates `openrouter.reasoning.effort` when unset; explicit values on the provider config always win. Closes #519.

- Added **config lint** at startup. Surfaces common misconfigurations as warnings before they cause silent failures - e.g. an `openrouter` block on a provider that is not OpenRouter, unknown fields, type mismatches. Includes a full test suite. Closes #523.

- Reworked **OpenRouter model selection** in the provider wizard. Replaced the previous list with a paginated, searchable `ModelSelectionList` (12 visible items, page navigation, multi-select with running counter, select-all, error state). Makes browsing OpenRouter's hundreds of models actually usable from the wizard. Closes #516.

- Added **unified Session Service** for key generation and session infrastructure. Consolidates the various ad-hoc keying strategies scattered across commands, handlers, and tool result display into one place. Touched 50 files across handlers, commands, hooks, and the chat handler, removing duplicated key-derivation logic and shrinking `useAppState` by ~38 lines. Fully closes #229.

- Added the **Nanocoder Battlemap** - a long-form competitive comparison doc covering Nanocoder against Claude Code, OpenAI Codex CLI, Gemini CLI, Aider, OpenCode, Crush, and Pi across twelve axes (license, pricing, local-model support, MCP, extensibility, tool-calling, subagents, surface, plain mode, stars, contributors, telemetry). Honest where Nanocoder leads, honest where it does not. Closes #423.

- Made code blocks **copyable without ASCII artifacts**. Reworked the markdown parser and `AssistantMessage` rendering so fenced code blocks render as plain selectable text without surrounding box borders that previously got copied into the clipboard. Thanks to @aravindinduri.

- Fix: streaming OOM on long responses. `StreamingMessage` was calling `wrapWithTrimmedContinuations()` on the entire growing assistant message on every ~150ms flush, allocating per-line arrays proportional to the full message size. A ~37k-token (~150 KB) response would overwhelm GC and crash the 4 GB Node heap. Now slices the message to a bounded tail (`MAX_LINES * textWidth * 4` chars, snapped to a newline boundary) before wrapping, so per-render work is constant in the visible window rather than linear in total streamed content. Thanks to @abhishekDeshmukh74. Closes #526.

- Fix: performance entry buffer OOM in long sessions. React 19's `react-reconciler` (dev build) calls `performance.measure`/`performance.mark` on every render, and Node's built-in fetch (undici) pushes a resource-timing entry per HTTP request. Both write to the same global buffer, which nanocoder never drained. Over long subagent-heavy sessions the buffer accumulated millions of entries until V8 thrashed in mark-compact GC and crashed with `Ineffective mark-compacts near heap limit`. Fix installs an unref'd 30s interval that calls `performance.clearMarks()` / `performance.clearMeasures()` in the Ink render path. Thanks to @ragini-pandey. Closes #521.

- Fix: auto-compact ignored the per-provider `contextWindow` override. The auto-compact threshold was computed against the model's default context window even when the provider config narrowed it, causing compaction to fire late (or not at all) on providers configured with a smaller usable window. Closes #525.

- Fix: surface real provider errors instead of `[object Object]`. The error parser now extracts meaningful messages from AI SDK errors (status codes, body excerpts, nested `responseBody` fields) before they reach the UI, so model and API failures show up as actionable text instead of an opaque stringified object.

- Fix: removed dead MCP server hosts from the wizard templates. `remote.mcpservers.org` and a handful of other defunct discovery endpoints were still listed in `mcp-templates.ts` and would silently fail when selected. Companion dead-URL guard in `mcp-client` prevents the wizard from surfacing entries it cannot reach.

- Fix: markdown parser regressions in fenced code extraction. Indented fenced code blocks (e.g. inside list items) now extract correctly, fenced blocks nested inside blockquotes are no longer split out (they belong to the quote), and indented list continuations are preserved as list text instead of being misparsed as indented code. Removed indented-code extraction from the shared markdown parser entirely - only fenced blocks split out for copyable rendering.

- Fix: tightened the task management section of the system prompt to reduce over-eager task list creation on small jobs.

- Minor: nudged the system prompt to avoid markdown tables in output. Tables render poorly in the terminal even though the markdown converter supports them, so the model is now steered toward bullet lists or short prose.

- Fix: Nix packaging - reproducible pnpm 11 builds via `pkgs.pnpm_11` now that nixpkgs PR #505103 has landed. Drops the version-override scaffolding, the `chmod +x pnpm.cjs` postInstall hack, and the `manage-package-manager-versions` `replaceStrings` patch from the previous release. Also documents and works around an upstream `fetch-pnpm-deps` shell bug (`export VAR value` without `=`) that caused non-deterministic `v11/index.db` writes when `side-effects-cache` fell back to true. Re-enables the `update-nix.yml` workflow. Closes #511.

- Audit/security: updated `pnpm-workspace.yaml` `auditConfig` and `minimumReleaseAgeExclude` entries to align with the versions resolved in the lockfile, keeping `pnpm audit` output meaningful. Thanks to @aravindinduri.

- Chore: added `FUNDING.yml` linking the repo to Open Collective with a custom URL pointing at the `/sponsor` page.

- Dependency updates: added `chokidar ^5.0.0` for the daemon's file-watcher event source, plus assorted transitive bumps tracked through the lockfile.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.26.1

- Bumped `@nanocollective/get-md` to `^1.4.0`, which makes `node-llama-cpp` an optional peer dependency. Drops the entire `node-llama-cpp` transitive — including ~500 MB of platform-specific native binaries (CUDA, Vulkan, Metal, ARM variants) that pnpm fetched eagerly regardless of host — from the install graph and the Nix closure. The `fetch_url` tool (the only consumer of get-md) uses the standard HTML→Markdown path which doesn't need the LLM converter, so there's no functional change.

- Patched `flake.nix` for pnpm 11 compat. Overrides nixpkgs's bundled pnpm (currently 10.x) to pnpm 11.0.9 to match `packageManager`, then handles two pnpm-11-specific quirks: `chmod +x` on `bin/pnpm.cjs` (a Corepack-compat shim shipped without the execute bit by upstream) and a `replaceStrings` patch on `fetchPnpmDeps`'s `installPhase` to skip the now-rejected `pnpm config set manage-package-manager-versions false` global write. Unblocks the `update-nix.yml` workflow that's been failing on `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`.

# 1.26.0

- **BREAKING**: Removed redundant `nanocoderTools.alwaysAllow` setting. It duplicated the top-level `alwaysAllow` with no extra behaviour. Move any entries from `nanocoderTools.alwaysAllow` to the top-level `alwaysAllow` array in `agents.config.json`. The deprecated `agents.config.example.json` has also been removed.

- Added **nano mode** — a third tool profile under `/tune` designed for the smallest open-weights models or low-end hardware running larger models locally. Strictly more aggressive than `minimal`: drops `find_files`, `list_directory`, and `agent`; trims `CORE PRINCIPLES` and `CODING PRACTICES`; uses ≤4-line `TASK APPROACH`, `FILE OPERATIONS`, and `CONSTRAINTS` sections; replaces the verbose `SYSTEM INFORMATION` block with a single-line `## SYSTEM` line; and omits `AGENTS.md` from the prompt by default. Brings the system prompt from ~500–700 tokens (`minimal`) down to ~150–250 tokens. Includes a new "Nano (low-end hardware)" preset and an **Include AGENTS.md** toggle.

- Added reasoning trace support. Reasoning content from models (Codex GPT-5, DeepSeek-R1-style, Anthropic extended thinking, etc.) now streams in real time, renders as a collapsible `Thought` block above the response, persists across history, and is included in logs. Toggle expansion with `Ctrl+R`, configure default expansion via the new **Display Settings** panel, and pin per-session via the tune `expandedReasoning` option. `<think>` tags are now stripped on the native tool-calling path so reasoning never leaks into rendered output. Thanks to @Daniel5055. Closes #457.

- Added refined **non-interactive mode**. A new `--plain` flag streams output suitable for CI pipelines, scripts, and pipes — no Ink rendering, no interactive prompts, deterministic exit codes, and proper handling of stdin/stdout. Includes a dedicated `non-interactive-shell` component and full test coverage for the plain transport.

- Reworked **VS Code extension** integration. Removed the "Ask Nanocoder" command in favour of a more natural flow: highlighted text and the currently focused file are automatically pulled into Nanocoder as context. Backed by a rewritten extension protocol, a simplified extension entrypoint, a new `useVSCodeServer` hook, and tighter UI hooks for the development mode indicator and chat input.

- Added `/rename` command for renaming the current chat session. Accessible from the chat input and reflected in the development mode indicator. Thanks to @lordoski.

- Added `defaultMode` config option for interactive sessions. Set a starting mode (`normal`, `auto-accept`, `yolo`, `plan`) in `agents.config.json` instead of always launching in normal mode. Thanks to @lordoski.

- Added **custom system prompt** support via `agents.config.json`. Define a project-level system prompt that replaces or augments the built-in prompt sections, with full validation and prompt-builder integration. Closes #487.

- Added per-provider and per-model **context window overrides** in `agents.config.json` via `contextWindow` and `contextWindows[model]`. New resolution order: session override (`/context-max`, `--context-max`) → provider model override → provider default → `NANOCODER_CONTEXT_LIMIT` → models.dev / Ollama fallback. `/usage`, status bar, auto-compact, and context reporting all use the active provider config consistently. Closes #455.

- Added subagent context window overrides so delegated agents can run with a different context limit than the main session. Thanks to @zerone0x.

- Added `disabledTools` config option in `agents.config.json` to disable specific built-in tools project-wide. Honoured by both the main agent and subagents.

- Added `--trust-directory` CLI flag to bypass the first-run directory trust prompt for automation. Yolo mode now also skips file path validators in line with its "auto-accept everything" semantics.

- Added JSON tool fallback mode for non-tool-calling open-weights models (Qwen, Kimi, GLM). The tune menu now cycles through Native ON / OFF (XML) / OFF (JSON), with `formatToolsForJSONPrompt()` embedding literal JSON Schema and a JSON branch in the tool-call parser. Native path also gains JSON/XML hallucination recovery: `parseToolCalls()` is run against text content when the SDK reports no `tool_calls`, and `stripEmbeddedToolCallText()` removes echoed tool-call text so Ghost Echo no longer leaks into the UI or history. Reference #500.

- Added `<function=...>` format to the tool-call parser for models that emit OpenAI-style function tags.

- Added **Display Settings** panel under `/settings` ("Tool Results and Thinking") with two new toggles: **Show Thinking by default** (Ctrl+R) and **Expand Tool Results by default** (Ctrl+O), persisted to `nanocoder-preferences.json`. Thanks to @cleyesode. Closes #499.

- Added 12+ new themes to the bundled theme set.

- Removed the in-repo release content generator workflow. Release content is now generated from another repo via ContentForest.

- Bumped CI and devcontainer toolchain to **Node.js 22** + **pnpm 11** across `pr-checks.yml`, `release.yml`, `update-badges.yml`, and `.devcontainer/Dockerfile`. `engines.node` raised to `>=22`, with a `packageManager` field (`pnpm@11.x.x`) added to `package.json` so Corepack pins the pnpm version automatically for both contributors and CI — no more drift, no per-workflow `version:` lines. `CONTRIBUTING.md` / `docs/getting-started/installation.md` / `.devcontainer/README.md` updated to match. Fixes the `node:sqlite` `ERR_UNKNOWN_BUILTIN_MODULE` crash hit by pnpm 11 on Node 20 runners.

- Migrated pnpm config from `package.json` to `pnpm-workspace.yaml` for pnpm 11 compatibility: `overrides`, `patchedDependencies`, and the new `allowBuilds` block now live in the workspace file. While migrating, audited and removed all 16 existing version overrides — every one was redundant under current dependency resolution (each transitive resolved to a version already exceeding the override's floor), and removing them left `pnpm audit` output unchanged.

- Major spring-clean refactor across the codebase. Extracted shared `oauth-login` command from the duplicated `codex-login` and `copilot-login` flows; introduced shared `item-selector` component used by `model-selector` and `provider-selector`; centralised `tool-needs-approval` logic; moved AI SDK error-handling specs into a dedicated subdirectory; tightened logging method factory; and trimmed redundant code paths in `conversation-loop`, `subagent-executor`, and the plain shell.

- Refactored `App.tsx` and added missing test coverage for the app container and chat input components.

- Refactored settings theme selector UX. Replaced the scrollable `SelectInput` with arrow-key navigation, real-time theme preview, and a "Theme Name [n/N]" position indicator. Preferences are only persisted on Enter.

- Updated the system prompt to encourage subagent use more proactively for complex multi-step tasks.

- Strip leading and trailing whitespace from assistant messages so blank lines and stray newlines from the model no longer push content around in the UI.

- Fix: Empty model responses now trigger a capped auto-continue instead of crashing or burning tokens forever. Empty-response retry notices are coalesced into a single live counter so the chat history stays readable.

- Fix: Surface context-size failures explicitly instead of silently retrying empty responses. Thanks to @zerone0x. Closes #501.

- Fix: Persist compressed messages across recursive conversation turns. Auto-compact now also resets the streaming token count after compression, with regression coverage to keep it stable. Thanks to @lordoski. Closes #480.

- Fix: Throw stream errors immediately during streaming instead of swallowing them and ending the response cleanly. Thanks to @alexbrjo.

- Fix: Cap malformed-XML retries to prevent OOM when a model gets stuck emitting broken tool-call XML in a tight loop. Reference #500.

- Fix: Stale `lastProvider` after running the config wizard mid-session — the next `/provider` invocation picked up the old value. Includes regression coverage. Thanks to @electricwolfemarshmallowhypertext. Closes #477.

- Fix: Inaccurate tok/s reporting in the streaming status line.

- Fix: File search, content search, and `@mention` autocomplete now work cross-platform. Replaced Unix-only `find`/`grep`/`which` shell-outs with pure Node.js implementations honouring `.gitignore` and `DEFAULT_IGNORE_DIRS`, restored the 30s search timeout via `AbortSignal`, and added Windows path normalisation. Thanks for the cross-platform report (#469).

- Fix: Read file tool description corrected.

- Fix: Type `MCPTool.inputSchema` as `JSONSchema7` instead of `any`, with `isPlainObject` guard at the MCP protocol boundary so malformed server schemas resolve to `undefined` rather than flowing through the system as a trusted type. Thanks to @ragini-pandey. Closes #467.

- Fix: Apply `caCertPath` TLS configuration to Anthropic and Google providers (previously only OpenAI-compatible providers honoured it), with cert path validation. Companion fix for custom CA bundle support across all providers. Thanks to @zerone0x. Closes #491 (#380).

- Fix: Reject ambiguous provider names with case-insensitive duplicates (e.g. both `Ollama` and `ollama` defined). Provider names are now resolved case-insensitively throughout. Thanks to @zerone0x. Closes #488.

- Fix: Quoted custom command arguments (double, single, and backtick) are now parsed as a single parameter so multi-word values survive tokenisation. Closes #478.

- Fix: Missing margin on the live sub-agent progress component.

- Fix: `git_pr` tool still required approval in yolo mode.

- Fix: `bash` mode no longer passes the currently selected file when not relevant.

- Fix: Incorrect passing of system prompt in some chat-handler paths.

- Fix: Default missing `subagent_type` and `description` parameters on the `agent` tool to safe values to prevent a UI crash when the model omits them.

- Fix: Model context limits failed to resolve for `gemma4`.

- Fix: Scheduler — clear the perf buffer between jobs to avoid an undici fetch leak that accumulated across long-lived scheduler sessions. Refresh the base system prompt for each scheduler execution so dynamic system info (current date, etc.) stays fresh.

- Fix: Reasoning trace follow-ups — restore post-loop `flushBuffer` safety net, persist reasoning on `assistantMsg` so it survives in history, default Codex `reasoningSummary=auto` and `reasoningEffort=medium` so GPT-5 reasoning actually renders, and resolve a system-prompt cache race where "No subagents available." was cached before the subagent loader finished.

- Fix: Various test/CI breakages from merges and refactors.

- Fix: Nix packaging — removed the unmaintained `snowfall-lib` dependency and improved overall packaging. Thanks to @PlasmaPower. Closes #459.

- Fix: Homebrew formula — switched the `node` dependency from `node@20` to `node@22` to prevent the `webidl.util.markAsUncloneable is not a function` startup crash. Thanks to @matthiasbolten. Closes #468.

- Fix: Repaired broken documentation references. Thanks to @breca.

- Security: Address Semgrep findings flagged across the codebase.

- Dependency updates: `ai` 6.0.116 → 6.0.174, `@ai-sdk/openai` 3.0.41 → 3.0.53, `@ai-sdk/google` 3.0.53 → 3.0.64, `@ai-sdk/openai-compatible` 2.0.35 → 2.0.41, `undici` 8.0.2 → 8.2.0, `react` 19.2.4 → 19.2.6, `yaml` 2.8.3 → 2.8.4, `dotenv` 17.3.1 → 17.4.2, `@nanocollective/get-md` 1.3.0 → 1.3.1, plus dev-dependency bumps for `@biomejs/biome`, `knip`, `tsc-alias`, `@ava/typescript`, `@vscode/vsce`, `@types/vscode`, `eslint`, and `strip-ansi`.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.25.2

- Fixed Nix package: copy `themes.json` and prompt section files into the Nix store so `nix run` no longer crashes at startup
- Fixed Nix package: corrected wrapper script heredoc indentation that broke the shebang line

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.25.1

- Removed rogue document from `docs/`

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.25.0

- Added **yolo mode** — a new development mode that auto-accepts every tool without exception, including bash commands and destructive git operations (hard reset, force delete, stash drop/clear). Cycles between normal → auto-accept → yolo → plan via Shift+Tab. The status bar turns red when yolo mode is active.

- Added subagents — isolated child conversations that the LLM can delegate work to. Ships with two built-in agents: **Explore** (read-only codebase investigation) and **Reviewer** (code review with actionable feedback). Subagents are defined as markdown files with YAML frontmatter specifying name, description, model, and allowed tools. User-defined subagents can be placed in `.nanocoder/agents/`. Managed via the `/agents` command (`show`, `create`). Thanks to @brijeshkr for the initial subagent implementation. Closes #414.

- Added concurrent subagent execution. The LLM can launch multiple subagents in parallel, each with independent tool sets and live in-place progress rendering via the `AgentProgress` component.

- Added subagent tool approval matching main agent behaviour. Subagent write tools prompt for approval and bash always prompts unless in `alwaysAllow`. The `agent` tool itself no longer requires approval since internal tools have their own gates.

- Redesigned the system prompt into a modular, composable architecture. The monolithic `main-prompt.md` has been replaced with individual section files under `source/app/prompts/sections/` (identity, core principles, coding practices, file editing, tool rules, diagnostics, task management, etc.). The new `prompt-builder` assembles the prompt dynamically based on the current mode — normal, auto-accept, plan, and scheduler each get a tailored prompt with only the sections and tools relevant to that mode. Includes a `generate-system-prompts` script for offline token counting and prompt inspection.

- Made plan mode useful. Plan mode now enforces read-only tools at the policy level — all mutation tools (write, bash, git commit/push, task management) are blocked, leaving only exploration tools (read, search, find, list, git log/diff/status). The dedicated plan mode system prompt instructs the LLM to investigate thoroughly and produce a structured plan with summary, files to modify, step-by-step approach, dependencies/risks, and open questions — instead of trying to execute changes.

- Added `/tune` command for per-session prompt and tool customization. Includes a tune selector UI (`Ctrl+T`) with tool profiles (full, minimal), a `disableNativeTools` toggle for forcing XML fallback, and aggressive compact mode. Tune state persists for the session and is reflected in the mode indicator.

- Centralized tool policy into `ToolManager` so prompt-time tool filtering and runtime approval use the same source of truth. Extracted `tool-registry.ts` for cleaner separation of tool definitions from policy logic.

- Added ChatGPT Codex as a provider with OAuth device flow authentication (`/codex-login`), streaming response support via a dedicated `StreamingMessage` component, and Codex-specific credential management. Includes provider template and setup wizard integration.

- Migrated `web_search` tool from Brave Search scraping to the official Brave Search API. Now requires a `webSearch.apiKey` in `agents.config.json` under `nanocoderTools`. Removes the `cheerio` scraping dependency.

- Added `/setup-config` command that lists all config files (project and global `agents.config.json`, `.mcp.json`, `nanocoder-preferences.json`) with their paths and opens the selected one in your editor.

- Added configurable paste threshold for single-line paste handling, with tests for the configurable placeholder threshold. The threshold is a user preference in `nanocoder-preferences.json`. Changed the default config file for paste settings from `agents.config.json` to `nanocoder-preferences.json`. Thanks to @grenkoca.

- Added live in-place task list display. Task progress now updates in place instead of appending repeated static lists to the conversation.

- Improved tool output truncation across all tools. Every tool formatter now respects terminal width for cleaner output, including `execute_bash`, file ops, git tools, `search_file_contents`, and `web_search`.

- Redesigned the provider setup wizard with a unified model fetcher that auto-detects API compatibility (OpenAI-compatible, Ollama, Anthropic, Google) and fetches available models from the provider's endpoint. Simplified the provider step UI and added MiniMax and Kimi provider templates.

- Fix: `alwaysAllow` config not being respected for `execute_bash`. Three interconnected bugs prevented it from working: top-level `alwaysAllow` was never loaded from `agents.config.json`, `isNanocoderToolAlwaysAllowed` only checked `nanocoderTools.alwaysAllow` not the top-level list, and `nonInteractiveAlwaysAllow` set `needsApproval` on AI SDK tools but the conversation loop evaluated it from the original registry entries. Closes #431.

- Fix: `dimColor` making text inaccessible to reading on some screens. Closes #440.

- Fix: Tasks now clear when running `/clear` command.

- Fix: Prevent edit flow from resolving MiniMax/Kimi to Anthropic template.

- Fix: Set correct default model for MiniMax provider.

- Fix: `/usage` and context percentage showing stale system prompt length. Added `setLastBuiltPrompt` and fixed `useContextPercentage` overwriting cache.

- Added debug logging to 15 silent catch blocks in git utilities that were swallowing errors invisibly. Operational catches now log at debug level for easier diagnosis while boolean probes (e.g. `isGitAvailable`, `branchExists`) remain intentionally silent. Thanks to @ragini-pandey. Closes #452.

- Security: Address semgrep security finding in console.error. Thanks to @brijeshkr.

- Security: Fixed vulnerable packages. Thanks to @brijeshkr.

- Security: Replaced `exec()` with `execFile()` in VS Code extension installer to prevent command injection. Removes shell interpretation from CLI discovery and extension status checks. Thanks to @ragini-pandey.

- Added `/credits` command showing project contributors (auto-generated from git history via `pnpm run build:credits`) and dependency versions.

- Added desktop notifications for tool confirmations, question prompts, and generation completions. Supports macOS (`terminal-notifier` with osascript fallback), Linux (`notify-send`), and Windows (PowerShell). Configurable per-event in `nanocoder-preferences.json` and in `/settings` with custom messages and optional sound. Includes a "Notifications" settings menu for preference management.

- Added CLI quality metrics framework (`benchmarks/measure.ts`, `benchmarks/report.ts`) tracking correctness, performance (module count, boot time, bundle size), stability (tool/command counts, help text hash), and health (test counts, vulnerabilities).

- Reduced startup time by parallelizing and deferring non-critical initialization. LLM client and subagent init run in parallel on the critical path; update checks, MCP servers, and LSP servers now initialize in the background without blocking chat. Replaced the full Status box with a lightweight one-line `BootSummary` component.

- Fix: Scheduler mode memory leak — chat messages and components now clear before each scheduled job execution, preventing memory accumulation across repeated runs.

- Fix: Updated agent documentation (`AGENTS.md`, `CLAUDE.md`) with current project structure (766 files across 97 directories), added missing directory mappings, removed deprecated references, and documented the lazy-loading command system.

- Fix: Improved Ollama timeout handling for slow local models. Timeout errors are now detected case-insensitively, and IPv6 loopback addresses are correctly resolved. Thanks to @ragini-pandey.

- Dependency updates

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.24.1

- Added `--context-max` CLI flag for setting the context limit from the command line, complementing the existing `/context-max` command and `NANOCODER_CONTEXT_LIMIT` env variable.

- Removed time from the system prompt to keep the KV cache more stable across requests. Thanks to @initialxy. Closes #415.

- Task tool results are no longer displayed as compacted results during ensuring task progress remains visible in the conversation.

- User input now uses the same text wrapping as assistant messages for a more consistent chat appearance.

- Improved `search_file_contents` tool robustness.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.24.0

- **BREAKING**: Removed legacy `~/.agents.config.json` config file support. Nanocoder no longer checks the home directory for a dot-prefixed config file. If you are still using this path, move your config to the platform-specific directory: `~/Library/Preferences/nanocoder/agents.config.json` (macOS), `~/.config/nanocoder/agents.config.json` (Linux), or `%APPDATA%\nanocoder\agents.config.json` (Windows).

- **BREAKING**: Removed legacy `~/.nanocoder-preferences.json` preferences file support. Preferences are now only loaded from the platform-specific directory (e.g. `~/Library/Preferences/nanocoder/nanocoder-preferences.json` on macOS) or a project-level `nanocoder-preferences.json` in your working directory. To migrate, move your existing file: `mv ~/.nanocoder-preferences.json ~/Library/Preferences/nanocoder/nanocoder-preferences.json`

- **BREAKING**: Removed deprecated array format for MCP server configuration. Only the object format is now supported: `{ "mcpServers": { "serverName": { ... } } }`. If you are using the array format in `.mcp.json`, convert each array entry to an object key using the server name.

- **BREAKING**: Removed `agents.config.json` fallback for MCP server loading. Global MCP servers must now be configured in `~/.config/nanocoder/.mcp.json` (Linux), `~/Library/Preferences/nanocoder/.mcp.json` (macOS), or `%APPDATA%\nanocoder\.mcp.json` (Windows). Provider configuration still uses `agents.config.json`.

- **BREAKING**: Removed `auth` and `reconnect` fields from MCP server configuration. The `auth` field was never functional (both HTTP and WebSocket transports logged warnings that it was unsupported). The `reconnect` field was never implemented. Use `headers` for HTTP authentication instead (e.g. `"headers": { "Authorization": "Bearer $TOKEN" }`).

- Added `/resume` command for restoring previous chat sessions. Sessions are automatically saved and can be resumed from an interactive selector. Sessions are filtered by the current project directory by default, with an `--all` flag to show all sessions. Thanks to @yashksaini-coder.

- Added `--provider` and `--model` CLI flags for non-interactive provider and model specification, allowing CI/CD scripts and automation to skip the setup wizard. Closes #394. Thanks to @james2doyle.

- Added `NANOCODER_PROVIDERS` environment variable support for configuring providers without config files, useful for Docker containers and CI environments. Closes #307. Thanks to @kaustubha07.

- Added GitHub Copilot as a provider template with OAuth device flow authentication and `/copilot-login` command. Thanks to @yashksaini-coder.

- Added MLX Server provider template for local Apple Silicon inference. Closes #318.

- Added parallel tool execution allowing the model to run multiple independent tool calls concurrently for faster task completion.

- Added compact mode toggle via `Ctrl+L` in chat input to collapse the conversation view.

- Added VS Code fork support for IDE integration (Cursor, Windsurf, VSCodium, etc.). Thanks to @kapsner.

- Added Aurora Borealis theme.

- Added notice when the model falls back to XML tool calls, informing users they can switch to a model with native tool calling support.

- Adopted AI SDK human-in-the-loop pattern for tool approval. Tool confirmation now uses the SDK's built-in `tool-approval-request`/`tool-approval-response` flow instead of manual tool-call splitting, improving reliability and reducing code complexity.

- Simplified tool processing by removing double XML parsing and the JSON tool call parser. Tool call parsing now happens in a single place and only on the XML fallback path for non-tool-calling models.

- Restructured documentation into a Nextra-compatible `docs/` folder structure with nested sections for getting-started, configuration, and features. The README is now a concise landing page linking to the full docs.

- Refactored app-utils into focused handler files, extracted shared utilities, unified mode state, and stubbed commands for cleaner architecture.

- Fix: `alwaysAllow` field in MCP server configuration was silently dropped during config loading due to a missing field mapping. MCP tools configured with `alwaysAllow` now correctly skip confirmation prompts as documented.

- Fix: Provider timeouts are now respected in non-interactive mode. Thanks to @kaustubha07. Closes #402.

- Fix: Non-interactive mode no longer exits prematurely when the prompt or response contains the word "error".

- Fix: Invalid CLI arguments no longer trigger the setup wizard. Thanks to @james2doyle.

- Fix: Installation detector no longer falsely reports Homebrew on macOS when `HOMEBREW_PREFIX` is set but Nanocoder was installed via npm. Closes #392.

- Fix: Preserve draft message when navigating through history with arrow keys.

- Fix: `fetch_url` display now truncates to fit terminal width.

- Fix: Validation failures no longer incorrectly prompt for tool confirmation.

- Fix: Various error message and `execute_bash` formatter improvements.

- Fix: Safe process metrics refactored into shared module to prevent duplicate declarations. Thanks to @cleyesode.

- Security: Package audit failures resolved.

- Dependency updates: `ai` 6.0.116, `@ai-sdk/anthropic` 3.0.58, `@ai-sdk/google` 3.0.33, `@ai-sdk/openai-compatible` 2.0.30, `@modelcontextprotocol/sdk` 1.27.1, `undici` 7.24.0, `cheerio` 1.2.0, `dotenv` 17.3.1, `wrap-ansi` 10.0.0.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder.

# 1.23.0

- Added `ask_user` tool for interactive question prompts. The LLM can now present the user with a question and selectable options during a conversation, returning their answer to guide the next step. Uses a global question-queue to bridge the tool's suspended Promise with the Ink UI component.

- Added per-project cron scheduler for running AI tasks on a schedule. Schedule files live in `.nanocoder/schedules/` as markdown prompts with YAML frontmatter, managed via the `/schedule` command (`create`, `add`, `remove`, `list`, `logs`, `start`). Includes cron expression parsing, sequential job queue with deduplication, dedicated scheduler mode with auto-accept, and run history logging.

- Added centralized graceful shutdown system. A `ShutdownManager` now coordinates cleanup of all services (VS Code server, MCP client, LSP manager, health monitor, logger) on exit, preventing orphaned child processes and dangling connections. Configurable via `NANOCODER_DEFAULT_SHUTDOWN_TIMEOUT` env variable. Closes #239.

- Added file operation tools: `delete_file`, `move_file`, `create_directory`, and `copy_file`. Reorganized existing file tools into a `file-ops/` directory group.

- Added readline keybind support to text input. Replaces `ink-text-input` with a custom `TextInput` component supporting Ctrl+W (delete word), Ctrl+U (kill to start), Ctrl+K (kill to end), Ctrl+A/E (jump to start/end), and Ctrl+B/F (move char). Closes #354.

- Added `/context-max` command and `NANOCODER_CONTEXT_LIMIT` env variable for manual context length override on models not listed on models.dev. Resolution order: session override > env variable > models.dev > null. Closes #379.

- Added `/ide` command matching the `--vscode` flag for toggling VS Code integration from within a session.

- Added persistent context percentage display in the mode indicator, replacing the previous context checker component.

- Added `include` and `path` parameters to `search_file_contents` tool for scoping searches to specific file patterns and directories.

- Added Kanagawa theme.

- Refactored the skills system into custom commands, eliminating redundant parsers, loaders, and test suites. Commands gain optional skill-like fields (`tags`, `triggers`, `estimated-tokens`, `resources`) for auto-injection and relevance scoring. The `/skills` command is removed and its functionality absorbed into `/commands` with new subcommands (`show`, `refresh`). Thanks to @yashksaini-coder for the initial skills implementation in PR #370.

- V2 type-safe tool system overhaul with defensive parsing. Implements a three-tiered defense system for handling chaotic LLM outputs, preventing crashes from non-string responses and enabling robust self-correction. Includes universal type safety with `ensureString()`, response normalization, confidence system inversion, ghost echo deduplication, and AI SDK contract fixes. Local LLM experience is now significantly more stable. Thanks to @cleyesode. Closes #362.

- Fix: XML parser now uses optimistic matching for consistency with the JSON parser. Thanks to @cleyesode.

- Fix: Bash tool now emits progress immediately on stdout/stderr data instead of waiting for the 500ms timer, so fast-completing commands show streaming output.

- Fix: Recognize `127.0.0.1` as a local server URL and tighten error classification. Ollama users configuring `127.0.0.1` instead of `localhost` no longer experience misleading connection errors. Replaced broad `connect` substring match with specific error codes to prevent misclassifying "disconnect"/"reconnect". Closes #366.

- Fix: Skip loading git tools when not inside a git repository.

- Fix: Strip ANSI escape codes before running regex matching in tool formatters.

- Fix: Gap in layout during auto-compact.

- Fix: Hardened `write_file` validation and MCP client type safety.

- Fix: Use local `TextInput` component instead of the missing `ink-text-input` package.

- Fix(mcp): Use Python-based `mcp-server-fetch` instead of non-existent npm package.

- Security: Semgrep and audit fixes.

- Dependency updates: `ai` 6.0.95, `@ai-sdk/anthropic` 3.0.46, `@ai-sdk/google` 3.0.30, `undici` 7.22.0, `sonic-boom` 4.2.1.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.22.5

- Added MiniMax Coding Plan and GLM-5 to provider templates in the configuration wizard.

- Fix: Model context limit lookups now use models.dev as the primary source instead of the hardcoded fallback table. This prevents stale hardcoded values from overriding accurate upstream data. The hardcoded table remains as an offline-only fallback. Also fixes greedy key matching where shorter keys like `mixtral` would match before `mixtral:8x22b`, and replaces first-match name lookups with scored matching for more accurate results.

- Fix: Binary and excessively large files tagged with `@` no longer pollute the LLM context window with unreadable content.

- Fix: Diff preview panel no longer steals terminal focus from the active input.

- Fix: Reduced verbosity of the `string_replace` error formatter output.

- Fix: Reject null and non-object arguments in JSON tool calls, preventing formatter crashes from malformed tool call arguments. Thanks to @cleyesode.

- Fix: Restored `formatError` usage for validation and execution errors.

- Dependency updates: `ink-gradient` 4.0.0, `react` 19.2.4, `@nanocollective/get-md` 1.1.1, `@ai-sdk/anthropic` 3.0.43, `pino` 10.3.1, `@types/react` 19.2.14.

# 1.22.4

- Security: Tool validators now run inside the AI SDK's auto-execution loop. Previously, tools with `needsApproval: false` (like `read_file`) were auto-executed by the AI SDK's `generateText` without any path validation, allowing the model to read or write files outside the project directory using absolute or `~` paths. Validators are now wrapped into each tool's `execute` function at registration time, ensuring validation runs in all code paths.

- Security: Reject home directory shorthand (`~`) in file path validation. Paths starting with `~` are not expanded by Node.js and could bypass project boundary checks.

- Fix: Tab characters in code blocks within assistant messages now render at 2-space width instead of the terminal default of 8 spaces. This prevents long lines from wrapping prematurely and eliminates the blocky visual effect on messages containing indented code.

- Fix: `normalizeIndentation` no longer short-circuits when the minimum indent is 0. Previously, if any line in the context window had zero indentation, raw tab characters passed through to the terminal unchanged, rendering at 8-space width in `string_replace` diff previews.

# 1.22.3

- Fix: Removed tool call deduplication from JSON parser that silently dropped duplicate tool calls, breaking the 1:1 pairing between tool calls and results expected by AI SDK. This caused "Tool result is missing for tool call" errors that would end the agent's turn prematurely. Consolidated three overlapping regex patterns into a single comprehensive pattern to prevent duplicate matches. Thanks to @cleyesode.

- Fix: Added missing capture group for arguments in the consolidated JSON tool call regex pattern, which caused inline tool calls to have empty arguments instead of actual parsed values.

- Fix: When the model batched read-only and write tools in a single response (e.g. `read_file` + `string_replace`), the auto-executed read tools would recurse into the next conversation turn, abandoning the confirmation-needed write tools. This left orphaned `tool_use` blocks without matching `tool_result` entries, triggering intermittent "Tool result is missing for tool call" errors with the Anthropic provider.

- Dependency updates: `@ai-sdk/openai-compatible` 2.0.27, `undici` 7.21.0, `@biomejs/biome` 2.3.14, `@types/vscode` 1.109.0, `@types/node` 25.2.1.

# 1.22.2

- Fix: Markdown tables in assistant messages were rendered at full terminal width instead of accounting for the message box border and padding, causing broken box-drawing characters when lines wrapped.

# 1.22.1

- Added native Anthropic SDK support via `@ai-sdk/anthropic` package. The Anthropic Claude provider template now uses `sdkProvider: 'anthropic'` for direct API integration instead of the OpenAI-compatible wrapper.

- Fixed Kimi Code provider template to use the native `@ai-sdk/anthropic` SDK with correct base URL and configuration passthrough.

- Fix: User message token count now reflects the full assembled content including pasted content and tagged file contents, instead of only counting the placeholder text.

- Fix: Removed aggressive tool call deduplication that silently dropped duplicate tool call IDs and identical function signatures. This could cause "Tool result is missing for tool call" errors with providers like Anthropic that strictly validate tool call/result pairing.

# 1.22.0

- Added `/explorer` command for interactive file browsing with tree view navigation, file preview with syntax highlighting, multi-file selection, search mode, and VS Code integration. Closes #298.

- Added task management tools (`create_task`, `list_tasks`, `update_task`, `delete_task`) with `/tasks` slash command for models to track and manage progress on complex work. Tasks persist in `.nanocoder/tasks.json` and are automatically cleared on CLI boot and `/clear` command.

- Added `/settings` command for interactive command menu to configure UI theme and shapes without editing config files directly.

- Added `sdkProvider` configuration option for native Google Gemini support. This fixes the "missing thought_signature" error with Gemini 3 models by using the `@ai-sdk/google` package. Closes #302.

- Added custom headers support in provider configuration. This enables authentication through tunnels like Cloudflare. Thanks to @nicolalamacchia.

- Added Kimi Code provider template in configuration wizard.

- Added new themes with updated user input and user message styling for better visual clarity and consistency.

- Added token count display after messages and completion message to provide visibility into context usage throughout conversations.

- Refactored git tools for better consistency, improved error handling, standardized parameter handling across all git operations, and enhanced user feedback messages.

- Added line truncation in `write_file` and `string_replace` formatters to prevent excessive output from files with very long lines and neaten user experience on narrow terminals.

- Fix: `/usage` command crash when context data is unavailable.

- Fix: String replace error handling for edge cases.

- Fix: Multiple security audit issues resolved.

- Fix: Various styling improvements across components.

- Fix: Dependency lockfile issues resolved.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.21.0

- Added `/compact` command for context compression with `--restore` flag support to restore messages from backup. The command now includes auto-compact functionality, consistent token counting, and improved compression for very long messages. Thanks to @Pahari47.

- Added hierarchical configuration loading for both provider configs and MCP servers. Local project configurations now properly override global settings, and Claude Code's object-style MCP configuration format is now supported. Thanks to @Avtrkrb.

- Added `alwaysAllow` configuration option for MCP servers to auto-approve trusted tools without confirmation prompts. Thanks to @namar0x0309.

- Added automatic tool support error detection and retry mechanism. Models that don't support function calling are now detected and requests automatically retry without tools. Thanks to @ThomasBrugman.

- Added `--version` and `--help` CLI command options for quick reference. Thanks to @Avtrkrb.

- Added `/quit` command as an alternative way to exit Nanocoder. Thanks to @Avtrkrb.

- Added `/nanocoder-shape` command for selecting branding font styles.

- Added keyboard shortcuts documentation to README.

- Renamed `/setup-config` to `/setup-providers` for clearer naming.

- Improved `/mcp` command modal with better colors and title formatting. Thanks to @Avtrkrb.

- Improved `/help` command title heading styling. Thanks to @Avtrkrb.

- Added CLI test harness for non-interactive mode testing. Thanks to @akramcodez.

- Added comprehensive test suite for tool error detection. Thanks to @ThomasBrugman.

- Added `DisableToolModels` documentation to README. Thanks to @ThomasBrugman.

- Fix: Resolved bash tool keeping processes alive after command completion.

- Fix: Corrected log directory paths and enabled file logging in production.

- Fix: Improved deprecation message for MCP config to display correct config directory instead of hardcoded Linux path. Thanks to @Avtrkrb.

- Fix: Resolved shell command security scanning alerts built from environment values. Thanks to @Avtrkrb.

- Fix: Security audit dependencies updated.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.20.4

- Fixed configuration wizard blocking users from entering HTTP URLs for remote Ollama servers. The wizard now allows any valid HTTP/HTTPS URL without requiring local network addresses.

- Fixed `@modelcontextprotocol/sdk` dependency version to resolve npm audit security issue.

- Fixed TLS certificate errors when using `uvx` MCP servers behind corporate proxies. Nanocoder now automatically adds `--native-tls` to uvx commands to use system certificates instead of rustls.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.20.3

- Fixed `search_file_contents` returning excessive tokens by truncating long matching lines to 300 characters. Previously, searching in files with long lines (minified JS, base64 data, etc.) could return ~100k tokens for just 30 matches.

- Added validation to `read_file` to reject minified/binary files (lines >10,000 characters). These files consume excessive tokens without providing useful information to the model. Use `metadata_only=true` to still check file properties.

- Fixed `web_search` result count display showing mismatched values (e.g., "10 / 5 results"). The formatter now correctly uses the same default as the search execution.

- Improved `web_search` and `fetch_url` formatter layouts to match `execute_bash` style with consistent column alignment and spacing.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.20.2

- Added preview generation to git workflow tools (`git-status-enhanced`, `git-smart-commit`, `git-create-pr`) showing results before execution.

- Fixed `string-replace` line number display in result mode - now correctly shows line numbers of new content after replacement.

- Added hammer icon (⚒) to git tool formatters for visual consistency.

- Improved formatting in `bash-progress`, `execute-bash`, and `read-file` tools with better spacing and layout.

- Simplified `string-replace` validation logic and removed redundant success messages.

- Fix: Running `/init --force` added duplication to `AGENTS.md`.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.20.1

Fix: React Context Error - useTitleShape must be used within a TitleShapeProvider

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.20.0

Happy New Year! We all hope you had a great holidays and are feeling refreshed ready for 2026 🌟

- Added Catpuccin themes (Latte, Frappe, Macchiato, Mocha) with gradient color support. Thanks to @Avtrkrb.

- Added VS Code context menu integration - you can now right-click selected code and ask Nanocoder about it directly.

- Added comprehensive testing achieving 90%+ code coverage across components, hooks, tools, and utilities. Tests now include unit and integration coverage for critical paths.

- Added automated PR checks workflow with format, type, lint, and test validation. Pull requests now get automatic quality checks. Thanks to @Avtrkrb.

- Added LSP support for Deno, GraphQL, Docker/Docker Compose, and Markdown language servers with automatic project detection. Thanks to @yashksaini-coder.

- Added auto-fetch models feature in setup wizard - providers can now automatically fetch available models during configuration. Thanks to @JimStenstrom.

- Added git workflow integration tools including smart commit message generation, PR template creation, branch naming suggestions, and enhanced status reporting. Thanks to @JimStenstrom.

- Added file content caching to reduce tool confirmation delays and improve performance. Thanks to @JimStenstrom.

- Added path boundary validation to file manipulation tools to prevent directory traversal attacks.

- Added granular debug logging with structured pino logger throughout catch blocks for better error tracking. Thanks to @JimStenstrom and @abhisek1221.

- Added devcontainer support for streamlined development environments. Thanks to @Avtrkrb.

- Added stylized title boxes with powerline-style shapes and real-time preview in custom commands. Thanks to @Avtrkrb.

- Added real-time bash output progress with live updates during command execution.

- Added inline word-level highlighting to string_replace diff display for clearer change visualization.

- Improved code exploration tools with better tool calling prompts and descriptions and new `list_directories` tool. Thanks to @DenizOkcu.

- Centralized token calculation in tools with consistent usage display in formatters. Thanks to @DenizOkcu.

- Added AI SDK error types for better tool call error handling. Thanks to @DenizOkcu.

- Centralized ignored file patterns usage throughout Nanocoder for consistency. Thanks to @DenizOkcu.

- Refactored App component into focused modules (useAppState, useAppInitialization, useChatHandler, useToolHandler, useModeHandlers) for better maintainability.

- Refactored message components to unify structure and fix memoization inconsistency. Thanks to @abhisek1221.

- Refactored handleMessageSubmission into focused handler functions for better code organization. Thanks to @JimStenstrom.

- Refactored health-monitor, log-query, and AISDKClient into smaller focused modules.

- Renamed multiple files to kebab-case for consistency (AISDKClient.ts → ai-sdk-client.ts, appUtils.ts → app-util.ts, conversationState.ts → conversation-state.ts). Thanks to @JimStenstrom.

- Replaced sync fs operations with async readFile for better performance. Thanks to @namar0x0309.

- Improved tool formatter indentation for better readability.

- Extracted magic numbers to named constants for better code clarity. Thanks to @JimStenstrom.

- Enhanced validateRestorePath to check directory writability. Thanks to @yashksaini-coder.

- Fix: Resolved "Interrupted by user" error appearing on empty model responses.

- Fix: Command completion now prioritizes prefix matches over suffix matches for more intuitive autocomplete.

- Fix: Resolved duplicate React keys issue by using useRef for component key counter. Thanks to @JimStenstrom.

- Fix: Development mode context synchronization prevents autoaccept race conditions. Thanks to @JimStenstrom.

- Fix: Bounded completedActions array to prevent memory growth during long sessions. Thanks to @JimStenstrom.

- Fix: User input cycling now works correctly.

- Fix: Slash + Tab now shows all available commands instead of subset.

- Fix: Command injection vulnerabilities in shell commands resolved.

- Fix: Large paste truncation in slow terminals resolved. Thanks to @Alvaro842DEV.

- Fix: find_files tool now correctly recognizes all pattern types.

- Fix: Tool over-fetching in find and search tools reduced for better performance. Thanks to @pulkitgarg04.

- Fix: Prompt history handling improved with better state management.

- Fix: Paragraphs now render correctly in user messages.

- Fix: Added helpful error messages for missing MCP server commands. Thanks to @JimStenstrom.

- Fix: Size limits added to unbounded caches to prevent memory issues.

- Fix: Resolved several security scanning alerts for string escaping and encoding. Thanks to @Avtrkrb.

- Fix: Switched to crypto.randomUUID and crypto.randomBytes for secure ID generation. Thanks to @JimStenstrom and @abhisek1221.

- Fix: Broken pino logging documentation link in README.

- Fix: Husky pre-commit hook configuration improved. Thanks to @Avtrkrb.

- Fix: Silent configuration issues resolved. Thanks to @sanjeev55999999.

- Fix: Added debug logging to empty catch blocks in LSP modules to improve error tracking and debugging. Thanks to @JimStenstrom.

- Fix: Prevented process hang when exiting security disclaimer for better user experience. Thanks to @JimStenstrom.

- Fix: Handled line wrap in read-file metadata test to ensure proper test reliability. Thanks to @JimStenstrom.

- Fix: Use cmd.exe on Windows for command spawning to resolve cross-platform shell issues.

- Fix: LSP diagnostics tool now properly handles non-existent files.

- Fix: /clear command UI display restored.

- Fix: Bun runtime detection added to LoggerProvider. Thanks to @JimStenstrom.

- Fix: Resolved race conditions in singleton patterns and improved VS Code integration.

- Fix: LoggerProvider async loading completion issues resolved.

- Fix: Cleanup timeout leak in LSP client.

- Fix: Duplicate SIGINT handler issues resolved.

- Fix: High severity qs vulnerability patched via pnpm override. Thanks to @Pahari47.

- Fix: Removed line numbers from tagging files and read_file tool as it confused models when pattern matching content changes.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.19.2

- Refactored file editing tools by replacing line-based tools with modern content-based editing for better reliability and context efficiency.

- Replaced `create_file` with `write_file` - a tool for whole-file rewrites, ideal for generated code, config files, complete file replacements and the creation of new files.

- Optimized system prompt to be more concise and reduce token usage.

- Fix: Tool call results were incorrectly being passed as user messages, causing hallucinations in model responses. This has caused great gains for models like GLM 4.6 which commonly struggles with context poisoning.

- Fix: `/usage` command now correctly displays context usage information.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.19.1

- Fix Nix releases.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.19.0

- Added non-interactive mode for running Nanocoder in CI/CD pipelines and scripts. Pass commands via CLI arguments and Nanocoder will execute and exit automatically. Thanks to @namar0x0309.

- Added conversation checkpointing system with interactive loading for saving and restoring conversation state across sessions. Thanks to @akramcodez.

- Added enterprise-grade Pino logging system with structured logging, request tracking, performance monitoring, and configurable log levels. Thanks to @Avtrkrb.

- Switched to Biome for formatting and linting, replacing Prettier and ESLint for faster, more consistent code quality tooling. Thanks to @akramcodez.

- Added Poe.com as a provider template in the configuration wizard. Closes issue #74.

- Added Mistral AI as a provider template in the configuration wizard.

- Updated Ollama model contexts.

- Added `--force` flag to `/init` command for regenerating AGENTS.md without prompting.

- Removed `ink-titled-box` dependency and replaced it with a custom implementation. Closes issue #136.

- Fixed security vulnerabilities by addressing pnpm audit reports. Thanks to @spinualexandru.

- Fixed README table of contents anchors for proper navigation on GitHub forks. Thanks to @Azd325.

- Refactored GitHub Actions workflows to reduce duplication and improve maintainability.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.18.0

- Upgraded to AI SDK v6 beta to improve model and tool calling performance and introduce multi-step tool calls support. Thanks to @DenizOkcu.

- Added `/debugging` command to toggle detailed tool call information for debugging purposes. Thanks to @DenizOkcu.

- Replaced `/recommendations` command with `/model-database` command that provides searchable model information from an up-to-date database, making model recommendations easier to maintain.

- Added GitHub issue templates for bug reports and feature requests to improve community contributions.

- LSP and MCP server connection status is now displayed in the Status component, providing cleaner visibility and removing verbose connection messages from the main UI. Thanks to @Avtrkrb.

- Various improvements to context management, error handling, and code refactoring for better maintainability.

- Fixed locale-related test failures by setting test environment to en-US.UTF-8. Thanks to @DenizOkcu.

- Removed streaming for now as it continued having issues with layouts, flickering and more, especially with the upgrade to AI SDK v6.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.17.3

- Added GitHub models as a provider addressing issue #67 with minimal code changes. Thanks to @JimStenstrom

- Added `/lsp` command to list connected LSP servers. Thanks to @anithanarayanswamy

- Fix: Improve error handling for Ollama JSON parsing. Addresses issue #87. Thanks to @JimStenstrom

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.17.2

- Fix: Remote GitHub MCP Connection Fails with 401 Unauthorized.
- Fix: LSP Server Discovery Fails for Servers Without --version Flag.
- Fix: Model Context Protocol (MCP) Configuration Wizard Fails for Servers with No Input Fields.

^ Thanks to @Avtrkrb for finding and handling these fixes.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.17.1

- Fix: Use virtual documents instead of temp files to prevent linters running on diff previews within the VS Code plugin.

- Fix: Restore terminal focus after showing diff in VS Code plugin.

- Fix Close diff preview when user presses escape to cancel a tool in VS Code plugin.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.17.0

- NEW VS Code extension - complete with live code diffs, diagnostics and more. This is version 1 of this with LSP support. There is a lot more room to expand and improve.

- Several big overhauls and fixes within MCPs - thanks to @Avtrkrb for handling the bulk of this.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.16.5

- `/init` no longer generates an `agents.config.json` file as per new configuration setup.

- Refactoring code to reduce duplication. Thanks to @JimStenstrom.

- Fix: Nix installation was broken. Fixed thanks to @Thomashighbaugh.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.16.4

- Decouple config vs data directories to introduce clear separation between configuration and application data directories. Thanks to @bowmanjd pushing this update.

- Update checker now attempts to detect how you installed Nanocoder and uses that to update with CLI with. It all also presents, update steps to the user correctly to do manually. Thanks to @fabriziosalmi for doing this.

- Added Dracula theme.

- Fix: Command auto-complete would only work if there was just one command left to auto-complete to. Now whatever the top suggestion is is the one it autocompletes to.

- Fix: Improved paste detection to create placeholders for any pasted content (removed 80-char minimum), fixed consecutive paste placeholder sizing, paste chunking for VSCode and other terminals.

- Fix: Creating new lines in VSCode Terminal was broken. This has now been fixed.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.16.3

- Fix: Update checker used old rendering method so it appeared broken and always checking for an update. This has now been resolved.

- Fix: Config files now correctly use `~/.config/nanocoder/` (or platform equivalents) instead of `~/.local/share/nanocoder/`, restoring proper XDG semantic separation between configuration and data. Thanks to @bowmanjd for patching this.

- Fix: Many edge-case fixes in the markdown parser for assistant messages. Outputs are far cleaner now.

- Removed message display limit, you can now see the entire session history. The message queue is very well optimised at this point so we can afford to.

- Removed `read_many_files` tool, it's rarely used by models over `read_file` and provides little benefit.

- Removed `search_files` tool as models often found it confusing for finding files and content.

_In replacement:_

- Added the `find_files` tool. The model provides a pattern and the tool returns matching files and directory paths.

- Added `search_file_contents` tool. The model provides a pattern and the tool returns matching content and metadata for further use.

- Revised `read_file` tool to reveal progressive information about a file. Called on its own, it'll return just file metadata, the model can also choose to pass line number ranges to get specific content.

- Update main prompt to reflect.

_^ All of the above is in effort to better manage context when it comes to models using tools. Some smaller models, like Qwen 3 Coder 30B struggle from intense context rot so these improvements are the first in a set that'll help small models make more accurate and purposeful tool calls._

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.16.2

- Fix: Models returning empty responses after tool execution now automatically reprompted.

- Fix: HTML tags in responses no longer trigger false tool call detection errors.

- `search_files` tool limited to 10 results (reduced from 50) to prevent large outputs
- `execute_bash` output truncated to 2,000 chars (reduced from 4,000) and returns plain string.

- Model context limit tests updated to match actual implementation

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.16.1

- Fix: Removed postinstall hook that caused installation failures due to missing scripts directory in published package. Models.dev data is now fetched on first use instead of during installation.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.16.0

- New `/usage` command! Visually see model context usage. Thanks to @spinualexandru for doing this. Closes issue #12. 🎉

- Added new models to the recommendations database.

- Fix: Model asked for permission to call tools that didn't exist. It now errors and loops back to the model to correct itself.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.15.1

- Fix: Sometimes Ollama returns tool calls without IDs, this caused empty responses occassionally. If no ID is detected, we now generate one.

- Fix: Homebrew installer was not working correctly.

- Fix: Node version requirement is now 20+.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.15.0

- Big: Switched backend architecture to use AI SDK over LangGraph. This is a better fit for Nanocoder for many reasons. Thanks to @DenizOkcu for doing this switch.

- Tag files and their contents into messages directly use the `@` symbol. Nanocoder will fuzzy search and allow to choose which files.

- New message streaming to see agent respond in realtime. Toggle stream mode on and off via the `/streaming` command.

- Added Homebrew installation option.

- Improved command auto-complete by adding fuzzy search.

- Improved table rendering in CLI by switching out the custom renderer for the more robust `cli-table3` library.

- Improved non-native tool call parsing by refining the XML/JSON parsing flow.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

# 1.14.3

- Added Nix package installation option. Thanks to @Lalit64 for closing issue #75.
- Chore: bumped `get-md` package version to the latest.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

## 1.14.2

- Fix: issue #71. Markdown tables and HTML entities are now rendering properly in model responses.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

## 1.14.1

- Switched out Jina.ai that fetched LLM optimised markdown from URLs to our own, on-device, private Nano Collective package: [get-md](https://github.com/Nano-Collective/get-md).
- `search_files` tool now ignores contents of `.gitignore` over just a pre-defined set of common ignores.
- If you use OpenRouter as a provider, it now logs "Nancoder" as the agent.
- Fix: Added `parallel_tool_calls` to be equal to `false` in the LangGraph client. This helps bring some stability and flow to models especially when editing files.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

## 1.14.0

- Added `/setup-config` command - an interactive wizard for configuring LLM providers and MCP servers with built-in templates for popular services. Includes real-time validation, manual editing support (Ctrl+E), and automatic configuration reload.
- Revamped testing setup to now:
  - Check formatting with Prettier
  - Check types with tsc
  - Check for linting errors with Eslint
  - Run AVA tests
  - Test for unnused code and dependencies with Knip
- The full test suite passes for version 1.14.0 with no errors or warnings. Nanocoder should feel and work more robustly than ever!

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

## 1.13.9

- Added Anthropic Claude Haiku 4.5 to model database.
- UI updates to welcome message, status and user input placeholder on narrow terminals.
- Updated `CONTRIBUTING.md` and `pull_request_template.md` to reflect new testing requirements.
- Fix: Declining a tool suggestion and then sending a follow up message caused an error.
- Fix: Removed duplicate `hooks` directories and consolidated into one.
- Fix: Removed unneccessary `ollama` package.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

## 1.13.8

- Fix: Issue #55
- Rolling out testing to the release pipeline

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

## 1.13.7

- Updated `LICENSE.md` to be `MIT License with Attribution`. This was done to keep the spirit of MIT but also ensure the technology built by contributors is properly credited.
- We added a new system prompt with better instructions, ordering, tool documentation and included system information.

  - Old system prompts are dated using the following format: `yyyy-mm-dd-main-prompt.md` where the date is when the prompt was retired.

- Fix: import aliases within the code now use `@/` syntax _without_ file extensions. This is an under-the-hood refactor to improve code readability and use more modern standards.
- Fix: All but the last message in the chat was made static through Ink. This still causes _some_ terminal flicker if the last message was a long one. All messages are immediately made static now to further improve performance.

If there are any problems, feedback or thoughts please drop an issue or message us through Discord! Thank you for using Nanocoder. 🙌

## 1.13.6

- Added `CHANGELOG.md` and rolled out changelogs to releases.
- Updated the `/clear` command output UI to read "Chat Cleared." over "✔️ Chat Cleared..."
- Refactored `langgraph-client.ts` to removed old methods that are no longer needed. Rolled out this change to `useChatHandler.tsx`. This results in smaller, more tidy files.
- Fix: LangGraph errors leaked through to UI display. This is now tidied to be from Nanocoder.
- Fix: Pressing Escape to cancel model responses was not instant and sometimes didn't work.
