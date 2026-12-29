---
title: "Subagents"
description: "Delegate focused tasks to specialized AI agents that run in isolated contexts"
sidebar_order: 3
---

# Subagents

> **A subagent is one kind of skill member.** This page covers the
> subagent-specific details — system prompts, isolation, parallel
> execution. For the broader picture (how subagents combine with
> commands, tools, and event triggers in a single bundle, and how
> single-file vs bundle skills work), see **[Skills](./skills.md)**.

Subagents are specialized AI agents that the main agent can delegate tasks to. Each subagent runs in its own isolated conversation with its own system prompt, filtered tools, and optionally a different model or provider. Only the final result is returned to the main conversation, keeping your context window clean.

## How It Works

The main agent has access to an `agent` tool. When it decides a task would benefit from focused research, exploration, or specialized processing, it calls the `agent` tool with a subagent type and description. The subagent runs independently, executes tool calls as needed, and returns its findings.

For a short lookup, name the files you want checked. Nanocoder is prompted to read known files directly and request independent reads together. This saves a round trip through a subagent. For broader searches, a subagent can scan many files and return a summary without putting every result in the main conversation.

### Parallel Execution

The main agent can call the `agent` tool multiple times in a single response. In an interactive chat all agent calls execute in parallel for maximum efficiency. Plain runs (`--plain`, or `nanocoder run` without a terminal) and ACP editors execute them one after another, except that ACP editors run calls to the built-in read-only `explore` agent in parallel. This is useful for independent research tasks, for example exploring different parts of the codebase simultaneously.

A maximum of 5 agents can run concurrently. Excess calls receive an error and can be retried.

## Built-In Subagents

Nanocoder ships with three built-in subagents: `explore` for everyday use, and two that power [Verify](verify.md) and the daemon's CI watch.

### explore

A codebase exploration agent. Use when you need to explore file structure, search for patterns, understand code, or gather context without filling your main conversation with search results.

```
Tools: read_file, search_file_contents, find_files, list_directory,
       lsp_get_diagnostics, git_status, git_log, git_diff
```

### verify-pr-review

A read-only pull request reviewer. It reads the PR's diff, CI status and the static-analysis findings `nanocoder verify` injects, and writes a structured Markdown review. It never posts to GitHub itself; `nanocoder verify --post-review` does that.

### verify-ci-investigator

A CI failure investigator the daemon runs when [`ciWatch`](verify.md) sees a failed GitHub Actions run. It reads the failure logs and writes a root-cause diagnosis. At the `auto-fix` and `full-commit` trust levels it can also edit and commit a fix, but it has no shell tool and never pushes; the daemon publishes the result.

`verify` and CI investigations always use the built-in copies of these two agents. A project or personal agent with the same name shows up in `/agents`, but it is ignored for those runs, so a pull request cannot supply its own reviewer.

Use `/agents create <name>` or `/agents copy explore` to scaffold project-specific agents (e.g. a code reviewer, a test-writer, a security auditor) tailored to your codebase.

## Creating Custom Subagents

### With AI Assistance

```bash
/agents create code-reviewer
```

This creates a template at `.nanocoder/agents/code-reviewer.md` and prompts the AI to help you write the agent definition.

### By Copying a Built-In Agent

```bash
/agents copy explore
```

This copies the full definition of the `explore` agent (or any other agent) to `.nanocoder/agents/explore.md` so you can customize it. The project-level copy takes priority over the built-in, so your modifications take effect immediately.

This is the easiest way to tweak a built-in agent — adjust the system prompt, add or remove tools, change the model, etc.

### Manually

Create a markdown file in `.nanocoder/agents/` (project-level) or in the `agents/` folder of your personal config directory (user-level): `~/.config/nanocoder/agents/` on Linux, `~/Library/Preferences/nanocoder/agents/` on macOS, `%APPDATA%\nanocoder\agents\` on Windows, or `$NANOCODER_CONFIG_DIR/agents/` when that is set:

`.nanocoder/agents/code-reviewer.md`:

```markdown
---
name: code-reviewer
description: Reviews code for bugs, security issues, and style problems
model: inherit
contextWindow: 16384
tools:
  - read_file
  - search_file_contents
  - find_files
  - list_directory
---

You are a code review specialist. When given a file or directory to review:

1. Read the code carefully
2. Search for related files to understand context
3. Identify bugs, security issues, and style problems
4. Return findings with file paths and line numbers
```

## Frontmatter Reference

| Field | Required | Default | Description |
|-------|----------|---------|-------------|
| `name` | Yes | — | Unique identifier for the subagent |
| `description` | Yes | — | When to use this agent (shown to the LLM) |
| `provider` | No | parent's | Provider name from `agents.config.json`. Set this to use a different API endpoint (e.g. `ollama` for local models) |
| `model` | No | `inherit` | Model ID available on the provider. Use `inherit` to use the parent's current model |
| `contextWindow` | No | provider/model default | Override the subagent's context window in tokens (e.g. `16384`) |
| `tools` | No | all | Array of tool names to allow. If set, only these tools are available. Session-artifact tools are always excluded (see [Security](#security)) |
| `disallowedTools` | No | none | Array of tool names to block |

The body after the frontmatter is the system prompt.

## Using a Different Provider

Subagents can use a completely different LLM provider than the main agent. This is useful for running cheap/fast local models for research while using a cloud model for the main conversation:

```markdown
---
name: local-research
description: Fast local codebase research using Ollama
provider: ollama
model: ministral-3:3b
tools:
  - read_file
  - search_file_contents
  - find_files
  - list_directory
---

You are a codebase research agent. Search and read files to answer questions.
Always use your tools — never guess.
```

The `provider` must match a provider name configured in your `agents.config.json`.

If you set `contextWindow`, Nanocoder creates that subagent with its own context limit override. This is useful when a lightweight research agent should run with a smaller local-model context than your main coding agent.

## Priority and Overrides

Subagent definitions are loaded from three sources in priority order:

1. **Project-level** (`.nanocoder/agents/`) — highest priority
2. **User-level** (`agents/` in your personal config directory) - medium priority
3. **Built-in** — lowest priority

A project-level agent with the same `name` as a built-in or user-level agent overrides it.

## Security

- Subagent tools respect the same approval rules as the main agent, in the parent's current [development mode](development-modes.md). File edits prompt in normal mode; bash prompts in every mode except yolo (and headless); anything in the `alwaysAllow` list runs without a prompt.
- Subagents also get the parent mode's tool exclusions. A subagent started in plan mode is never offered `write_file`, `execute_bash`, or any other tool plan mode removes, and a headless (daemon-triggered) subagent is never offered `ask_user`, `agent` or `write_plan`, or custom tools that are not `approval: never`. Other built-in tools and MCP tools do run in headless mode without confirmation; see [Skills](skills.md#the-daemon).
- The `tools` key in the agent definition controls which tools the subagent can access. Use this to restrict subagents to only the tools they need. The allow-list is enforced when a tool is *executed*, not just when the tool set is offered to the model, so a subagent cannot reach a tool it was never granted — including by naming one the model invented.
- The session-artifact tools `write_plan`, `update_plan_node`, `write_tasks`, and `write_walkthrough` are never available to a subagent, regardless of its `tools` list. Subagents run under the parent's session, so allowing them would let a subagent overwrite the plan, task list, or walkthrough the main conversation is working from. Subagents report back through their return value instead.
- The top-level `nanocoder.alwaysAllow` list in `agents.config.json` applies to every tool within subagents (built-in, custom, and git tools alike), so you can configure which tools run without prompts.

## Loop Protection

Subagents run on the same agent loop as `--plain` and ACP, with the same [retry limits](../configuration/index.md#retry-limits). There is nobody to ask inside a delegated run, so none of them pauses: hitting one fails the run with an error naming the setting.

- **Repeated calls** (`maxRepeatedToolCalls`, default 3): a subagent that re-issues the identical tool call(s) on consecutive turns is stopped before the repeat that hits the cap runs. Calls to nonexistent tools, and calls whose arguments aren't valid JSON, count toward the streak too.
- **Calls in a cycle** (`maxCycleTurns`, default 6): alternating two calls, or rotating three, never repeats a signature twice in a row, so the streak above cannot see it. When the same pattern comes round again with the same results, the subagent is nudged once and stops on the next trip.
- **Failing on one target** (`maxFailuresPerTarget`, default 3): the same tool failing on the same path with the same error text stops the run even though the arguments differ each time, which is what a model rewriting its search string does instead of re-reading the file.
- **Empty turns** (`maxEmptyTurns`): a turn with no text and no tool calls is nudged to continue, then the run stops.
- **Malformed tool calls** (`maxMalformedRetries`): a model on the XML/JSON fallback path that writes an unparseable tool call is shown the error and asked to retry.
- **Truncated turns** (`maxTruncatedTurns`): a reply cut off at the provider's output-token limit is asked to continue rather than returned as the answer.
- **Turn ceiling** ([`headless.subagentMaxTurns`](../configuration/index.md#headless), default the headless `maxTurns`, 200): the last allowed turn offers no tools and asks for a final answer. A subagent that still calls tools on that turn stops with an error.

Whatever the subagent produced before it got stuck is still handed to the main agent under a `Partial output produced before stopping:` heading, so useful work isn't discarded along with the failure.

A provider reply with no content at all (no choices) fails the run as an error rather than returning an empty answer.

## Context Limits

Subagents follow the same context rules as the main conversation: [`sessions.maxMessages`](session-management.md#configuration) caps how much history is sent to the model on each turn, and [auto-compact](context-compression.md#auto-compact) compresses a long-running subagent's history using your `autoCompact` settings.

## Development Modes and Tune Profiles

### Plan Mode

In plan mode, subagents can run but are never offered write tools (same as the main agent in plan mode), and a call to a tool that was not offered is refused. `explore` and `verify-pr-review` only have read tools configured, so they work unchanged in plan mode. A subagent cannot write the plan artifact - `write_plan` belongs to the main conversation.

### Headless Mode

Daemon-triggered runs use `headless` mode. A triggered run can itself be a subagent (an `agent:` subscription target), but it can't spawn further subagents: the `agent` tool is excluded in headless mode, because nobody is there to approve what a delegated run does.

### Tune Profiles

The `agent` tool is included in both `full` and `minimal` tune profiles, so subagents are always available regardless of which profile you use. The subagent prompt section in the system prompt is only included when the `agent` tool is active.

## Managing Agents

### List All Agents

```bash
/agents
```

Shows all available subagents with their source (built-in vs custom), model, and tool count.

### View Agent Details

```bash
/agents show explore
```

Displays the full definition of an agent — description, source, provider, model, tools, and system prompt.

### Copy an Agent for Customization

```bash
/agents copy explore
```

Copies the agent definition to `.nanocoder/agents/<name>.md`. The project-level copy takes priority immediately, so you can edit the file and the changes take effect on the next agent invocation.

### Create a New Agent

```bash
/agents create my-agent
```

Creates a template and prompts the AI to help you write the definition.

## Live Progress

During subagent execution, a progress indicator shows:
- The subagent name and task description
- Number of tool calls made
- Estimated token count

When multiple agents run in parallel, each agent shows its own progress row. The progress updates in real-time as the agents work.
