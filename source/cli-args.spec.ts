import test from 'ava';
import {
	MCP_SERVER_CLI_USAGE,
	parseMcpServeArgs,
	parseWorktreeArgs,
	validateCliArgs,
	validateInitArgs, parseSwarmArgs} from './cli-args.js';

test('suggests the correct option for a transposed unknown flag', t => {
	t.is(
		validateCliArgs(['--mdoe', 'plan', 'run', 'do a task']),
		'Unknown option "--mdoe". Did you mean "--mode"?',
	);
});

test('reports an unknown flag without a misleading suggestion', t => {
	t.is(
		validateCliArgs(['--bogusflag', 'run', 'do a task']),
		'Unknown option "--bogusflag". Run "nanocoder --help" to see available options.',
	);
});

test('suggests the correct command for a transposed unknown command', t => {
	t.is(
		validateCliArgs(['reveiw', 'main']),
		'Unknown command "reveiw". Did you mean "review"?',
	);
	t.is(
		validateCliArgs(['conifg', 'list']),
		'Unknown command "conifg". Did you mean "config"?',
	);
});

test('accepts known options and their values before run', t => {
	t.is(
		validateCliArgs([
			'--provider',
			'GitHub Copilot',
			'--model',
			'org/model@2024+beta',
			'--mode',
			'plan',
			'run',
		]),
		undefined,
	);
});

test('does not validate free-form prompt tokens after run', t => {
	t.is(
		validateCliArgs(['run', 'analyze', '--bogusflag', 'in this task']),
		undefined,
	);
});

test('accepts review targets and resume session identifiers', t => {
	t.is(validateCliArgs(['review', 'main']), undefined);
	t.is(validateCliArgs(['--resume', 'last']), undefined);
	t.is(validateCliArgs(['--save-session', 'run', 'first step']), undefined);
	t.is(validateCliArgs(['--resume', 'last', 'run', 'next step']), undefined);
});

test('parseSwarmArgs reads the goal and its options', t => {
	t.deepEqual(parseSwarmArgs(['swarm', 'add tests']), {
		config: {
			prompt: 'add tests',
			workers: 4,
			swarmMode: 'review',
			timeoutMs: 1_800_000,
		},
		trustDirectory: false,
	});
	t.deepEqual(
		parseSwarmArgs([
			'swarm',
			'--workers=3',
			'--swarm-mode',
			'apply',
			'--model',
			'swarm',
			'--timeout',
			'5',
			'--trust-directory',
			'add',
			'tests',
		]),
		{
			config: {
				prompt: 'add tests',
				workers: 3,
				swarmMode: 'apply',
				timeoutMs: 300_000,
			},
			trustDirectory: true,
		},
	);
});

test('parseSwarmArgs rejects bad input', t => {
	const error = (...args: string[]) => {
		const result = parseSwarmArgs(['swarm', ...args]);
		return 'error' in result ? result.error : '';
	};
	t.regex(error(), /^Usage: nanocoder swarm/);
	t.regex(error('   '), /^Usage: nanocoder swarm/);
	for (const value of ['0', '11', '2.5', 'many', '-1']) {
		t.regex(error('--workers', value, 'x'), /Invalid --workers value/, value);
	}
	t.regex(error('x', '--workers'), /Invalid --workers value/);
	t.regex(error('--swarm-mode', 'now', 'x'), /Invalid --swarm-mode value/);
	t.regex(error('--timeout', '0', 'x'), /Invalid --timeout value/);
	t.regex(error('--mode', 'yolo', 'x'), /--mode/);
	t.regex(error('--worker', '2', 'x'), /--worker/);
});

test('validateCliArgs checks swarm options', t => {
	t.is(
		validateCliArgs(['swarm', '--workers', '3', '--swarm-mode', 'apply', 'task']),
		undefined,
	);
	t.regex(validateCliArgs(['swarm']) ?? '', /^Usage: nanocoder swarm/);
});

test('review rejects unknown options instead of calling them extra targets', t => {
	t.is(
		validateCliArgs(['review', '--bogus', 'main']),
		'Unknown option "--bogus". Run "nanocoder --help" to see available options.',
	);
	t.is(
		validateCliArgs(['review', 'main', '--mdoe', 'plan']),
		'Unknown option "--mdoe". Did you mean "--mode"?',
	);
	// `--resume` is a top-level flag, not a `run`/`review` flag: the scan and
	// review-cli's positional parser must agree, so it is reported here rather
	// than becoming an "extra argument".
	t.is(
		validateCliArgs(['review', '--resume', 'last', 'main']),
		'Unknown option "--resume". Run "nanocoder --help" to see available options.',
	);
	t.is(validateCliArgs(['review', 'main', '--json']), undefined);
});

test('init rejects unknown and unsupported options, accepting its own', t => {
	t.is(
		validateInitArgs(['init', '--bogus', '--preset', 'rust']),
		'Unknown option "--bogus". Run "nanocoder init --help" to see available options.',
	);
	// Global flags are not honoured by `init`, so accepting them would ignore
	// them silently — the same symptom as an unknown option.
	t.is(
		validateInitArgs(['init', '--provider', 'ollama', '--preset', 'rust']),
		'Unknown option "--provider". Run "nanocoder init --help" to see available options.',
	);
	t.is(
		validateInitArgs(['init', '--json']),
		'Unknown option "--json". Run "nanocoder init --help" to see available options.',
	);
	t.is(
		validateInitArgs(['init', '--presett', 'rust']),
		'Unknown option "--presett". Did you mean "--preset"?',
	);
	t.is(
		validateInitArgs(['init', '--preset', 'rust', '--force', '--lean']),
		undefined,
	);
	t.is(validateInitArgs(['init', '--help']), undefined);
});

test('a negative number is only an option value for the numeric flags', t => {
	t.is(validateCliArgs(['--context-max', '-5', 'run', 'do a task']), undefined);
	t.is(validateCliArgs(['--vscode-port', '-1', 'run', 'do a task']), undefined);
	// Free-form values keep the stricter unknown-option detection.
	t.is(
		validateCliArgs(['--provider', '-5', 'run', 'do a task']),
		'Unknown option "-5". Did you mean "-c"?',
	);
	t.is(
		validateCliArgs(['--model', '-5', 'run', 'do a task']),
		'Unknown option "-5". Did you mean "-c"?',
	);
});

test('an explicitly empty option value is consumed, not read as a command', t => {
	t.is(validateCliArgs(['--vscode-port', '', 'run', 'hello']), undefined);
	t.is(validateCliArgs(['--mode', '', 'run', 'hello']), undefined);
});

test('suggests the login subcommand for codex and copilot', t => {
	t.is(
		validateCliArgs(['codex', 'logn']),
		'Unknown codex subcommand "logn". Did you mean "login"?',
	);
});

test('worktree accepts global options after the PR number', t => {
	t.is(validateCliArgs(['worktree', '42']), undefined);
	t.is(
		validateCliArgs(['worktree', '42', '--provider', 'ollama', '--mode', 'plan']),
		undefined,
	);
	t.is(validateCliArgs(['worktree', '42', '--model=llama3.1']), undefined);
	t.deepEqual(
		parseWorktreeArgs(['worktree', '42', '--provider', 'GitHub Copilot']),
		{positionals: ['42']},
	);
});

test('worktree rejects unknown options and extra positionals', t => {
	t.is(
		validateCliArgs(['worktree', '42', '--mdoe', 'plan']),
		'Unknown option "--mdoe". Did you mean "--mode"?',
	);
	t.regex(
		validateCliArgs(['worktree', '42', '43']) ?? '',
		/^Usage: nanocoder worktree <PR-number>/,
	);
	t.regex(
		validateCliArgs(['worktree', '--provider', 'ollama']) ?? '',
		/^Usage: nanocoder worktree <PR-number>/,
	);
});

test('a command typed after an option says to put it first', t => {
	t.is(
		validateCliArgs(['--trust-directory', 'daemon', 'start']),
		'Put "daemon" first: nanocoder daemon start --trust-directory',
	);
	t.is(
		validateCliArgs(['--provider', 'ollama', 'worktree', '42']),
		'Put "worktree" first: nanocoder worktree 42 --provider ollama',
	);
});

test('never suggests the command the user already typed', t => {
	for (const args of [
		['--trust-directory', 'daemon', 'start'],
		['--json', 'verify', '--pr', '1'],
		['--plain', 'review', 'main'],
	]) {
		const error = validateCliArgs(args) ?? '';
		t.notRegex(error, /Did you mean/);
		t.true(error.startsWith(`Put "${args[1]}" first`), error);
	}
});

test('suggests the option when one is typed without its dashes', t => {
	t.is(
		validateCliArgs(['acp']),
		'Unknown command "acp". Did you mean "--acp"?',
	);
	t.is(
		validateCliArgs(['vscode', '--vscode-port', '5000']),
		'Unknown command "vscode". Did you mean "--vscode"?',
	);
	t.is(
		validateCliArgs(['provider']),
		'Unknown command "provider". Did you mean "--provider"?',
	);
});

test('suggests verify for a misspelled verify command', t => {
	t.is(
		validateCliArgs(['verfy', '--pr', '1']),
		'Unknown command "verfy". Did you mean "verify"?',
	);
});

test('mcp serve accepts provider, model, mode and trust options', t => {
	t.deepEqual(
		parseMcpServeArgs([
			'--provider',
			'GitHub Copilot',
			'--model=qwen2.5:7b',
			'--mode',
			'plan',
			'--trust-directory',
		]),
		{
			options: {
				provider: 'GitHub Copilot',
				model: 'qwen2.5:7b',
				mode: 'plan',
				trustDirectory: true,
			},
		},
	);
	t.deepEqual(parseMcpServeArgs([]), {
		options: {trustDirectory: false},
	});
	t.deepEqual(parseMcpServeArgs(['--provider', 'run']), {
		options: {provider: 'run', trustDirectory: false},
	});
	t.is(validateCliArgs(['mcp', 'serve', '--mode', 'plan']), undefined);
	t.is(
		validateCliArgs(['mcp', 'serve', '--provider', 'ollama', '--model', 'qwen3']),
		undefined,
	);
});

test('mcp serve rejects unsupported arguments and invalid modes', t => {
	t.is(
		validateCliArgs(['mcp', 'serve', '--mod', 'plan']),
		'Unknown option "--mod". Did you mean "--mode"?',
	);
	t.is(
		validateCliArgs(['mcp', 'serve', '--mode', 'fast']),
		'Invalid --mode value: "fast". Must be one of: normal, auto-accept, yolo, plan, architect',
	);
	t.is(
		validateCliArgs(['mcp', 'serve', '--provider']),
		'--provider requires a value.',
	);
	t.is(
		validateCliArgs(['mcp', 'serve', 'extra']),
		MCP_SERVER_CLI_USAGE,
	);
	t.is(
		validateCliArgs(['mcp', 'serbe']),
		'Unknown mcp subcommand "serbe". Did you mean "serve"?',
	);
});
