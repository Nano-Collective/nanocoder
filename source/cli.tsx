#!/usr/bin/env node
// Suppress AI SDK warnings (e.g. unsupported features on reasoning models)
(globalThis as Record<string, unknown>).AI_SDK_LOG_WARNINGS = false;

// IMPORTANT: keep the top of this file free of heavy imports.
//
// The `--version` / `--help` flags are handled as a fast path that prints
// static text and exits before any React/Ink/tool/command/provider code is
// loaded. Adding a static `import` here would pull the entire app graph
// (~thousand+ modules via Ink + es-toolkit alone) into the fast path,
// defeating the purpose. Heavy imports live inside `main()` below and are
// pulled in via dynamic `await import()` only when the app actually boots.
import {readFileSync} from 'node:fs';
import nodeModule from 'node:module';
import type {JsonSchemaDocument} from '@/tools/runtime/schema-validate.js';
import {applyNoColor} from './color-env.js';
import {
	composePromptWithStdin,
	findSessionFlags,
	isPortMention,
	parseRunPrompt,
	readStdinText,
	STDIN_PROMPT_FILE,
	wantsHelp,
	wantsVersion,
} from './run-prompt-args.js';
import {isCiEnvironment} from './utils/ci-environment.js';
import {exitAfterOutput} from './utils/drain-output.js';
import {hasProxyEnv} from './utils/proxy-env.js';

// Must run before chalk/Ink load (all heavy imports below are dynamic). chalk
// ignores NO_COLOR, so translate it, and --no-color, to FORCE_COLOR=0.
applyNoColor(process.argv.slice(2), process.env);

// Enable V8 compile cache (Node 22.8+). After the first run, Node caches
// bytecode for every module on disk so subsequent launches skip parsing
// entirely. Degrades gracefully on older Node versions.
if (typeof nodeModule.enableCompileCache === 'function') {
	nodeModule.enableCompileCache();
}

const require = nodeModule.createRequire(import.meta.url);

// Loads the launch directory's `.env` (minus the keys #2054 protects). Called
// right before importing a path that reads config, as importing config used
// to do as a side effect; the fast paths that never did (`trust`, `storage`,
// `init`, ...) still never read it.
async function loadProjectEnv(): Promise<void> {
	const {bootstrapProjectDotenv} = await import('@/config/project-dotenv');
	bootstrapProjectDotenv();
	// A NO_COLOR from the project .env only exists now. chalk is still not
	// loaded: every path that reads config calls this first.
	applyNoColor(process.argv.slice(2), process.env);
}

// Resolved inline rather than through `@/utils/package-version` to keep the
// fast path import-free (see the note above). A missing or malformed
// package.json must not throw here: this runs at module load, before any
// error handling exists, so it would take the whole CLI down.
const version = ((): string => {
	try {
		const packageJson = require('../package.json') as {version?: unknown};
		return typeof packageJson.version === 'string' && packageJson.version
			? packageJson.version
			: 'unknown';
	} catch {
		return 'unknown';
	}
})();

// Parse CLI arguments
const args = process.argv.slice(2);

// Storage diagnostics are independent of chat startup. JSON mode does not load Ink.
if (args[0] === 'storage') {
	const {runStorageCli} = await import('@/storage/cli');
	const exitCode = await runStorageCli(args.slice(1));
	// The remaining CLI must not boot after storage.
	await exitAfterOutput(exitCode);
}

// Handle --version/-v flag — fast path, no heavy imports
if (wantsVersion(args)) {
	console.log(version);
	await exitAfterOutput(0);
}

// Global `fetch` ignores proxy variables on its own. Before the fast paths, so
// their sign-ins and model lookups go through the proxy as well.
if (hasProxyEnv()) {
	const {installProxyGlobalDispatcher} = await import(
		'@/utils/proxy-dispatcher'
	);
	await installProxyGlobalDispatcher();
}

// Handle `nanocoder daemon <sub>` — fast path, only loads the daemon
// module graph (no Ink, no providers, no tool registry).
if (args[0] === 'daemon') {
	const sub = args[1];
	const valid = [
		'start',
		'stop',
		'status',
		'logs',
		'install',
		'uninstall',
	] as const;
	type DaemonSub = (typeof valid)[number];
	if (!sub || !(valid as readonly string[]).includes(sub)) {
		const help = !sub || sub === '--help' || sub === '-h';
		const usage =
			'Usage: nanocoder daemon <start|stop|status|logs|install|uninstall>';
		if (help) console.log(usage);
		else console.error(usage);
		await exitAfterOutput(help ? 0 : 1);
	}
	await loadProjectEnv();
	const {runDaemonCli} = await import('@/daemon/cli');
	const result = await runDaemonCli(sub as DaemonSub, {
		projectRoot: process.cwd(),
		args: args.slice(2),
		trustDirectory: args.includes('--trust-directory'),
	});
	if (result.output) console.log(result.output);
	await exitAfterOutput(result.exitCode);
}

// Handle `nanocoder verify --pr <n> [--post-review]` — fast path. Headless
// PR review; pulls in the full LLM/tool/subagent stack (unlike `daemon`
// above) but never Ink.
if (args[0] === 'verify') {
	await loadProjectEnv();
	const {runVerifyCli} = await import('@/verify/cli');
	const result = await runVerifyCli(args.slice(1), {
		projectRoot: process.cwd(),
	});
	if (result.output) console.log(result.output);
	await exitAfterOutput(result.exitCode);
}

// Handle `nanocoder skills <sub>` — fast path, only loads the skill
// installer (no Ink, no providers, no tool registry).
if (args[0] === 'skills') {
	await loadProjectEnv();
	const {runSkillsCli, SKILLS_CLI_USAGE} = await import('@/skills/install');
	if (args[1] !== 'add' || args.includes('--help') || args.includes('-h')) {
		const help = !args[1] || args.includes('--help') || args.includes('-h');
		if (help) console.log(SKILLS_CLI_USAGE);
		else console.error(SKILLS_CLI_USAGE);
		await exitAfterOutput(help ? 0 : 1);
	}
	const result = await runSkillsCli({
		projectRoot: process.cwd(),
		args: args.slice(2),
	});
	if (result.output) {
		if (result.exitCode === 0) console.log(result.output);
		else console.error(result.output);
	}
	await exitAfterOutput(result.exitCode);
}

// Handle `nanocoder config <sub>` — fast path. Resolving the effective
// config only needs the config module graph, not Ink or the tool registry.
if (args[0] === 'config') {
	await loadProjectEnv();
	const {runConfigCli} = await import('@/config/config-cli');
	const result = runConfigCli(args[1], args.slice(2));
	for (const warning of result.warnings ?? []) {
		console.error(`Warning: ${warning}`);
	}
	if (result.exitCode === 0) {
		console.log(result.output);
	} else {
		console.error(result.output);
	}
	await exitAfterOutput(result.exitCode);
}

// Handle `nanocoder trust` — fast path. Reads and writes only the trust list in
// the global preferences file, so it never loads the folder's project config or
// starts anything it defines. Its import graph also stays free of React and Ink
// (trust-cli.spec.ts checks this), which is why preferences.ts logs through
// @/utils/logging and not the Ink message queue.
if (args[0] === 'trust') {
	const {runTrustCli} = await import('@/config/trust/trust-cli');
	const result = runTrustCli(args.slice(1));
	if (result.exitCode === 0) {
		console.log(result.output);
	} else {
		console.error(result.output);
	}
	await exitAfterOutput(result.exitCode);
}

// Handle `nanocoder init` without booting the interactive app. The shared
// initializer is also used by /init, so both entry points keep identical file
// generation and overwrite behavior.
if (args[0] === 'init') {
	if (args.includes('--help') || args.includes('-h')) {
		console.log(`
Usage: nanocoder init [options]

Options:
  --preset <type>   Apply a bundled project preset (react, nextjs, rust)
  -f, --force       Regenerate AGENTS.md if it already exists
  --lean            Skip CLAUDE.md when merging existing project guidance
  -h, --help        Show help for the init command

Examples:
  nanocoder init
  nanocoder init --preset react
  nanocoder init --preset nextjs
  nanocoder init --preset rust
  `);
		await exitAfterOutput(0);
	}

	const [{validateInitArgs}, {parseInitArguments}, initializer] =
		await Promise.all([
			import('./cli-args.js'),
			import('@/init/init-args'),
			import('@/init/initializer'),
		]);
	// This fast path runs before the shared top-level scan in this file, so
	// `nanocoder init --bogus` must be rejected here instead of being ignored.
	const initArgsError = validateInitArgs(args);
	if (initArgsError) {
		console.error(initArgsError);
		await exitAfterOutput(1);
	}
	try {
		const options = parseInitArguments(args.slice(1));
		const result = initializer.initializeProject({
			projectPath: process.cwd(),
			...options,
		});

		console.log('Nanocoder project initialized successfully.');
		if (result.preset) console.log(`Preset: ${result.preset}`);
		for (const file of result.created) console.log(`Created: ${file}`);
		for (const file of result.preserved) {
			console.log(`Preserved existing file: ${file}`);
		}
		await exitAfterOutput(0);
	} catch (error) {
		const message =
			error instanceof Error ? error.message : 'Unknown initialization error';
		const suffix =
			error instanceof initializer.ProjectAlreadyInitializedError
				? ' Use nanocoder init --force to regenerate.'
				: '';
		console.error(`${message}${suffix}`);
		await exitAfterOutput(1);
	}
}

// Handle `nanocoder completion <shell>` — fast path, prints a static
// completion script and exits without loading any app code. The shell
// argument is required so a missing argument fails loudly with usage
// instead of silently installing the wrong script.
if (args[0] === 'completion') {
	const {runCompletionCli} = await import('@/cli-completions/cli');
	const result = runCompletionCli(args.slice(1));
	if (result.output) {
		if (result.stream === 'stderr') {
			console.error(result.output);
		} else {
			console.log(result.output);
		}
	}
	await exitAfterOutput(result.exitCode);
}

// Keep subcommand help on a fast path so an MCP client never needs to load
// the server runtime just to inspect its options.
if (
	args[0] === 'mcp' &&
	(!args[1] || args.some(arg => arg === '--help' || arg === '-h'))
) {
	const {MCP_SERVER_CLI_USAGE} = await import('./cli-args.js');
	console.log(MCP_SERVER_CLI_USAGE);
	await exitAfterOutput(0);
}

// Handle --help/-h flag — fast path, no heavy imports
if (wantsHelp(args)) {
	console.log(`
Usage: nanocoder [options] [command]

Commands:
  init [options]                  Analyze the project and create AGENTS.md.
                                  Use --preset <react|nextjs|rust> for bundled defaults.
  copilot login [provider-name]   Log in to GitHub Copilot (device flow). Saves credentials for the "GitHub Copilot" provider.
  codex login [provider-name]     Log in to ChatGPT/Codex (device flow). Saves credentials for the "ChatGPT" provider.
  review [quick|deep] [target]    Review a branch, PR, commits, or the working tree.
                                  Non-TTY and --output-format json print the report
                                  on stdout and progress on stderr.
  worktree <PR-number> [options]  Start an interactive session in a new worktree for a GitHub PR.
                                  Accepts the global options below, e.g. --provider, --mode.
  swarm "<goal>" [options]        Split a goal into tasks and run one agent per task in
                                  separate Git worktrees. Needs a terminal, a trusted
                                  folder and a clean tree.
                                  --workers <1-10>     Maximum parallel agents (default 4).
                                  --swarm-mode <mode>  review (default) saves patches only;
                                  apply asks before applying them; yolo runs workers in
                                  yolo mode and applies without asking.
                                  --timeout <minutes>  Limit for planning and workers (default 30).
                                  Also takes --provider, --model, --profile, --context-max
                                  and --trust-directory.
  daemon <subcommand>             Manage the per-project skill daemon.
                                  Subcommands: start, stop, status, logs, install, uninstall.
                                  start [--trust <comment-only|auto-fix|full-commit>]
                                  Trust level for daemon-triggered CI investigation/auto-fix;
                                  defaults to agents.config.json's verify.trustLevel, then
                                  comment-only. full-commit prompts a one-time confirmation.
                                  start refuses to run in an untrusted directory; pass
                                  --trust-directory to bypass the check for this run only.
                                  --foreground stays attached until the daemon stops.
  verify --pr <n> [--post-review] [--trust-directory] [--provider <name>] [--model <name>]
                                  Headless, read-only PR review: runs the verify-pr-review
                                  subagent plus a semgrep pass. Prints the review to stdout
                                  by default; posts it as a PR comment with --post-review.
                                  Refuses an untrusted directory; pass --trust-directory
                                  to bypass the check for this run only.
                                  --provider/--model select the LLM (see Options below).
  skills add <target>             Install a skill bundle from a git repository.
                                  <target> is an index name, owner/repo, a git URL, or a local path.
                                  Flags: --ref, --subdir, --global, --force, --yes, --index.
  config <subcommand>             Inspect the resolved configuration and where each value came from.
                                  Subcommands: list, show [key], diff. Add --json for machine output.
  mcp serve [options]             Run Nanocoder as an MCP server over stdio.
                                  Defaults to plan mode; accepts --provider, --model, --mode and
                                  --trust-directory. Use mcp serve --help for details.
  trust --status [--json]         Show whether this folder is trusted, what it will run, and its
                                  fingerprint. Runs nothing from the folder. Status is trusted,
                                  not-trusted, changed or needs-re-approval.
  trust --grant <fingerprint>     Trust this folder only if its fingerprint still matches.
  trust --revoke [<path>]         Remove the saved trust for this folder, or for <path>.
  trust --list [--json]           List the folders that have saved trust.
  storage [--format json]         Inspect session and artifact storage (read-only).
                                  Interactive by default; JSON works without a TTY.
  completion <shell>              Generate a shell completion script (bash, zsh, or fish).
                                  Example: eval "$(nanocoder completion zsh)"

Options:
  -v, --version       Show version number
  -h, --help          Show help
  --profile           Use a named configuration profile from agents.config.json
  --vscode            Start the legacy VS Code companion (deprecated)
  --vscode-port       Specify VS Code port
  --provider          Specify AI provider (must be configured in agents.config.json).
                      Quote names with spaces: --provider "GitHub Copilot"
  --model             Specify AI model (must be available for the provider)
  --context-max       Set maximum context length in tokens (supports k/K and m/M suffixes, e.g. 128k or 1m)
  --mode              Start in a specific development mode (normal, auto-accept, yolo, plan,
                      architect). Defaults to "normal" for interactive sessions and
                      "auto-accept" for run mode, and "plan" for mcp serve.
  --prompt-file       Read the run prompt from a file instead of the command
                      line. Necessary for large prompts: Linux caps a single
                      argument at 128 KiB and execve fails with E2BIG.
                      Use "-" to read the prompt from stdin.
  --allowed-tools     Only offer these tools for this run (comma-separated).
                      Accepts built-in, custom and MCP tool names plus simple *
                      globs, e.g. --allowed-tools "read_file,search_*".
  --disallowed-tools  Remove these tools for this run (comma-separated). Deny
                      wins over --allowed-tools. Unknown names are an error.
  --json-schema       Validate the final run answer against a JSON Schema.
                      Takes a schema file path or inline JSON (quote it).
                      Uses the plain runtime and retries invalid answers.
  --restricted-scope  Comma-separated paths the file editing tools may change.
                      Shell commands are not covered. Valid with "run"; calls
                      that need approval are refused instead of ending the run.
  --telemetry         Print one JSON line to stderr per model step and tool call.
                      Valid with plain "run" sessions.
  --add-dir <path>    Add a trusted working directory (repeatable).
  --add-dir-ro <path> Add a trusted read-only reference directory (repeatable).
  --trust-directory   Skip the first-run directory trust prompt for this run only.
                      Valid with "run", "review", "swarm", "daemon start", "verify",
                      --acp and mcp serve.
                      Does not modify the preferences file.
  --plain             Use a lightweight, Ink-free runtime for non-interactive runs.
                      Only valid with the "run" command. Auto-enables in CI / non-TTY.
  --no-plain          Force the Ink runtime even in CI / non-TTY environments.
  --no-color          Disable colour in the TUI. NO_COLOR=1 does the same.
  --alt-screen        Fullscreen TUI on the alternate screen buffer with in-app
                      scrolling (mouse wheel / PgUp / PgDn). Enabled by default.
  --no-alt-screen     Disable fullscreen TUI and force inline mode (main screen,
                      chat history in the terminal's native scrollback).
  --mouse             Mouse wheel scrolls the chat viewport in fullscreen mode, with
                      Shift+drag (Option+drag in iTerm2) to select text. Enabled by default.
  --no-mouse          Disable mouse reporting in fullscreen mode: native text selection
                      works directly, but the wheel no longer scrolls chat history.
  --no-title          Leave the terminal window/tab title untouched. By default the
                      interactive TUI shows "nanocoder: <project> (<state>)" and
                      restores the previous title on exit.
  --json              Output execution results as a single well-formed JSON object to stdout.
                      Valid with "run" (always uses the plain runtime) and "review"
                      (runs headless).
  --output-format     Specify stdout format ('text' or 'json'). Synonym for --json.
  --acp               Run as an ACP (Agent Client Protocol) server for editor integration.
                      Communicates via JSON-RPC over stdin/stdout. Refuses an untrusted
                      directory (exit code 3) unless --trust-directory is passed.
  --wait-for-trust    With --acp, keep running in an untrusted directory instead of exiting.
                      Loads nothing from it until it is trusted; sessions are refused
                      with a trust-required error (-32003) until then.
  -c, --continue      Resume the most recent session for the current directory, silently.
                      Starts a fresh session if none exists.
  -r, --resume [id]   Resume a session by id or 1-based list index (e.g. "last", "2",
                      or a session uuid). With no id, opens the session picker at
                      interactive startup. Run requires an id. Mutually exclusive with --continue.
  --save-session      Save a new run session for later continuation.
  run                 Run in non-interactive mode

Examples:
  nanocoder init --preset nextjs
  nanocoder skills add pr-reviewer
  nanocoder skills add Nano-Collective/nanocoder-skills --subdir skills/pr-reviewer
  nanocoder --provider openrouter --model google/gemini-3.1-flash run "analyze src/app.ts"
  nanocoder --provider ollama --model llama3.1 --context-max 128k
  nanocoder --mode yolo run "refactor database module"
  nanocoder --mode plan
  nanocoder --trust-directory run "analyze src/app.ts"
  nanocoder --plain run "summarize README.md"
  git diff | nanocoder run "write a commit message"
  nanocoder --plain --json run "summarize README.md" | jq .finalText
  nanocoder review main
  nanocoder review feature/auth
  nanocoder review 42
  nanocoder worktree 42
  nanocoder worktree 42 --mode plan
  nanocoder swarm "add unit tests for the utils folder" --workers 3
  nanocoder --continue
  nanocoder --resume last
  nanocoder --resume
  nanocoder verify --pr 861
  nanocoder verify --pr 861 --post-review
  nanocoder mcp serve
  nanocoder storage
  nanocoder storage --format json | jq .sections
  `);
	await exitAfterOutput(0);
}

const {parseMcpServeArgs, validateCliArgs} = await import('./cli-args.js');
const mcpServerMode = args[0] === 'mcp' && args[1] === 'serve';
const parsedMcpArgs = mcpServerMode
	? parseMcpServeArgs(args.slice(2))
	: undefined;
const cliArgsError = mcpServerMode
	? parsedMcpArgs && 'error' in parsedMcpArgs
		? parsedMcpArgs.error
		: undefined
	: validateCliArgs(args);
if (cliArgsError) {
	console.error(cliArgsError);
	await exitAfterOutput(1);
}

// MCP serves as a dedicated stdio process. Keep it out of main() so profile
// resolution and other project configuration work only after the server has
// checked directory trust.
if (mcpServerMode && parsedMcpArgs && 'options' in parsedMcpArgs) {
	try {
		const {runMcpServer} = await import('@/mcp-server/server');
		await runMcpServer({
			cwd: process.cwd(),
			developmentMode: parsedMcpArgs.options.mode ?? 'plan',
			cliProvider: parsedMcpArgs.options.provider,
			cliModel: parsedMcpArgs.options.model,
			trustDirectory: parsedMcpArgs.options.trustDirectory,
		});
	} catch (err) {
		console.error(err instanceof Error ? err.message : err);
		process.exitCode = 1;
	}
}

// Validate output format value to prevent injection
function isValidOutputFormat(value: unknown): value is 'text' | 'json' {
	return value === 'text' || value === 'json';
}

async function main(): Promise<void> {
	// Parse args and dispatch non-TUI branches BEFORE importing ink or @/app.
	// Those packages pull ~thousand+ modules; --acp / --plain / auth must stay
	// on the lightweight path. Ink + App load only in the final TUI branch.
	if (args[0] === 'worktree') {
		const [{createPrWorktree, parseWorktreePrNumber}, {parseWorktreeArgs}] =
			await Promise.all([
				import('./commands/gh-pr-worktree'),
				import('./cli-args.js'),
			]);
		// Global options after the PR number (`--provider`, `--mode`, ...) are
		// validated by validateCliArgs above and read by the normal startup
		// path below, so the worktree session honours them.
		const worktreeArgs = parseWorktreeArgs(args);
		const prNumber = parseWorktreePrNumber(
			'error' in worktreeArgs ? args.slice(1) : worktreeArgs.positionals,
		);
		if (!process.stdin.isTTY || !process.stdout.isTTY) {
			throw new Error(
				'`nanocoder worktree` requires an interactive terminal (TTY).',
			);
		}
		const worktreePath = await createPrWorktree(prNumber);
		console.log(`Starting Nanocoder in ${worktreePath}`);
	}

	const vscodeMode = args.includes('--vscode');

	// Extract VS Code port if specified
	let vscodePort: number | undefined;
	const portArgIndex = args.findIndex(
		(arg, index) =>
			(arg === '--vscode-port' || arg.startsWith('--vscode-port=')) &&
			!isPortMention(args, index),
	);
	if (portArgIndex !== -1) {
		const value = args[portArgIndex].startsWith('--vscode-port=')
			? args[portArgIndex].slice('--vscode-port='.length)
			: args[portArgIndex + 1];
		// The flag is present, so a value is required. An explicitly empty or
		// missing value must fail instead of quietly asking for a random port.
		if (value === undefined || value === '') {
			console.error(
				'--vscode-port requires a value. Use an integer between 1 and 65535.',
			);
			process.exit(1);
		}
		// Strict integer: a numeric prefix like `8080abc` or an out-of-range
		// value must be reported, not silently rounded down.
		const port = /^\d+$/.test(value) ? Number(value) : Number.NaN;
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			console.error(
				`Invalid --vscode-port value: "${value}". Use an integer between 1 and 65535.`,
			);
			process.exit(1);
		}
		vscodePort = port;
	}

	// Extract --profile if specified
	let cliProfile: string | undefined;
	const profileArgIndex = args.findIndex(
		arg => arg === '--profile' || arg.startsWith('--profile='),
	);
	const profileValue =
		profileArgIndex === -1
			? undefined
			: args[profileArgIndex].startsWith('--profile=')
				? args[profileArgIndex].slice('--profile='.length)
				: args[profileArgIndex + 1];
	if (profileArgIndex !== -1) {
		if (!profileValue || profileValue.startsWith('-')) {
			console.error('--profile requires a profile name.');
			process.exit(1);
		}
		cliProfile = profileValue.trim();
		const {setCliProfile} = await import('@/config/profile');
		setCliProfile(cliProfile);
	}

	// Extract --provider if specified — validate against allowlist pattern
	let cliProvider: string | undefined;
	const providerArgIndex = args.findIndex(
		arg => arg === '--provider' || arg.startsWith('--provider='),
	);
	const providerValue =
		providerArgIndex === -1
			? undefined
			: args[providerArgIndex].startsWith('--provider=')
				? args[providerArgIndex].slice('--provider='.length)
				: args[providerArgIndex + 1];
	if (providerValue) {
		// Provider names are free-form in agents.config.json and the wizard's
		// defaults include spaces, dots, slashes and parentheses ("GitHub
		// Copilot", "llama.cpp server", "ChatGPT / Codex"). Allow those, but
		// still refuse control characters and shell-ish punctuation.
		const value = providerValue;
		if (/^[a-zA-Z0-9 _./():+@-]+$/.test(value) && value.trim() !== '') {
			cliProvider = value.trim();
		} else {
			console.error(
				`Invalid --provider value: "${value}". Provider name may contain letters, digits, spaces and _ . / ( ) : + @ - only. Quote names with spaces, e.g. --provider "GitHub Copilot".`,
			);
			process.exit(1);
		}
	}

	// Extract --model if specified — validate against allowlist pattern
	let cliModel: string | undefined;
	const modelArgIndex = args.findIndex(
		arg => arg === '--model' || arg.startsWith('--model='),
	);
	const modelValue =
		modelArgIndex === -1
			? undefined
			: args[modelArgIndex].startsWith('--model=')
				? args[modelArgIndex].slice('--model='.length)
				: args[modelArgIndex + 1];
	if (modelValue) {
		// Allow alphanumeric, hyphen, underscore, dot, slash, colon, @ and + for
		// model ids like "claude-3.5-sonnet", "qwen2.5:7b" or "model@2024+beta"
		const value = modelValue;
		if (/^[a-zA-Z0-9_/.:@+-]+$/.test(value)) {
			cliModel = value;
		} else {
			console.error(
				`Invalid --model value: "${value}". Model name must contain only alphanumeric characters and - _ . / : @ +`,
			);
			process.exit(1);
		}
	}

	// Extract --context-max if specified (framework-free parser — no React/Ink)
	const contextMaxArgIndex = args.findIndex(
		arg => arg === '--context-max' || arg.startsWith('--context-max='),
	);
	const contextMaxValue =
		contextMaxArgIndex === -1
			? undefined
			: args[contextMaxArgIndex].startsWith('--context-max=')
				? args[contextMaxArgIndex].slice('--context-max='.length)
				: args[contextMaxArgIndex + 1];
	if (contextMaxValue) {
		const [{parseContextLimit}, {setSessionContextLimit}] = await Promise.all([
			import('@/utils/parse-context-limit'),
			import('@/models/index'),
		]);
		const limit = parseContextLimit(contextMaxValue);
		if (limit !== null) {
			setSessionContextLimit(limit);
		} else {
			console.error(
				`Invalid --context-max value: "${contextMaxValue}". Use a positive number, e.g. 8192, 128k, or 1m`,
			);
			process.exit(1);
		}
	}

	// Extract --mode if specified. Accept `--mode value` and `--mode=value`.
	// `@/app/types` is a tiny const module (no React/Ink) — safe before TUI.
	const {VALID_MODES} = await import('@/app/types');
	type CliMode = (typeof VALID_MODES)[number];
	let cliMode: CliMode | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		let rawValue: string | undefined;
		if (arg === '--mode') {
			rawValue = args[i + 1];
			if (!rawValue || rawValue.startsWith('-')) {
				console.error(
					`--mode requires a value. Must be one of: ${VALID_MODES.join(', ')}`,
				);
				process.exit(1);
			}
		} else if (arg.startsWith('--mode=')) {
			rawValue = arg.slice('--mode='.length);
		}
		if (rawValue === undefined) continue;
		if ((VALID_MODES as readonly string[]).includes(rawValue)) {
			cliMode = rawValue as CliMode;
		} else {
			console.error(
				`Invalid --mode value: "${rawValue}". Must be one of: ${VALID_MODES.join(', ')}`,
			);
			process.exit(1);
		}
		break;
	}

	// Handled before the `run` options below: a goal containing the word "run"
	// must not be read as that command.
	if (args[0] === 'swarm') {
		const {parseSwarmArgs} = await import('./cli-args.js');
		const swarm = parseSwarmArgs(args);
		if ('error' in swarm) {
			console.error(swarm.error);
			process.exit(1);
		}
		await loadProjectEnv();
		const {runSwarmCommand} = await import('@/swarm/run-swarm');
		await runSwarmCommand({
			config: swarm.config,
			trustDirectory: swarm.trustDirectory,
			cliProvider,
			cliModel,
			workerOptions: [
				...(cliProfile ? ['--profile', cliProfile] : []),
				...(contextMaxValue ? ['--context-max', contextMaxValue] : []),
			],
		});
		return;
	}

	// Extract --allowed-tools / --disallowed-tools. This is a process-wide
	// run filter: ToolManager and subagents read it, so the restriction covers
	// prompt building, runtime tool lists and delegated work alike. Names are
	// validated after custom, skill and MCP tools are registered, because an
	// MCP tool name is not known until its server connects.
	const {parseToolAccessArgs, setRunToolAccess} = await import(
		'@/tools/tool-access'
	);
	const toolAccess = parseToolAccessArgs(args);
	if ('error' in toolAccess) {
		console.error(toolAccess.error);
		process.exit(1);
	}
	if (toolAccess.allowed.length > 0 || toolAccess.disallowed.length > 0) {
		if (args.includes('--acp')) {
			console.error(
				'--allowed-tools and --disallowed-tools are not supported with --acp. An ACP client restricts tools per session with nanocoder/disabledTools instead.',
			);
			process.exit(1);
		}
		setRunToolAccess(toolAccess);
	}

	// Resolve and validate active profile (fail fast on unknown profile)
	let profileMode: CliMode | undefined;
	const {resolveActiveProfile} = await import('@/config/profile');
	try {
		const active = resolveActiveProfile();
		if (
			active?.profile.mode &&
			(VALID_MODES as readonly string[]).includes(active.profile.mode)
		) {
			profileMode = active.profile.mode as CliMode;
		}
	} catch (error) {
		console.error((error as Error).message);
		process.exit(1);
	}

	// Extract --json or --output-format json. Accept spaced and fused formats.
	let outputFormat: 'text' | 'json' = 'text';
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--json') {
			outputFormat = 'json';
			break;
		} else if (arg === '--output-format' && args[i + 1]) {
			const value = args[i + 1];
			if (!isValidOutputFormat(value)) {
				console.error(
					`Invalid --output-format value: "${value}". Must be 'text' or 'json'.`,
				);
				process.exit(1);
			}
			outputFormat = value;
			break;
		} else if (arg.startsWith('--output-format=')) {
			const rawValue = arg.slice('--output-format='.length);
			if (!isValidOutputFormat(rawValue)) {
				console.error(
					`Invalid --output-format value: "${rawValue}". Must be 'text' or 'json'.`,
				);
				process.exit(1);
			}
			outputFormat = rawValue;
			break;
		}
	}

	// Check for non-interactive mode (run command). The filtering lives in
	// ./run-prompt-args so it exists exactly once — a hand-written copy of it
	// in cli.spec.ts had drifted six flags behind this.
	const runCommandIndex = args.indexOf('run');
	const isRunCommand = runCommandIndex !== -1;
	let nonInteractivePrompt = parseRunPrompt(args);
	try {
		const {parseAdditionalDirectoryArgs} = await import(
			'./add-directory-args.js'
		);
		const directories = parseAdditionalDirectoryArgs(args);
		if (directories.length > 0) {
			const {setCliDirectories, prepareWorkingDirectory} = await import(
				'./services/working-directories.js'
			);
			setCliDirectories(directories.map(prepareWorkingDirectory));
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}

	// --restricted-scope: the only paths the file editing tools may change.
	const scopeIndex = args.findIndex(
		arg =>
			arg === '--restricted-scope' || arg.startsWith('--restricted-scope='),
	);
	if (scopeIndex !== -1) {
		const value = args[scopeIndex].startsWith('--restricted-scope=')
			? args[scopeIndex].slice('--restricted-scope='.length)
			: args[scopeIndex + 1];
		const scope = (value ?? '').split(',').filter(entry => entry.trim());
		if (!isRunCommand || value?.startsWith('-') || scope.length === 0) {
			console.error(
				'--restricted-scope takes a comma-separated list of paths and is only valid with "run".',
			);
			process.exit(1);
		}
		const {setRestrictedScope} = await import('@/utils/restricted-scope');
		setRestrictedScope(scope);
	}
	const telemetry = args.includes('--telemetry');

	// --json-schema: validate the final `run` answer against a user schema.
	// The value is a file path or inline JSON; loading it here means a typo
	// fails before the session starts instead of after a model round-trip.
	let jsonSchema: JsonSchemaDocument | undefined;
	const jsonSchemaIndex = args.findIndex(
		arg => arg === '--json-schema' || arg.startsWith('--json-schema='),
	);
	if (jsonSchemaIndex !== -1) {
		const rawValue = args[jsonSchemaIndex].startsWith('--json-schema=')
			? args[jsonSchemaIndex].slice('--json-schema='.length)
			: args[jsonSchemaIndex + 1];
		if (!rawValue || rawValue === 'run' || rawValue.startsWith('--')) {
			console.error(
				'--json-schema requires a schema file path or inline JSON.',
			);
			process.exit(1);
		}
		if (!isRunCommand) {
			console.error('--json-schema only applies to `nanocoder run`.');
			process.exit(1);
		}
		const {loadJsonSchema} = await import('./plain/structured-output.js');
		try {
			jsonSchema = await loadJsonSchema(rawValue);
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			process.exit(1);
		}
	}

	// --prompt-file: read the prompt from a file rather than argv.
	//
	// Linux caps a *single* argv entry at MAX_ARG_STRLEN (32 pages = 131072
	// bytes), independently of the much larger ARG_MAX total, and execve fails
	// with E2BIG before the process starts. macOS has no equivalent per-argument
	// cap, so a caller that assembles a large prompt — anything that embeds file
	// contents — works in local testing and then cannot spawn at all on a Linux
	// CI runner. A file has no such ceiling.
	//
	// Takes precedence over a positional prompt: passing both is a caller bug,
	// and the file is the one that was asked for explicitly.
	const promptFileIndex = args.findIndex(
		arg => arg === '--prompt-file' || arg.startsWith('--prompt-file='),
	);
	const promptFile =
		promptFileIndex === -1
			? undefined
			: args[promptFileIndex].startsWith('--prompt-file=')
				? args[promptFileIndex].slice('--prompt-file='.length)
				: args[promptFileIndex + 1];
	if (promptFile !== undefined) {
		if (runCommandIndex === -1) {
			console.error('--prompt-file only applies to `nanocoder run`.');
			process.exit(1);
		}
		if (promptFile !== STDIN_PROMPT_FILE) {
			try {
				nonInteractivePrompt = readFileSync(promptFile, 'utf8');
			} catch (error) {
				console.error(
					`Could not read --prompt-file "${promptFile}": ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
				process.exit(1);
			}
		}
	}

	// Piped stdin: `git diff | nanocoder run "write a commit message"`.
	//
	// Without this the pipe was never read and the model answered without
	// ever seeing it, with no error to say so. Resolved here, with the rest
	// of the prompt and before the runtime is chosen, so the plain shell and
	// the Ink path both get the finished prompt.
	//
	// `--prompt-file -` names stdin as the prompt itself, so it replaces a
	// positional prompt just as a real file does. Any other pipe is appended
	// to the prompt, or is the prompt when there is none.
	const promptFromStdin = promptFile === STDIN_PROMPT_FILE;
	let stdinPiped = false;
	if (isRunCommand && promptFromStdin && process.stdin.isTTY) {
		console.error(
			'`--prompt-file -` reads the prompt from stdin, but stdin is a terminal. Pipe something in, e.g. `git diff | nanocoder run --prompt-file -`.',
		);
		process.exit(1);
	}
	if (isRunCommand && !process.stdin.isTTY) {
		const {MAX_STDIN_PROMPT_CHARS} = await import('./constants.js');
		try {
			const piped = await readStdinText(process.stdin, MAX_STDIN_PROMPT_CHARS, {
				afterMs: 3000,
				onIdle: () =>
					console.error(
						'Waiting for input on stdin. If nothing is piped in, run with stdin from /dev/null (`< /dev/null`).',
					),
			});
			stdinPiped = piped.trim().length > 0;
			nonInteractivePrompt = composePromptWithStdin(
				promptFromStdin ? undefined : nonInteractivePrompt,
				piped,
				MAX_STDIN_PROMPT_CHARS,
			);
		} catch (error) {
			console.error(
				`Could not read stdin: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
			process.exit(1);
		}
	}

	let nonInteractiveMode = isRunCommand;

	// Check for `nanocoder review <target>` — syntactic sugar for
	// `nanocoder run /review <target>`. The target is the branch or PR number
	// to review. Flags between `review` and the target are filtered the same
	// way as `run`. Lazy-loaded to keep it off the lightweight path.
	let isReviewCommand = false;
	let reviewPrompt: string | undefined;
	if (args[0] === 'review') {
		const {parseReviewCliArgs} = await import('./commands/review-cli');
		const result = parseReviewCliArgs(args);
		isReviewCommand = result.isReviewCommand;
		reviewPrompt = result.prompt;
		if (result.error) {
			console.error(`Error: ${result.error}`);
			process.exit(1);
		}
	}

	if (isRunCommand && isReviewCommand) {
		console.error('Cannot use both `run` and `review` in the same invocation.');
		process.exit(1);
	}

	if (isReviewCommand) {
		nonInteractivePrompt = reviewPrompt;
		nonInteractiveMode = true;
	}

	// `run` with nothing to run is a usage error on every runtime. Without this
	// the Ink branch was taken (the plain branch needs a prompt), which under
	// --plain or a non-TTY crashed on raw-mode stdin instead of explaining.
	if (isRunCommand && !nonInteractivePrompt?.trim()) {
		console.error(
			'`nanocoder run` needs a prompt. Try: nanocoder run "your task", nanocoder run --prompt-file <path>, or pipe one in: echo "your task" | nanocoder run',
		);
		process.exit(1);
	}

	// Session resume flags work with interactive sessions and `run`.
	const {continueRequested, resumeIndex: resumeFlagIndex} =
		findSessionFlags(args);
	const resumeRequested = resumeFlagIndex !== -1;

	if (continueRequested && resumeRequested) {
		console.error('Cannot pass both --continue and --resume.');
		process.exit(1);
	}

	// A bare --resume (no id) opens the session picker at startup. Only treat
	// the next token as an id/index if it isn't another flag or `run`.
	let resumeArg: string | undefined;
	if (resumeRequested) {
		const next = args[resumeFlagIndex + 1];
		if (next && !next.startsWith('-') && next !== 'run') {
			resumeArg = next;
		}
	}

	if (resumeRequested && isRunCommand && !resumeArg) {
		console.error(
			'`nanocoder run --resume` requires a session id, index, or `last`.',
		);
		process.exit(1);
	}
	if ((continueRequested || resumeRequested) && isReviewCommand) {
		console.error('--continue and --resume cannot be used with `review`.');
		process.exit(1);
	}
	const saveSessionRequested = args.includes('--save-session');
	if (saveSessionRequested && !isRunCommand) {
		console.error('--save-session only applies to `nanocoder run`.');
		process.exit(1);
	}

	// Validate execution constraints for --json rules
	if (outputFormat === 'json' && !nonInteractiveMode) {
		console.error(
			"Error: --json can only be used with the 'run' or 'review' command.",
		);
		process.exit(1);
	}

	// --trust-directory is only respected with `run`, `review` and --acp.
	// Surface a warning (rather than silently dropping) if the user passes it
	// to the interactive session.
	const trustDirectoryRequested = args.includes('--trust-directory');
	const trustDirectoryApplies = isRunCommand || isReviewCommand;
	if (
		trustDirectoryRequested &&
		!trustDirectoryApplies &&
		!args.includes('--acp')
	) {
		console.error(
			'--trust-directory only applies to non-interactive commands (`nanocoder run ...`, `nanocoder review ...`, `nanocoder daemon start`, `nanocoder verify`, `nanocoder --acp`); ignoring.',
		);
	}
	const trustDirectory = trustDirectoryRequested && trustDirectoryApplies;

	// --plain: lightweight, Ink-free runtime. Only valid with `run` in v1.
	// Auto-detect: enable when stdout isn't a TTY or the env looks like CI,
	// unless --no-plain forces the Ink path.
	const plainRequested = args.includes('--plain');
	const noPlainRequested = args.includes('--no-plain');
	if (plainRequested && noPlainRequested) {
		console.error('Cannot pass both --plain and --no-plain.');
		process.exit(1);
	}
	if (plainRequested && !isRunCommand) {
		console.error(
			'--plain requires the `run` subcommand in this version. Try: nanocoder --plain run "..."',
		);
		process.exit(1);
	}
	if (plainRequested && vscodeMode) {
		console.error('Cannot combine --plain with --vscode.');
		process.exit(1);
	}

	// Enforce exclusive stdout protocol constraints
	if (outputFormat === 'json' && vscodeMode) {
		console.error('Error: --json cannot be combined with --vscode.');
		process.exit(1);
	}

	if (jsonSchema && vscodeMode) {
		console.error('Error: --json-schema cannot be combined with --vscode.');
		process.exit(1);
	}

	const ciDetected = isCiEnvironment();
	const plainAuto =
		isRunCommand &&
		!noPlainRequested &&
		!vscodeMode &&
		// Piped input has consumed stdin, which the Ink runtime needs for keys.
		(!process.stdout.isTTY || ciDetected || stdinPiped);
	// --json is a plain-shell protocol: the Ink runtime has no JSON output, so
	// honouring the flag means taking the plain path even in a real terminal.
	if (outputFormat === 'json' && isRunCommand && noPlainRequested) {
		console.error(
			'Error: --json needs the plain shell and cannot be combined with --no-plain.',
		);
		process.exit(1);
	}
	if (jsonSchema && noPlainRequested) {
		console.error(
			'Error: --json-schema needs the plain shell and cannot be combined with --no-plain.',
		);
		process.exit(1);
	}
	// Saving and resuming a run lives in the plain shell, which marks run
	// sessions and only continues those. The Ink runtime autosaves like the
	// TUI, so it would pick up (and overwrite) a chat the TUI has open.
	const runSessionRequested =
		isRunCommand &&
		(continueRequested || resumeRequested || saveSessionRequested);
	if (runSessionRequested && noPlainRequested) {
		console.error(
			'Error: --continue, --resume and --save-session with `run` need the plain shell and cannot be combined with --no-plain.',
		);
		process.exit(1);
	}
	const plainForJson = outputFormat === 'json' && isRunCommand;
	const plainForSchema = jsonSchema !== undefined && isRunCommand;
	const plainMode =
		plainRequested ||
		plainAuto ||
		plainForJson ||
		plainForSchema ||
		runSessionRequested;

	if (telemetry && !plainMode) {
		console.error('--telemetry is only available for plain `run` sessions.');
		process.exit(1);
	}

	// Non-TTY, CI, and --output-format json run the review without Ink.
	// A TTY without JSON still opens the interactive review.
	const reviewHeadless =
		isReviewCommand &&
		Boolean(reviewPrompt) &&
		(outputFormat === 'json' || !process.stdout.isTTY || ciDetected);

	// --acp: Agent Client Protocol server mode for editor integration
	const acpMode = args.includes('--acp');

	if (outputFormat === 'json' && acpMode) {
		console.error('Error: --json cannot be combined with --acp.');
		process.exit(1);
	}

	if (jsonSchema && acpMode) {
		console.error('Error: --json-schema cannot be combined with --acp.');
		process.exit(1);
	}

	const waitForTrust = args.includes('--wait-for-trust');
	if (waitForTrust && !acpMode) {
		console.error('Error: --wait-for-trust only applies with --acp.');
		process.exit(1);
	}

	// Handle codex/copilot login from CLI (no App)
	if (args[0] === 'codex' && args[1] === 'login') {
		const providerName = args[2]?.trim() || 'ChatGPT';
		try {
			const {runCodexLoginFlow} = await import('@/auth/chatgpt-codex');
			console.log('Starting ChatGPT/Codex login...');
			await runCodexLoginFlow(providerName, {
				onShowCode(verificationUrl, userCode) {
					console.log('');
					console.log('  1. Open this URL in your browser:');
					console.log('');
					console.log('     ' + verificationUrl);
					console.log('');
					console.log('  2. Enter this code when prompted:');
					console.log('');
					console.log('     ' + userCode);
					console.log('');
					console.log('Waiting for you to complete login...');
				},
			});
			console.log('\nLogged in. Credentials saved for "' + providerName + '".');
			process.exit(0);
		} catch (err) {
			console.error(err instanceof Error ? err.message : err);
			process.exit(1);
		}
	} else if (args[0] === 'copilot' && args[1] === 'login') {
		const providerName = args[2]?.trim() || 'GitHub Copilot';
		try {
			const {runCopilotLoginFlow} = await import('@/auth/github-copilot');
			console.log('Starting GitHub Copilot login...');
			await runCopilotLoginFlow(providerName, {
				onShowCode(verificationUri, userCode) {
					console.log('');
					console.log('  1. Open this URL in your browser:');
					console.log('');
					console.log('     ' + verificationUri);
					console.log('');
					console.log('  2. Enter this code when prompted:');
					console.log('');
					console.log('     ' + userCode);
					console.log('');
					console.log('Waiting for you to complete login...');
				},
			});
			console.log('\nLogged in. Credentials saved for "' + providerName + '".');
			process.exit(0);
		} catch (err) {
			console.error(err instanceof Error ? err.message : err);
			process.exit(1);
		}
	} else if (acpMode) {
		// Waiting for trust, the server loads the `.env` itself once it is trusted.
		if (!waitForTrust) await loadProjectEnv();
		const {runAcpServer} = await import('@/acp/acp-server');
		await runAcpServer({
			cliProvider,
			cliModel,
			appVersion: version,
			trustDirectory: trustDirectoryRequested,
			mode: cliMode ?? profileMode,
			waitForTrust,
		});
	} else if (reviewHeadless && reviewPrompt) {
		await loadProjectEnv();
		const {runHeadlessReviewCli} = await import('@/review/headless-review');
		const reviewArgs = reviewPrompt.startsWith('/review')
			? reviewPrompt.slice('/review'.length).trim().split(/\s+/).filter(Boolean)
			: [];
		const outcome = await runHeadlessReviewCli({
			args: reviewArgs,
			cliProvider,
			cliModel,
			trustDirectory,
			outputFormat,
		});
		const {getShutdownManager} = await import('@/utils/shutdown');
		await getShutdownManager().gracefulShutdown(outcome.exitCode);
	} else if (plainMode && nonInteractivePrompt) {
		// Headless, Ink-free path. Note: --plain is currently only valid with
		// `run`, so we must have a non-empty prompt here.
		await loadProjectEnv();
		const {runPlainShell} = await import('@/plain/shell');
		await runPlainShell({
			prompt: nonInteractivePrompt,
			developmentMode: cliMode ?? profileMode ?? 'auto-accept',
			cliProvider,
			cliModel,
			trustDirectory,
			outputFormat,
			jsonSchema,
			telemetry,
			continueRequested,
			resumeArg,
			saveSession: saveSessionRequested,
		});
	} else {
		// Ink cannot read keys without a terminal and answers with a stack trace.
		if (!nonInteractiveMode && !process.stdin.isTTY) {
			console.error(
				'Nanocoder needs a terminal for an interactive session. To run a single prompt without one: nanocoder run "your task"',
			);
			process.exit(1);
		}
		// Interactive TUI — load Ink + App only now, with React's production
		// build (see load-tui-renderer.ts).
		await loadProjectEnv();
		const {loadTuiRenderer} = await import('@/app/load-tui-renderer');
		const renderTui = await loadTuiRenderer();

		// Prevent Node's global performance entry buffer from growing without
		// bound during long Ink sessions. See issue #521.
		const {installPerfBufferGuard} = await import('@/utils/perf-buffer');
		installPerfBufferGuard();
		// Resolve --continue/--resume <id> into a Session BEFORE rendering, so
		// the app can apply it on first mount (see App's initialSession prop).
		// A bare --resume (no id) instead opens the picker at startup — no
		// resolution needed here.
		let initialSession: import('@/session/session-manager').Session | undefined;
		// Shown in the chat: anything printed now is hidden by the alternate screen.
		let startupNotice: string | undefined;
		const openSessionSelectorOnStart = resumeRequested && !resumeArg;
		if (continueRequested || resumeRequested) {
			const {sessionManager} = await import('@/session/session-manager');
			try {
				await sessionManager.initialize();
			} catch (error) {
				console.error(
					`Failed to initialize sessions: ${error instanceof Error ? error.message : error}`,
				);
				process.exit(1);
			}
		}
		if (continueRequested || (resumeRequested && resumeArg)) {
			const {resolveSession} = await import('@/session/resolve-session');

			if (continueRequested) {
				const outcome = await resolveSession('last', process.cwd());
				if (outcome.ok) {
					initialSession = outcome.session;
				} else if (
					outcome.reason === 'corrupt' ||
					outcome.reason === 'unreadable'
				) {
					// --continue is "pick up where you left off, or start fresh".
					// Explain why the last session is unavailable, but do not lock
					// the user out of the CLI: the file is left untouched so it can
					// still be recovered or resumed explicitly by id.
					startupNotice = `${outcome.message}. Starting fresh.`;
				} else {
					startupNotice =
						'No previous session found for this directory. Starting fresh.';
				}
			} else {
				const outcome = await resolveSession(resumeArg, process.cwd());
				if (!outcome.ok) {
					console.error(outcome.message);
					process.exit(1);
				}
				initialSession = outcome.session;
			}
		}

		// Switch to alternate screen buffer (like vim/less/htop) for the
		// interactive TUI only. Run mode (`nanocoder run …`) prints a
		// transcript the user needs to keep after exit — the alt screen
		// would discard it when restoring the original buffer.
		// Screen mode: fullscreen (alt screen + in-app scroll) by DEFAULT.
		// Passing --no-alt-screen or setting alternateScreen:false in preferences
		// forces inline mode (main screen + native scrollback).
		const {
			getAlternateScreen,
			getKittyKeyboardMode,
			getMouseReporting,
			getMaxFps,
		} = await import('@/config/preferences');
		const altScreenAllowed =
			!args.includes('--no-alt-screen') &&
			(args.includes('--alt-screen') || getAlternateScreen());
		const useAltScreen =
			process.stdout.isTTY && !nonInteractiveMode && altScreenAllowed;
		const mouseReportingAllowed =
			!args.includes('--no-mouse') &&
			(args.includes('--mouse') || getMouseReporting());
		const useMouseReporting = useAltScreen && mouseReportingAllowed;
		// The stdin proxy below is needed in BOTH screen modes, because
		// bracketed paste applies to both — only mouse reporting is
		// fullscreen-only.
		const interactiveTty = process.stdout.isTTY && !nonInteractiveMode;
		let inkStdin: NodeJS.ReadStream | undefined;
		let stopInputForwarding: (() => void) | undefined;
		let restoreInputModes: (() => void) | undefined;
		if (useAltScreen) {
			process.stdout.write('\x1B[?1049h'); // Enter alternate screen

			// Wipe the screen on resize BEFORE Ink repaints (this listener is
			// registered first, so it runs first). When the terminal GROWS,
			// Ink's diff path only erases the old smaller frame and rewrites
			// from a misaligned cursor, leaving stale rows on screen. A clear
			// + home makes the next full-frame paint land on a clean buffer.
			process.stdout.on('resize', () => {
				process.stdout.write('\x1B[2J\x1B[H');
			});
		}
		if (interactiveTty) {
			const {
				ALTERNATE_SCROLL_OFF,
				ALTERNATE_SCROLL_ON,
				createUtf8InputDecoder,
				MOUSE_REPORTING_OFF,
				MOUSE_REPORTING_ON,
				stripMouseSequences,
				wheelEvents,
			} = await import('@/terminal/terminal-mouse');
			const {
				createPasteExtractor,
				DISABLE_BRACKETED_PASTE,
				ENABLE_BRACKETED_PASTE,
				pasteEvents,
			} = await import('@/terminal/terminal-paste');
			const {splitControlKeypresses} = await import(
				'@/terminal/terminal-keypress'
			);

			// Bracketed paste in both screen modes. Without it the terminal
			// sends a paste as bare bytes, so the CR at each line break
			// reaches Ink as Enter and submits the prompt partway through.
			process.stdout.write(ENABLE_BRACKETED_PASTE);
			// Leaving it on would make the shell that inherits this terminal
			// receive paste markers as literal text.
			restoreInputModes = () => {
				process.stdout.write(DISABLE_BRACKETED_PASTE);
				if (useAltScreen) {
					process.stdout.write(
						useMouseReporting ? MOUSE_REPORTING_OFF : ALTERNATE_SCROLL_ON,
					);
				}
			};

			if (useAltScreen) {
				if (useMouseReporting) {
					// SGR mouse reporting so wheel scrolling reaches the app. The
					// alt screen has no native scrollback, so the terminal's own
					// wheel / scrollbar can't work — the app must receive wheel
					// events itself. Text selection then needs Shift+drag
					// (Option+drag in iTerm2).
					process.stdout.write(MOUSE_REPORTING_ON);
				} else {
					// Native text selection is opted into, so nothing consumes
					// wheel ticks — stop the terminal turning them into arrow
					// keys that would cycle prompt history.
					process.stdout.write(ALTERNATE_SCROLL_OFF);
				}
			}

			// Ink must never see the raw escape sequences (its keypress
			// parser would leak them into the chat input as text, and a
			// pasted newline would submit), so it reads from a filtered proxy
			// stream. Paste payloads are lifted out first and republished on
			// pasteEvents; mouse reports are then stripped from what's left,
			// with wheel ticks re-emitted on wheelEvents for the viewport.
			const {PassThrough} = await import('node:stream');
			const filtered = new PassThrough();
			const decodeInput = createUtf8InputDecoder();
			const extractPastes = createPasteExtractor();
			let carry = '';
			const forwardInput = (chunk: Buffer | string) => {
				const text = decodeInput(chunk);
				const split = extractPastes(text);
				for (const payload of split.pastes) {
					pasteEvents.emit('paste', payload);
				}
				const result = stripMouseSequences(split.clean, carry);
				carry = result.carry;
				for (const direction of result.wheel) {
					wheelEvents.emit('wheel', direction);
				}
				if (result.clean) {
					queueKeypresses(splitControlKeypresses(result.clean));
				}
			};
			// Ink drains everything buffered on each 'readable', so pieces
			// written back to back would merge again. Its 'readable' fires on
			// a nextTick, so writing one piece per setImmediate hands it each
			// piece as a separate read, in order.
			const pendingKeypresses: string[] = [];
			let drainScheduled = false;
			const drainKeypresses = () => {
				const next = pendingKeypresses.shift();
				if (next === undefined) {
					drainScheduled = false;
					return;
				}
				filtered.write(next);
				setImmediate(drainKeypresses);
			};
			const queueKeypresses = (pieces: string[]) => {
				pendingKeypresses.push(...pieces);
				if (!drainScheduled) {
					drainScheduled = true;
					drainKeypresses();
				}
			};
			process.stdin.on('data', forwardInput);
			stopInputForwarding = () => {
				pendingKeypresses.length = 0;
				process.stdin.off('data', forwardInput);
				process.stdin.pause();
			};
			// TTY facade: Ink checks isTTY for raw-mode support and calls
			// setRawMode/ref/unref — delegate those to the real stdin.
			inkStdin = Object.assign(filtered, {
				isTTY: true,
				setRawMode: (mode: boolean) => {
					process.stdin.setRawMode?.(mode);
					return inkStdin;
				},
				ref: () => process.stdin.ref(),
				unref: () => process.stdin.unref(),
			}) as unknown as NodeJS.ReadStream;
		} else if (nonInteractiveMode && !process.stdin.isTTY) {
			// `--no-plain` on a pipe: Ink throws when it cannot set raw mode, so
			// it gets a stdin that accepts raw mode and never sends a key.
			const {PassThrough} = await import('node:stream');
			inkStdin = Object.assign(new PassThrough(), {
				isTTY: true,
				setRawMode: () => inkStdin,
				ref: () => inkStdin,
				unref: () => inkStdin,
			}) as unknown as NodeJS.ReadStream;
		}

		const kittyMode = getKittyKeyboardMode();

		const result = renderTui(
			{
				vscodeMode,
				vscodePort,
				nonInteractivePrompt,
				nonInteractiveMode,
				cliProvider,
				cliModel,
				cliMode: cliMode ?? profileMode,
				trustDirectory,
				altScreenActive: useAltScreen,
				terminalTitleDisabled: args.includes('--no-title'),
				initialSession,
				openSessionSelectorOnStart,
				startupNotice,
			},
			{
				// Ctrl+C is handled inside App (routed through the shutdown
				// manager) so the exit-render handler below can paint the
				// farewell frame before the process dies.
				exitOnCtrlC: false,
				// Ask kitty-protocol terminals to encode keys distinctly,
				// which is what makes Shift+Enter distinguishable from
				// Enter. 'auto' (the default) queries the terminal first
				// and does nothing when it does not answer; 'enabled' is
				// for a terminal whose reply is eaten by an ssh-style
				// transport, and 'disabled' writes no protocol bytes at
				// all (the kittyKeyboardMode preference).
				kittyKeyboard: {mode: kittyMode},
				...(inkStdin ? {stdin: inkStdin} : {}),
				maxFps: getMaxFps(),
			},
		);

		let terminalRestored = false;
		const restoreTerminal = () => {
			if (terminalRestored) return;
			terminalRestored = true;
			stopInputForwarding?.();
			restoreInputModes?.();
			if (useAltScreen) {
				if (useMouseReporting) {
					// Mouse reporting off
					process.stdout.write('\x1B[?1006l\x1B[?1000l');
				}
				// Back to the main screen buffer
				process.stdout.write('\x1B[?1049l');
			}
		};

		// On ANY graceful shutdown (Ctrl+C, /exit, fatal error): erase the
		// live Ink region (input box, status lines — the Static transcript
		// stays in the terminal), stop Ink from repainting, restore the
		// screen mode, and leave a simple farewell. clear() BEFORE unmount()
		// is deliberate: clear syncs the erased frame as current so
		// unmount's final render skips rewriting it, and unmount prevents
		// any late React state update (e.g. /exit's Goodbye message) from
		// repainting over the farewell. Priority 0 = runs before other
		// teardown.
		const {getShutdownManager} = await import('@/utils/shutdown');
		getShutdownManager().register({
			name: 'tui-exit-render',
			priority: 0,
			handler: async () => {
				result.clear();
				result.unmount();
				restoreTerminal();
				process.stdout.write('Exiting...\n');
			},
		});

		// Restore the terminal window/tab title on graceful shutdown. The App's
		// unmount cleanup pops it too; this covers paths where that cleanup does
		// not flush before the process exits. A no-op when no title was written.
		const {getTerminalTitleController} = await import(
			'@/terminal/terminal-title'
		);
		getShutdownManager().register({
			name: 'terminal-title-restore',
			priority: 1,
			handler: async () => {
				getTerminalTitleController().restore();
			},
		});

		// Fallback restore for exit paths that bypass the shutdown manager
		// (idempotent — the shutdown handler above usually runs first).
		result.waitUntilExit().then(() => {
			restoreTerminal();
			getTerminalTitleController().restore();
		});
	}
}

if (!mcpServerMode) {
	main().catch(async (err: unknown) => {
		console.error(err instanceof Error ? err.message : err);
		// Exit through the shutdown manager so registered handlers still run, such
		// as the session-end hook of `run` / --plain. It exits the process itself,
		// or returns early when a shutdown is already under way and that one will.
		try {
			const {getShutdownManager} = await import('@/utils/shutdown');
			await getShutdownManager().gracefulShutdown(1);
		} catch {
			process.exit(1);
		}
	});
}
