import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'ava';

// Run the real CLI, replacing only runtime boundaries. In particular, argument
// extraction, validation, context parsing and prompt filtering are not mocked.
const runtimeModules = {
	'@/models/index': `export function setSessionContextLimit(value) {
		globalThis.cliTestContextLimit = value;
	}`,
	'@/acp/acp-server': `export async function runAcpServer(options) {
		console.log(JSON.stringify({acpOptions: options}));
		process.exit(0);
	}`,
	'@/utils/perf-buffer': 'export function installPerfBufferGuard() {}',
	// Every export cli.tsx pulls from this module must be stubbed here: the
	// loader short-circuits the whole specifier, so a missing name surfaces as
	// "<name> is not a function" at run time rather than an import error.
	'@/config/preferences': `export function loadPreferences() { return {}; }
		export function savePreferences() { return true; }
		export function loadGlobalOnlyPreferences() { return {}; }
		export function saveGlobalOnlyPreferences() { return true; }
		export function getAlternateScreen() { return false; }
		export function getMouseReporting() { return false; }
		export function getKittyKeyboardMode() { return 'auto'; }
		export function getMaxFps() { return process.env.CLI_TEST_MAX_FPS ? Number(process.env.CLI_TEST_MAX_FPS) : 30; }`,
	'@/app/render-tui': `import {getCliDirectories} from '@/services/working-directories';
	export function renderTui(props, options) {
		props.additionalDirectories = getCliDirectories();
		console.log(JSON.stringify({...props, contextLimit: globalThis.cliTestContextLimit, inkOptions: options}));
		process.exit(0);
	}`,
};
const loader = `const modules = ${JSON.stringify(runtimeModules)};
export function resolve(specifier, context, nextResolve) {
	if (Object.hasOwn(modules, specifier)) {
		return {url: 'data:text/javascript,' + encodeURIComponent(modules[specifier]), shortCircuit: true};
	}
	return nextResolve(specifier, context);
}`;
const loaderUrl = `data:text/javascript,${encodeURIComponent(
	`import {register} from 'node:module'; register(${JSON.stringify(
		`data:text/javascript,${encodeURIComponent(loader)}`,
	)});`,
)}`;
const cliPath = fileURLToPath(new URL('./cli.tsx', import.meta.url));


function runCli(args: string[], extraEnv: Record<string, string> = {}) {
	return spawnSync(
		process.execPath,
		[
			'--import=tsx',
			'--import',
			loaderUrl,
			cliPath,
			'--no-plain',
			'--no-alt-screen',
			...args,
		],
		{
			encoding: 'utf8',
			timeout: 15_000,
			env: {
				...process.env,
				NODE_DISABLE_COMPILE_CACHE: '1',
				TSX_DISABLE_CACHE: '1',
				...extraEnv,
			},
		},
	);
}

const flags = [
	{
		flag: '--model',
		value: 'qwen2.5:7b',
		property: 'cliModel',
		expected: 'qwen2.5:7b',
	},
	{
		flag: '--provider',
		value: 'ollama',
		property: 'cliProvider',
		expected: 'ollama',
	},
	{
		flag: '--vscode-port',
		value: '3000',
		property: 'vscodePort',
		expected: 3000,
	},
	{
		flag: '--context-max',
		value: '128k',
		property: 'contextLimit',
		expected: 128000,
	},
] as const;

for (const {flag, value, property, expected} of flags) {
	for (const fused of [false, true]) {
		for (const beforeRun of [false, true]) {
			test(`${flag}: ${fused ? 'fused' : 'separate'} ${beforeRun ? 'before' : 'after'} run`, t => {
				const option = fused ? [`${flag}=${value}`] : [flag, value];
				const args = beforeRun
					? [...option, 'run', 'analyze', 'code']
					: ['run', 'analyze', ...option, 'code'];
				const result = runCli(args);
				t.is(result.status, 0, result.stderr);
				const props = JSON.parse(result.stdout);
				t.is(props[property], expected);
				t.is(props.nonInteractivePrompt, 'analyze code');
			});
		}

	}

	test(`${flag}: similarly prefixed unknown flag stays in prompt`, t => {
		const unknown = `${flag}-extra=${value}`;
		const result = runCli(['run', 'analyze', unknown, 'code']);
		t.is(result.status, 0, result.stderr);
		const props = JSON.parse(result.stdout);
		t.is(props[property], undefined);
		t.is(props.nonInteractivePrompt, `analyze ${unknown} code`);
	});

	test(`${flag}: first occurrence wins across both forms`, t => {
		for (const firstFused of [false, true]) {
			for (const secondFused of [false, true]) {
				const first = firstFused ? [`${flag}=${value}`] : [flag, value];
				const second = secondFused ? [`${flag}=invalid!`] : [flag, 'invalid!'];
				const result = runCli([...first, 'run', 'analyze', ...second, 'code']);
				t.is(result.status, 0, result.stderr);
				const props = JSON.parse(result.stdout);
				t.is(props[property], expected);
				t.is(props.nonInteractivePrompt, 'analyze code');
			}
		}
	});
}

const nonPortFlags = flags.filter(({flag}) => flag !== '--vscode-port');

test('missing and empty values of non-port flags retain unset behavior', t => {
	for (const {flag, property} of nonPortFlags) {
		for (const option of [[flag], [flag, ''], [`${flag}=`]]) {
			const result = runCli(['run', 'analyze code', ...option]);
			t.is(result.status, 0, result.stderr);
			const props = JSON.parse(result.stdout);
			t.is(props[property], undefined);
			t.is(props.nonInteractivePrompt, 'analyze code');
		}
	}
});

test('--vscode-port ignores missing and empty values inside the prompt', t => {
	for (const option of [
		['--vscode-port'],
		['--vscode-port', ''],
		['--vscode-port='],
	]) {
		const result = runCli(['run', 'analyze code', ...option]);
		t.is(result.status, 0, option.join(' '));
		t.true(result.stderr.includes('--vscode-port'), result.stderr);
	}

	// The shared scan runs before `run` too: an empty argument there is this
	// flag's value, not an unknown command, and stays a hard error.
	const beforeRun = runCli(['--vscode-port', '', 'run', 'hello']);
	t.is(beforeRun.status, 1, beforeRun.stderr);
	t.true(
		beforeRun.stderr.includes('--vscode-port requires a value'),
		beforeRun.stderr,
	);
});

test('--vscode-port rejects a negative value given before run', t => {
	const result = runCli(['--vscode-port', '-1', 'run', 'hello']);
	t.is(result.status, 1);
	t.true(
		result.stderr.includes('Invalid --vscode-port value: "-1"'),
		result.stderr,
	);
});

test('a negative number is not accepted as the value of --provider', t => {
	const result = runCli(['--provider', '-5', 'run', 'hello']);
	t.is(result.status, 1);
	t.true(result.stderr.includes('Unknown option "-5"'), result.stderr);
});

test('--context-max: malformed value is rejected with accepted syntax', t => {
	const result = runCli(['run', 'analyze', '--context-max', '1.5x']);
	t.not(result.status, 0);
	t.regex(result.stderr, /8192, 128k, or 1m/);
});

test('--context-max: m suffix is accepted', t => {
	const result = runCli(['run', 'analyze', '--context-max', '1m']);
	t.is(result.status, 0, result.stderr);
	const props = JSON.parse(result.stdout);
	t.is(props.contextLimit, 1000000);
});

test('fused values preserve additional equals signs for existing validation', t => {
	for (const flag of ['--model', '--provider', '--context-max']) {
		const result = runCli(['run', 'hello', `${flag}=123=extra`]);
		t.is(result.status, 1);
		t.true(
			result.stderr.includes(`Invalid ${flag} value: "123=extra"`),
			result.stderr,
		);
	}
	// Port parsing is strict: the numeric prefix is not silently accepted,
	// but inside the prompt the pair is a mention and the run goes ahead.
	const result = runCli(['run', 'hello', '--vscode-port=3000=extra', 'world']);
	t.is(result.status, 0);
	t.true(
		result.stderr.includes('Invalid --vscode-port value: "3000=extra"'),
		result.stderr,
	);
});

test('--vscode-port ignores non-numeric and out-of-range values inside the prompt', t => {
	for (const value of ['abc', '99999', '8080abc', '0', '-1']) {
		const result = runCli(['run', 'hello', `--vscode-port=${value}`]);
		t.is(result.status, 0, value);
		t.true(
			result.stderr.includes(`Invalid --vscode-port value: "${value}"`),
			result.stderr,
		);
	}

	const beforeRun = runCli(['--vscode-port=abc', 'run', 'hello']);
	t.is(beforeRun.status, 1, beforeRun.stderr);
	t.true(
		beforeRun.stderr.includes('Invalid --vscode-port value: "abc"'),
		beforeRun.stderr,
	);
});

test('all four fused flags are removed without consuming prompt words', t => {
	const result = runCli([
		'run',
		'analyze',
		...flags.map(({flag, value}) => `${flag}=${value}`),
		'code',
	]);
	t.is(result.status, 0, result.stderr);
	const props = JSON.parse(result.stdout);
	for (const {property, expected} of flags) t.is(props[property], expected);
	t.is(props.nonInteractivePrompt, 'analyze code');
});

test('--provider accepts names with spaces, dots and slashes', t => {
	for (const name of ['GitHub Copilot', 'llama.cpp server', 'ChatGPT / Codex']) {
		const result = runCli(['--provider', name, 'run', 'hello']);
		t.is(result.status, 0, result.stderr);
		t.is(JSON.parse(result.stdout).cliProvider, name);
	}
});

test('--provider still rejects shell punctuation', t => {
	const result = runCli(['--provider', 'a;rm -rf', 'run', 'hello']);
	t.is(result.status, 1);
	t.true(result.stderr.includes('Invalid --provider value'), result.stderr);
});

test('--model accepts @ and + in model ids', t => {
	const result = runCli(['--model', 'org/model@2024+beta', 'run', 'hello']);
	t.is(result.status, 0, result.stderr);
	t.is(JSON.parse(result.stdout).cliModel, 'org/model@2024+beta');
});

test('--mode with no value is rejected', t => {
	for (const args of [
		['run', 'hello', '--mode'],
		['--mode', '--plain', 'run', 'hello'],
	]) {
		const result = runCli(args);
		t.is(result.status, 1);
		t.true(result.stderr.includes('--mode requires a value'), result.stderr);
	}
});

test('run with no prompt is a usage error', t => {
	for (const args of [['run'], ['run', '--trust-directory'], ['run', '   ']]) {
		const result = runCli(args);
		t.is(result.status, 1);
		t.true(result.stderr.includes('needs a prompt'), result.stderr);
	}
});

test('--json cannot be combined with --no-plain', t => {
	// runCli always passes --no-plain; --json needs the plain shell.
	const result = runCli(['--json', 'run', 'hello']);
	t.is(result.status, 1);
	t.true(result.stderr.includes('cannot be combined with --no-plain'), result.stderr);
});

test('--json-schema validates its value before rejecting --no-plain', t => {
	const missing = runCli(['--json-schema', 'run', 'hello']);
	t.is(missing.status, 1);
	t.true(missing.stderr.includes('--json-schema requires a schema file path'));

	const badInline = runCli(['--json-schema={"type":', 'run', 'hello']);
	t.is(badInline.status, 1);
	t.true(badInline.stderr.includes('Could not parse --json-schema inline JSON'));

	const badSchema = runCli(['--json-schema={"type":"strin"}', 'run', 'hello']);
	t.is(badSchema.status, 1);
	t.true(badSchema.stderr.includes('Invalid --json-schema'));

	const valid = runCli(['--json-schema={"type":"object"}', 'run', 'hello']);
	t.is(valid.status, 1);
	t.true(valid.stderr.includes('--json-schema needs the plain shell'));
});

test('Ink render receives default maxFps of 30 when unconfigured', t => {
	const result = runCli(['run', 'hello']);
	t.is(result.status, 0, result.stderr);
	const output = JSON.parse(result.stdout);
	t.is(output.inkOptions?.maxFps, 30);
});

test('Ink render receives configured maxFps in render options', t => {
	const result = runCli(['run', 'hello'], {CLI_TEST_MAX_FPS: '15'});
	t.is(result.status, 0, result.stderr);
	const output = JSON.parse(result.stdout);
	t.is(output.inkOptions?.maxFps, 15);
});

test('a prompt that only mentions --vscode-port does not abort', t => {
	// https://github.com/Nano-Collective/nanocoder/issues/2308 — the flag
	// extraction used to scan the whole argv, so prompt words that mentioned
	// the option aborted the run on value validation.
	for (const args of [
		['run', 'explain', 'the', '--vscode-port', 'option'],
		['run', 'fix it', '--vscode-port', 'abc'],
	]) {
		const result = runCli(args);
		t.is(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
		t.true(result.stderr.includes('--vscode-port'), result.stderr);
		t.is(JSON.parse(result.stdout).vscodePort, undefined);
	}
});

test('--acp inside the run prompt stays prompt text', t => {
	const result = runCli(['run', 'explain', '--acp', 'usage']);
	t.is(result.status, 0, result.stderr);
	const props = JSON.parse(result.stdout);
	t.is(props.acpOptions, undefined);
	t.is(props.nonInteractivePrompt, 'explain --acp usage');
});

test('--acp hands --mode to the ACP server as the starting mode', t => {
	for (const option of [['--mode', 'normal'], ['--mode=normal']]) {
		const result = runCli(['--acp', ...option]);
		t.is(result.status, 0, result.stderr);
		t.is(JSON.parse(result.stdout).acpOptions.mode, 'normal');
	}
});

test('--acp without --mode leaves the starting mode unset', t => {
	const result = runCli(['--acp']);
	t.is(result.status, 0, result.stderr);
	t.is(JSON.parse(result.stdout).acpOptions.mode, undefined);
});

test('-v, --version, -h and --help inside the run prompt stay prompt text', t => {
	// https://github.com/Nano-Collective/nanocoder/issues/2315 — the version and
	// help fast paths used to scan the whole argv, so `run go test -v` printed
	// the version and exited 0 without running the prompt.
	for (const [args, prompt] of [
		[['run', 'go', 'test', '-v'], 'go test -v'],
		[['run', 'node', '--version'], 'node --version'],
		[['run', 'grep', '-h', 'foo'], 'grep -h foo'],
		[['run', 'explain', '--help', 'output'], 'explain --help output'],
	] as const) {
		const result = runCli([...args]);
		t.is(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
		const props = JSON.parse(result.stdout);
		t.is(props.nonInteractivePrompt, prompt);
	}
});

test('-v and -h before run still print the version and the help', t => {
	const version = runCli(['-v', 'run', 'hello']);
	t.is(version.status, 0, version.stderr);
	t.regex(version.stdout.trim(), /^[0-9]+[.][0-9]+[.][0-9]+/);

	const help = runCli(['--help', 'run', 'hello']);
	t.is(help.status, 0, help.stderr);
	t.true(help.stdout.includes('Usage: nanocoder'), help.stdout);
});

test('run --help or run -h with nothing else still prints the help', t => {
	// Only the lone flag: `run explain --help output` above is a prompt.
	for (const flag of ['--help', '-h']) {
		const result = runCli(['run', flag]);
		t.is(result.status, 0, `run ${flag}: ${result.stderr}`);
		t.true(result.stdout.includes('Usage: nanocoder'), result.stdout);
	}
});

for (const beforeRun of [true, false]) {
	test(`additional directory flags reach startup ${beforeRun ? 'before' : 'after'} run`, t => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), 'nano-cli-directories-')));
		t.teardown(() => rmSync(root, {recursive: true, force: true}));
		const options = ['--add-dir', root, `--add-dir-ro=${root}`];
		const result = runCli(beforeRun ? [...options, 'run', 'inspect files'] : ['run', 'inspect files', ...options]);
		t.is(result.status, 0, result.stderr);
		const props = JSON.parse(result.stdout);
		t.is(props.nonInteractivePrompt, 'inspect files');
		t.deepEqual(props.additionalDirectories, [{path: root, mode: 'read-write'}, {path: root, mode: 'read-only'}]);
	});
}
