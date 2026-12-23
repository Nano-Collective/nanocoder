# Agent evaluation harness

Measures **pass/fail, steps, tokens and cost per task** for the agent loop, so
changes to it can be judged instead of argued about. Phase 0 of #1197, under
#772.

Separate from the `benchmarks/` boot suite, which keeps measuring startup and
packaging and is untouched by this.

## Running it

```bash
pnpm run build                       # the harness measures dist/cli.js
pnpm run test:agent-eval             # every fixture, 5 runs each
pnpm run test:agent-eval -- --fixture single-file-edit --runs 1
pnpm run test:agent-eval -- --fixture known-file-lookup --runs 5
pnpm run test:agent-eval -- --model qwen3:8b --provider ollama
pnpm run test:agent-eval -- --cli ../nanocoder-1.29.0/dist/cli.js
pnpm run test:agent-eval -- --help
```

It is deliberately **not** part of `pnpm run test:all`: it needs real model
calls and takes minutes per run.

| Flag | Meaning |
| --- | --- |
| `--cli <path>` | CLI to measure. Defaults to this checkout's `dist/cli.js`; point it elsewhere to measure a released tag with this same harness. |
| `--runs <n>` | Runs per task. Defaults to 5; the median and IQR come from these. |
| `--model`, `--provider` | Passed through to the CLI. Also read from `NANOCODER_AGENT_EVAL_MODEL` / `NANOCODER_AGENT_EVAL_PROVIDER`. |
| `--fixture <name>` | Run one task only. |
| `--out <path>` | Results file. Defaults to `benchmarks/agent/results.json` (gitignored). |

Unknown options are rejected. `--help` lists the options and exits without
checking for a built CLI or starting any model runs. If interrupted with
Ctrl-C or SIGTERM, the active CLI subprocess is stopped and its temporary
workspace is removed before the runner exits.

## Model tiers

- **Local (required)**: an Ollama model any contributor can reproduce. Pin the
  same model and temperature across the runs being compared.
- **Cloud (optional)**: any configured provider, via `--provider` / `--model`.

Cost comes from `source/usage/`, which prices provider-reported tokens through
models.dev and bills cache reads and writes at their own rates. A local model
has no published price, so cost reads `—` rather than `$0.00`.

## Fixtures

Each directory under `fixtures/` is one task: a vendored project tree, a
`task.json` holding the prompt, and machine-checkable assertions. Vendored
rather than cloned, so runs are reproducible, offline, and immune to upstream
drift.

Use `known-file-lookup` to compare the time and steps needed to answer a
question about two named files. Check the pass count before comparing median
duration. A run must identify the build command, timer and function without
changing the workspace. Run both builds with the same harness and provider.

Every fixture carries distractors — a similarly named neighbour, a second
timeout constant, a sender-shaped helper outside the target directory — so a
run working from stripped or degraded context fails an assertion rather than
merely finishing cheaper. A token count alone cannot catch that.

| Assertion | Checks |
| --- | --- |
| `file-contains` / `file-not-contains` | A path's contents after the run. |
| `final-text-matches` | The model's answer, as a case-insensitive regex. |
| `final-text-not-matches` | The model's answer does not match a distractor pattern. |
| `files-unchanged` | Nothing was written during a read-only task. |
| `command` | A command (`node --test`, a verify script) exits 0 in the workspace. |

Runs happen in a throwaway copy of the tree, so a task can edit freely and the
vendored fixture is never touched.

Each run also gets a private temporary config directory. The harness copies
only provider entries from `agents.config.json` and merges provider entries
from `NANOCODER_PROVIDERS` (or `NANOCODER_PROVIDERS_FILE`) using Nanocoder's
normal environment-over-file precedence. When `--provider` is supplied, only
that provider is copied. The original provider-config environment variables,
user preferences, hooks, system prompts, formatters and MCP server
configuration are not exposed to the CLI. Environment-based MCP server
settings are ignored too, while provider credential environment variables
remain available. Any preferences written by the CLI are discarded with the
temporary directory. Each run also gets a private temporary data directory,
so semantic memory, session history, token usage and other app data cannot read
or write the user's data directory; benchmark data is removed after the run.
Pass `--provider` and `--model` when comparing runs so
they do not depend on a user's saved defaults. If a requested provider is not
configured, the harness reports that before launching the CLI.

A task passes only when the CLI reports success, exits successfully, and every
assertion holds. Error and approval-required runs retain reported measurements
but count as failures, even if their partial edits satisfy the assertions.

Every result records `fixturePackId` and a content hash of the whole fixture
set, so a fixture edit can never be mistaken for a change in the agent. Bump
`FIXTURE_PACK_ID` in `harness.ts` when a fixture changes.
