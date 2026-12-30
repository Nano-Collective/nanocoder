---
title: "Custom Commands"
description: "Define reusable AI prompts as markdown files with parameters and auto-injection"
sidebar_order: 2
---

# Custom Commands

> **A custom command is one kind of skill member.** This page covers
> command-specific details — frontmatter parameters, auto-injection,
> aliases, namespacing. For the broader picture (bundling a command
> with a subagent and tools, or adding a cron / file.changed
> subscription), see **[Skills](./skills.md)**.

If you find yourself typing the same kind of prompt repeatedly — "review this file for bugs", "write tests following our conventions", "check for security issues" — custom commands let you save those prompts as markdown files and invoke them as slash commands.

Each command becomes a `/command` you can run during any session, with support for parameters, aliases, auto-injection based on keywords, and namespace organization.

## Quick Start

```bash
# Create a command with AI assistance
/commands create review-code

# Or create the file manually
mkdir -p .nanocoder/commands
```

`.nanocoder/commands/review-code.md`:

```markdown
---
description: Review code for issues and improvements
aliases: [rc]
parameters: [filename]
---

Review {{filename}} for:
- Bugs and edge cases
- Performance issues
- Code style and readability
```

Then invoke it:

```bash
/review-code src/app.ts
```

## File Structure

Commands live in `.nanocoder/commands/` in your project root. Each `.md` file becomes a command named after the file.

Personal commands that follow you across projects go in the `commands/` folder of your personal config directory: `~/.config/nanocoder/commands/` on Linux, `~/Library/Preferences/nanocoder/commands/` on macOS, `%APPDATA%\nanocoder\commands\` on Windows (or `$NANOCODER_CONFIG_DIR/commands/` when that is set). A project command with the same name overrides a personal one.

```
.nanocoder/commands/
  test.md              -> /test
  review-pr.md         -> /review-pr
  refactor/
    dry.md             -> /refactor:dry
    solid.md           -> /refactor:solid
```

Subdirectories create namespaced commands using colon syntax (e.g., `refactor/dry.md` becomes `/refactor:dry`).

Custom commands are checked before built-in commands, so a custom command or alias with the same name as a built-in (for example `review.md` or `aliases: [review]`) silently replaces the built-in `/review`. Pick names that do not collide with the [built-in commands](commands.md).

## Frontmatter Reference

All fields are optional except that every command should have a `description`. Frontmatter uses standard YAML between `---` delimiters.

```yaml
---
description: What this command does
aliases: [alt-name, shortcut]
parameters: [filename, target]
tags: [testing, quality]
triggers: [write tests, unit test]
estimated-tokens: 2000
category: testing
version: 1.0.0
author: your-name
examples:
  - /my-command src/utils.ts
  - /my-command lib/parser.ts
references: [docs/guide.md]
dependencies: [other-command]
---
```

### Field Details

| Field | Type | Description |
|-------|------|-------------|
| `description` | string | Shown in `/commands` list and `/commands show` |
| `aliases` | string[] | Alternative names to invoke the command |
| `parameters` | string[] | Positional placeholder names, usable as `{{param}}` in the body. `name=default` makes one optional (see [Optional arguments](#optional-arguments)) |
| `tags` | string[] | Keywords for auto-injection when the user's message matches |
| `triggers` | string[] | Phrases that auto-inject this command into context |
| `estimated-tokens` | number | Token budget hint, shown in `/commands` list for auto-injectable commands |
| `category` | string | Organizational grouping, shown in `/commands show` |
| `version` | string | Version string, shown in `/commands show` |
| `author` | string | Author name, shown in `/commands show` |
| `examples` | string[] | Usage examples, shown in `/commands show` |
| `references` | string[] | Related files or URLs, shown in `/commands show` |
| `dependencies` | string[] | Informational only. Parsed and kept with the command, but Nanocoder does not load or check the listed commands |

### Array Syntax

Arrays can be written in either JSON-style or YAML dash syntax:

```yaml
# JSON-style (inline)
aliases: [rc, code-review]

# YAML dash syntax (multiline)
aliases:
  - rc
  - code-review
```

## Parameters

Parameters defined in frontmatter become `{{param}}` placeholders in the command body. When the user invokes the command, positional arguments fill in the placeholders.

```yaml
---
parameters: [filename, style]
---

Review {{filename}} using {{style}} conventions.
```

```bash
/review-code src/app.ts airbnb
# Becomes: Review src/app.ts using airbnb conventions.
```

Built-in variables are always available:

- `{{cwd}}` - The session's working directory: the folder an ACP session was opened for, and wherever a `cd` has moved it
- `{{command}}` - The command name
- `{{args}}` - All arguments as a single string, exactly as typed (quotes and apostrophes preserved). Named positional parameters still receive shell-style parsed tokens
- `{{date}}` - Today's local date as `YYYY-MM-DD`
- `{{branch}}` - The current git branch of the session's working directory. Empty when the directory is not in a git repository or HEAD is detached, so a `{{# branch }}…{{/ branch }}` section drops cleanly
- `{{project}}` - The name of the project root folder

A parameter declared in `parameters` takes priority over `{{date}}`, `{{branch}}` or `{{project}}` when it has the same name.

### Optional arguments

Every positional argument is optional - if the user omits one, its placeholder
substitutes an empty string. Two features make that clean:

**Default values.** Add `=default` to a parameter name; an omitted argument
substitutes the default instead of empty. Quote the entry in YAML when the
value contains `=` or `/`.

```yaml
---
parameters: [pr_number, "base=origin/main"]
---

Diff PR #{{pr_number}} against {{base}}.
```

```bash
/diff 123            # Diff PR #123 against origin/main.
/diff 123 develop    # Diff PR #123 against develop.
```

**Conditional sections.** Use `{{# name }}…{{/ name }}` to include a block only
when the argument was provided, and `{{^ name }}…{{/ name }}` for the inverse.
This drops a whole clause for an omitted argument instead of leaving a dangling
fragment.

```yaml
---
parameters: [pr_number, "issue_number="]
---

Review PR #{{pr_number}}{{# issue_number }}, linked to issue #{{issue_number}}{{/ issue_number }}.
{{^ issue_number }}No linked issue was given - review the diff on its own merits.{{/ issue_number }}
```

In `/commands` help, defaulted parameters show as `[name=default]` and the rest
as `<name>`.

## Auto-Injection

Commands with `tags` or `triggers` can be automatically injected into the system prompt when the user's message matches. This lets you add context-specific instructions without the user needing to invoke the command explicitly.

- **tags**: Matched as whole words against the user's message (the tag `test` matches "add a test" but not "latest")
- **triggers**: Matched as whole-word phrases against the user's message
- **description** and **category** add weight when the message shares words with them, but only tags and triggers make a command eligible

Up to three of the best-matching commands are injected per message.

```yaml
---
description: Testing conventions for this project
tags: [testing, test, spec]
triggers: [write tests, add tests]
estimated-tokens: 1500
---

When writing tests for this project, follow these conventions:
- Use AVA as the test framework
- Place spec files alongside source files
- ...
```

## Resources

When using the directory-as-command pattern, files in a `resources/` subdirectory are listed for the model when the command runs. Nanocoder passes each file's name and type (`script`, `template`, `config` or `document`), not its contents; the model reads a file with its normal tools when it needs it. This is useful for bundling templates, configs, or reference documents alongside the command.

```
.nanocoder/commands/
  api-gen/
    api-gen.md            -> The command (must match directory name)
    resources/
      template.yaml       -> Listed as a config resource
      examples.json       -> Listed as a config resource
      report.template     -> Listed as a template resource
```

## Commands

| Command | Description |
|---------|-------------|
| `/commands` | List all custom commands |
| `/commands show <name>` | Show detailed info about a command |
| `/commands create <name>` | Create a new command file with AI assistance |

> Custom commands are loaded at boot. To pick up new or edited command
> files, restart Nanocoder. (Bundle-skill commands declared in
> `.nanocoder/skills/<name>/commands/` also load at boot; there is no
> hot-reload.)

### `/commands create`

Creates a new command file in `.nanocoder/commands/` and starts an AI-assisted session to write its content. The AI will ask what you want the command to do, then write the markdown file for you.

```bash
/commands create lint-fix
```

The `.md` extension is added automatically.

Put a folder in the name to create a namespaced command. This creates `.nanocoder/commands/refactor/dry.md`, which you run as `/refactor:dry`:

```bash
/commands create refactor/dry
```

## Examples

### Test Generator

```markdown
---
description: Generate comprehensive unit tests
aliases: [unittest, test-gen]
parameters: [filename]
---

Generate comprehensive unit tests for the file {{filename}}.

Consider the following:

1. Test all public functions and methods
2. Include edge cases and error scenarios
3. Use appropriate mocking where needed
4. Follow the existing test framework conventions in this project
5. Ensure good test coverage

If {{filename}} is not provided, analyze the most recently modified files and suggest which ones need tests.
```

### DRY Refactoring

```markdown
---
description: Apply DRY principle to reduce code duplication
aliases: [dedupe]
parameters: [target]
---

Analyze {{target}} for code duplication and apply the DRY (Don't Repeat Yourself) principle.

Steps:

1. Identify repeated code patterns
2. Extract common functionality into reusable functions/components
3. Update all instances to use the new abstraction
4. Ensure no functionality is broken
5. Run tests if available
```

### Git Issue Checker

```markdown
---
description: Fetch and list open GitHub issues
aliases: [issues, open-issues]
category: git
---

List all open GitHub issues for this repository. Show the issue number, title, labels, and assignee for each.
```

## Tips

- **Start with `/commands create`**: Let the AI help you write your first commands
- **Keep prompts focused**: Commands work best with clear, specific instructions
- **Use parameters for flexibility**: Instead of hardcoding paths, use `{{filename}}` or `{{target}}`
- **Organize with directories**: Group related commands under a namespace (e.g., `refactor/`)
- **Use aliases for convenience**: Add short aliases for commands you use frequently
