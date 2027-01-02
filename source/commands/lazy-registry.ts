/**
 * Lazy registry of all built-in slash commands.
 *
 * Keeping this file flat and free of static command imports is how nanocoder
 * avoids loading every command module at startup. Each entry carries the
 * command's `name` and `description` inline (duplicated from the command
 * module so the picker can render without triggering the load), plus a
 * `load()` thunk that performs the dynamic import on first invocation.
 *
 * **When adding a new command:** add an entry here AND create the command
 * file under `source/commands/`, then file it under a category in
 * `help-utils.ts`. The name, description, `progressLabel` and
 * `echoInvocation` must match the module's own; `lazy-registry.spec.ts`
 * loads every module and fails if they drift.
 *
 * **When renaming or folding a command into another:** drop its entry here and
 * add the old name to `aliases.ts`, so it keeps working without being listed.
 */
import type {LazyCommand} from '@/types/commands';

export const lazyCommands: LazyCommand[] = [
	{
		name: 'add-dir',
		description:
			'Add a trusted working directory (/add-dir [--read-only] <path>)',
		load: () => import('@/commands/add-dir').then(m => m.addDirCommand),
	},
	{
		name: 'help',
		description: 'Show available commands',
		load: () => import('@/commands/help').then(m => m.helpCommand),
	},
	{
		name: 'exit',
		description: 'Exit the application',
		load: () => import('@/commands/exit').then(m => m.exitCommand),
	},
	{
		name: 'btw',
		description:
			'Ask a quick side question without adding it to conversation history (/btw <question>)',
		load: () => import('@/commands/btw').then(m => m.btwCommand),
	},
	{
		name: 'clear',
		description: 'Clear the chat history, model context, and tasks',
		load: () => import('@/commands/clear').then(m => m.clearCommand),
	},
	{
		name: 'compact',
		description:
			'Compress message history (default LLM summary; use --mechanical, --preview, --restore, --auto-on/off, --threshold <n>, --strategy llm|mechanical)',
		load: () => import('@/commands/compact').then(m => m.compactCommand),
	},
	{
		name: 'login',
		description:
			'Log in to ChatGPT/Codex or GitHub Copilot with a device code (/login codex, /login copilot)',
		load: () => import('@/commands/login').then(m => m.loginCommand),
	},
	{
		name: 'context-max',
		description:
			'Set maximum context length for this session (e.g. /context-max 128k or /context-max 1m, --reset to clear)',
		load: () => import('@/commands/context-max').then(m => m.contextMaxCommand),
	},
	{
		name: 'copy',
		description:
			'Copy the last assistant response to the clipboard (/copy [code] for the last code block)',
		load: () => import('@/commands/copy').then(m => m.copyCommand),
	},
	{
		name: 'expand',
		description:
			'Show one tool result in full (/expand <n>); run without a number to list recent results',
		load: () => import('@/commands/expand').then(m => m.expandCommand),
	},
	{
		name: 'commit',
		description:
			'Generate a conventional commit message from staged changes (--copy)',
		progressLabel: 'Generating commit message',
		load: () => import('@/commands/commit').then(m => m.commitCommand),
	},
	{
		name: 'review',
		description:
			'Grounded, evidence-checked review of a branch, PR, commits, or working tree (`deep` for specialist finders, `quick` for one-shot, `activity` for details)',
		echoInvocation: true,
		load: () => import('@/commands/review').then(m => m.reviewCommand),
	},
	{
		name: 'doctor',
		description:
			'Show environment health report; use --probe for provider checks',
		progressLabel: 'Checking provider health',
		load: () => import('@/commands/doctor').then(m => m.doctorCommand),
	},
	{
		name: 'whoami',
		description:
			'Show the active provider, model, base URL, and masked API key',
		load: () => import('@/commands/whoami').then(m => m.whoamiCommand),
	},
	{
		name: 'model',
		description:
			"Select a model from any configured provider (/model browse to search OpenRouter's model list)",
		load: () => import('@/commands/model').then(m => m.modelCommand),
	},
	{
		name: 'profile',
		description:
			'List or switch configuration profiles (/profile [name|--clear])',
		load: () => import('@/commands/profile').then(m => m.profileCommand),
	},
	{
		name: 'commands',
		description:
			'List custom commands. Subcommands: show <name>, create <name>',
		load: () =>
			import('@/commands/custom-commands').then(m => m.commandsCommand),
	},
	{
		name: 'lsp',
		description: 'Show connected LSP servers and their status',
		load: () => import('@/commands/lsp').then(m => m.lspCommand),
	},
	{
		name: 'mcp',
		description:
			'Show connected MCP servers and their tools; "login"/"logout <server>" for OAuth servers',
		load: () => import('@/commands/mcp').then(m => m.mcpCommand),
	},
	{
		name: 'init',
		description:
			'Initialize nanocoder configuration and analyze project structure. Use --preset <react|nextjs|rust>, --force to regenerate AGENTS.md, or --lean to skip CLAUDE.md.',
		load: () => import('@/commands/init').then(m => m.initCommand),
	},
	{
		name: 'explorer',
		description: 'Browse project files and add to context',
		load: () => import('@/commands/explorer').then(m => m.explorerCommand),
	},
	{
		name: 'ide',
		description: 'Connect to an IDE',
		load: () => import('@/commands/ide').then(m => m.ideCommand),
	},
	{
		name: 'export',
		description: 'Export the chat history to a markdown or JSON file',
		load: () => import('@/commands/export').then(m => m.exportCommand),
	},
	{
		name: 'share',
		description:
			'Write the session to a self-contained HTML page you can share, with secrets redacted (--json for JSON, --no-redact to keep secrets)',
		load: () => import('@/commands/share').then(m => m.shareCommand),
	},
	{
		name: 'update',
		description: 'Update Nanocoder to the latest version',
		load: () => import('@/commands/update').then(m => m.updateCommand),
	},
	{
		name: 'status',
		description: 'Display current status (provider, model, theme)',
		load: () => import('@/commands/status').then(m => m.statusCommand),
	},
	{
		name: 'setup-config',
		description:
			'Open a config file (agents.config.json, .mcp.json, preferences) in $EDITOR',
		load: () =>
			import('@/commands/setup-config').then(m => m.setupConfigCommand),
	},
	{
		name: 'usage',
		description: 'Display token usage statistics',
		load: () => import('@/commands/usage').then(m => m.usageCommand),
	},
	{
		name: 'stats',
		description:
			'Show lifetime usage stats (sessions, prompts, tokens). Ranges: today, 7d, 3m, all-time; ←/→ to switch; use reset to clear',
		load: () => import('@/commands/stats').then(m => m.statsCommand),
	},
	{
		name: 'tip',
		description: 'Show a random Nanocoder usage tip',
		hidden: true,
		load: () => import('@/commands/tip').then(m => m.tipCommand),
	},
	{
		name: 'checkpoint',
		description:
			'Manage conversation checkpoints - save and restore session snapshots',
		load: () => import('@/commands/checkpoint').then(m => m.checkpointCommand),
	},
	{
		name: 'rename',
		description: 'Rename the current session (/rename <new name>)',
		load: () => import('@/commands/rename').then(m => m.renameCommand),
	},
	{
		name: 'fork',
		description:
			'Copy the current conversation into a new session (/fork [title])',
		load: () => import('@/commands/fork').then(m => m.forkCommand),
	},
	{
		name: 'resume',
		description:
			'List, resume, delete or pin chat sessions. Aliases: /sessions, /history',
		load: () => import('@/commands/resume').then(m => m.resumeCommand),
	},
	{
		name: 'retry',
		description:
			'Re-run the last user turn (use --model <id> to switch models first)',
		load: () => import('@/commands/retry').then(m => m.retryCommand),
	},
	{
		name: 'rewind',
		description:
			'Restore files and conversation to before an earlier prompt, with the prompt back in the input',
		load: () => import('@/commands/rewind').then(m => m.rewindCommand),
	},
	{
		name: 'memory',
		description: 'Manage project memories',
		load: () => import('@/commands/memory').then(m => m.memoryCommand),
	},
	{
		name: 'tasks',
		description: 'Manage your task list',
		load: () => import('@/commands/tasks').then(m => m.tasksCommand),
	},
	{
		name: 'approvals',
		description:
			'List or revoke this session\'s "don\'t ask again" approvals (/approvals, /approvals revoke <n>|all)',
		load: () => import('@/commands/approvals').then(m => m.approvalsCommand),
	},
	{
		name: 'jobs',
		description:
			'List background bash jobs, read their output, or stop them (/jobs, /jobs <id>, /jobs kill <id>|all)',
		load: () => import('@/commands/jobs').then(m => m.jobsCommand),
	},
	{
		name: 'plans',
		description: 'View and manage persistent plan graphs',
		load: () => import('@/commands/plans').then(m => m.plansCommand),
	},
	{
		name: 'settings',
		description:
			'Configure settings by tab (appearance, input, behavior, providers, mcp, advanced). Accepts a tab: /settings providers',
		load: () => import('@/commands/settings').then(m => m.settingsCommand),
	},
	{
		name: 'tune',
		description:
			'Tune model settings (parameters, tool profiles, prompt, compaction)',
		load: () => import('@/commands/tune').then(m => m.tuneCommand),
	},
	{
		name: 'agents',
		description:
			'List subagents. /agents show <name> for details, /agents copy <name> to customize, /agents create <name> to scaffold one',
		load: () => import('@/commands/agents').then(m => m.agentsCommand),
	},
	{
		name: 'credits',
		description: 'Show project contributors and dependencies',
		hidden: true,
		load: () => import('@/commands/credits').then(m => m.creditsCommand),
	},
	{
		name: 'tools',
		description:
			'List available tools (built-in, MCP, custom). Subcommands: search <text>, create <name>',
		load: () => import('@/commands/tools').then(m => m.toolsCommand),
	},
	{
		name: 'skills',
		description:
			'List loaded skills. Subcommands: show <name>, create <name>, check <name>, promote <name>, demote <name>, schedule.',
		load: () => import('@/commands/skills').then(m => m.skillsCommand),
	},
	{
		name: 'repomap',
		description:
			'Show a ranked map of the codebase (files and their key symbols). Use --tokens <n> to widen it.',
		progressLabel: 'Building repo map',
		load: () => import('@/commands/repomap').then(m => m.repomapCommand),
	},
	{
		name: 'privacy',
		description:
			'Inspect what the prompt scrubber would remove from some text (/privacy inspect <text>)',
		hidden: true,
		load: () => import('@/commands/privacy').then(m => m.privacyCommand),
	},
	{
		name: 'voice',
		description:
			'Turn voice mode on or off and configure it (/voice [on|off|status|hands-free|ptt|stt <local|cloud>|tts <local|cloud>])',
		load: () => import('@/commands/voice').then(m => m.voiceCommand),
	},
	{
		name: 'firewall',
		description:
			'Guard file edits: block (strict) or warn about (lenient) edits that delete tests, change exported signatures, add `any` types or touch protected paths. Subcommands: status, enable, disable, mode, toggle, protect, unprotect, reset',
		load: () => import('@/commands/firewall').then(m => m.firewallCommand),
	},
];
