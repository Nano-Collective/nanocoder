# Examples

Small recipes you can copy into a project. Each one is loaded in CI by the same code that loads it in Nanocoder (`source/examples/examples.spec.ts`), so a schema change cannot leave them broken.

| Recipe | What it is | How to use it |
|--------|------------|---------------|
| [pr-reviewer](pr-reviewer/) | Skill bundle: a `reviewer` agent, a `gh_pr_diff` tool, and a `/pr-reviewer:review` command | `nanocoder skills add ./examples/pr-reviewer` |
| [nightly-report](nightly-report/) | Skill bundle with a `schedule.cron` trigger: a commit report every weekday at 08:00 | `nanocoder skills add ./examples/nightly-report`, then `nanocoder daemon start` |
| [test-on-save](test-on-save/) | Skill bundle with a `file.changed` trigger: runs the tests for a changed file and explains failures | `nanocoder skills add ./examples/test-on-save`, then `nanocoder daemon start` |
| [gh-issue-tool](gh-issue-tool/) | Custom tool wrapping `gh issue view` | Copy `.nanocoder/tools/gh_issue_view.md` into your project |
| [lint-on-save](lint-on-save/) | `post-tool-use` hook that runs ESLint on every JS/TS file the agent writes | Merge `agents.config.json` into yours |
| [no-rm-rf](no-rm-rf/) | In-process plugin that refuses `rm -rf` in `execute_bash` | Copy `.nanocoder/plugins/no-rm-rf.mjs` into your project |
| [ci-verify](ci-verify/) | GitHub Actions workflow that reviews each PR with `nanocoder verify` | Copy `.github/workflows/nanocoder-verify.yml` into your repo |
| [small-model-agents-md](small-model-agents-md/) | A short `AGENTS.md` written for small local models | Copy it to your project root and edit the commands |
| [local-providers](local-providers/) | `agents.config.json` for [Ollama](local-providers/ollama/agents.config.json), [llama.cpp](local-providers/llama-cpp/agents.config.json) and [LM Studio](local-providers/lm-studio/agents.config.json) | Copy one into your project and set your model name |

## Notes

- **Skill bundles** install with `nanocoder skills add <path>`. You see a trust prompt listing every tool and trigger first. See [Skills](../docs/features/skills.md).
- **Triggers** (`schedule.cron`, `file.changed`) only fire while the per-project daemon runs. Triggered runs are headless: no prompts.
- **gh recipes** (`pr-reviewer`, `gh-issue-tool`, `ci-verify`) need the [GitHub CLI](https://cli.github.com/) installed and logged in.
- **no-rm-rf** is a convenience guard, not a security control. It reads the command text, so a variable, an alias, `find -delete` or a script gets past it. For a real boundary use the [OS sandbox](../docs/configuration/index.md#os-sandbox).
- **Hooks and plugins** run with your user's permissions, behind the directory-trust prompt. Read them before you copy them. See [Lifecycle Hooks](../docs/features/hooks.md).
- **Provider configs** use a placeholder or example model name. Replace it with a model you have pulled or loaded. See [Providers](../docs/configuration/providers/index.md).
- **ci-verify** needs an `OPENROUTER_API_KEY` secret and a committed `agents.config.json` with an `OpenRouter` provider. Read the fork-PR warning at the top of the workflow before enabling it. See [Verify](../docs/features/verify.md).
