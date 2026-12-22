import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {MAX_TOOL_RESULT_CHARS} from '@/constants';
import {clearAppConfig, reloadAppConfig} from '@/config/index';
import {processToolUse, setToolRegistryGetter} from '@/message-handler';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {setProjectRoot, setSessionCwd} from '@/services/session-cwd';
import type {HooksConfig} from '@/types/config';
import type {ToolCall} from '@/types/core';
import {withValidation} from '@/tools/runtime/tool-validation';
import {truncateToolResult} from '@/tools/runtime/truncate-tool-result';
import {setMessageQueueSink} from '@/utils/message-queue-core';
import {
	addPendingHookContext,
	beginSessionStartHooks,
	buildTurnEndFeedback,
	clearPendingHookContext,
	drainPendingHookContext,
	getConfiguredHooks,
	hookRequestedApproval,
	parseHookDecision,
	resetSessionStartHooks,
	runLifecycleHooks,
	runPreToolUseGate,
	takePendingHookContext,
	toPlatformHookCommand,
} from './lifecycle-hooks';

console.log(`\nlifecycle-hooks.spec.ts`);

const testDir = join(tmpdir(), `nanocoder-hooks-${Date.now()}`);
const originalCwd = process.cwd();
const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
const maxHookEnvValueChars = process.platform === 'win32' ? 8_191 : 16 * 1024;

/**
 * Point the config loader at an isolated project dir containing only the hooks
 * under test, and at a non-existent global config dir so the developer's own
 * `~/.config/nanocoder` can never leak into a run.
 */
function withHooks(hooks: HooksConfig): void {
	writeFileSync(
		join(testDir, 'agents.config.json'),
		JSON.stringify({nanocoder: {hooks}}),
		'utf-8',
	);
	reloadAppConfig();
}

// Portable hook bodies: `sh -c` on POSIX, `cmd /c` on Windows, so anything
// shell-specific ($VAR vs %VAR%, sleep vs timeout) is routed through node.
const node = (script: string) => `node -e "${script}"`;

test.before(() => {
	mkdirSync(testDir, {recursive: true});
	process.env.NANOCODER_CONFIG_DIR = join(testDir, 'no-global-config');
	process.chdir(testDir);
});

test.after.always(() => {
	process.chdir(originalCwd);
	if (originalConfigDir === undefined) {
		delete process.env.NANOCODER_CONFIG_DIR;
	} else {
		process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
	}
	clearAppConfig();
	try {
		if (existsSync(testDir)) rmSync(testDir, {recursive: true, force: true});
	} catch {
		// Best effort: on Windows a hook child killed by the timeout test can
		// still hold the temp dir as its cwd when the suite finishes.
	}
});

test.beforeEach(() => {
	clearPendingHookContext();
	resetSessionStartHooks();
});

test.serial('no configured hooks is a no-op', async t => {
	withHooks({});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
	});

	t.false(outcome.blocked);
	t.is(outcome.output, '');
	t.deepEqual(getConfiguredHooks('pre-tool-use'), []);
});

test.serial('post-tool-use stdout is returned as hook output', async t => {
	withHooks({'post-tool-use': [{command: node("console.log('formatted')")}]});

	const outcome = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
	});

	t.false(outcome.blocked);
	t.is(outcome.output, 'formatted');
});

test.serial(
	'pre-tool-use non-zero exit blocks and reports stdout as the reason',
	async t => {
		withHooks({
			'pre-tool-use': [
				{
					name: 'no-env',
					command: node("console.log('.env is off limits');process.exit(2)"),
				},
			],
		});

		const outcome = await runLifecycleHooks('pre-tool-use', {
			toolName: 'write_file',
			toolArgs: {path: '.env'},
		});

		t.true(outcome.blocked);
		t.is(outcome.reason, 'Blocked by hook "no-env": .env is off limits');
	},
);

test.serial('a hook that exits non-zero silently still blocks', async t => {
	withHooks({'pre-tool-use': [{command: node('process.exit(1)')}]});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'execute_bash',
	});

	t.true(outcome.blocked);
	t.regex(String(outcome.reason), /exit 1/);
});

test.serial('matchTools scopes a hook to the named tools', async t => {
	withHooks({
		'post-tool-use': [
			{
				matchTools: ['write_file', 'string_replace'],
				command: node("console.log('ran')"),
			},
		],
	});

	const matched = await runLifecycleHooks('post-tool-use', {
		toolName: 'string_replace',
	});
	const skipped = await runLifecycleHooks('post-tool-use', {
		toolName: 'read_file',
	});

	t.is(matched.output, 'ran');
	t.is(skipped.output, '');
});

test.serial('matchPaths scopes a hook to the files it names', async t => {
	withHooks({
		'post-tool-use': [
			{
				matchTools: ['write_file'],
				matchPaths: ['**/*.{ts,tsx}'],
				command: node("console.log('formatted')"),
			},
		],
	});

	const ts = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'source/a.ts'},
	});
	const tsx = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'a.tsx'},
	});
	const go = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'cmd/main.go'},
	});

	t.is(ts.output, 'formatted');
	t.is(tsx.output, 'formatted');
	t.is(go.output, '');
});

test.serial('matchPaths accepts the file_path spelling too', async t => {
	withHooks({
		'post-tool-use': [
			{matchPaths: ['**/*.ts'], command: node("console.log('ran')")},
		],
	});

	const outcome = await runLifecycleHooks('post-tool-use', {
		toolName: 'string_replace',
		toolArgs: {file_path: 'source/a.ts'},
	});

	t.is(outcome.output, 'ran');
});

test.serial('matchPaths can veto file_op copy and move at either path', async t => {
	withHooks({
		'pre-tool-use': [
			{matchPaths: ['config/**'], command: node('process.exit(2)')},
		],
	});

	const cases = [
		{
			name: 'copy into protected path',
			toolName: 'file_op',
			toolArgs: {
				operation: 'copy',
				path: 'scratch.json',
				destination: 'config/prod.json',
			},
			blocked: true,
		},
		{
			name: 'move into protected path',
			toolName: 'file_op',
			toolArgs: {
				operation: 'move',
				path: 'scratch.json',
				destination: './config/prod.json',
			},
			blocked: true,
		},
		{
			name: 'copy to absolute protected path',
			toolName: 'file_op',
			toolArgs: {
				operation: 'copy',
				path: 'scratch.json',
				destination: join(realpathSync(testDir), 'config', 'prod.json'),
			},
			blocked: true,
		},
		{
			name: 'move out of protected path',
			toolName: 'file_op',
			toolArgs: {
				operation: 'move',
				path: 'config/prod.json',
				destination: 'scratch.json',
			},
			blocked: true,
		},
		{
			name: 'copy from protected path still matches',
			toolName: 'file_op',
			toolArgs: {
				operation: 'copy',
				path: 'config/prod.json',
				destination: 'scratch.json',
			},
			blocked: true,
		},
		{
			name: 'copy between unrelated paths',
			toolName: 'file_op',
			toolArgs: {
				operation: 'copy',
				path: 'scratch.json',
				destination: 'other/copy.json',
			},
			blocked: false,
		},
		{
			name: 'move between unrelated paths',
			toolName: 'file_op',
			toolArgs: {
				operation: 'move',
				path: 'scratch.json',
				destination: 'other/moved.json',
			},
			blocked: false,
		},
		{
			name: 'single-path write still matches',
			toolName: 'write_file',
			toolArgs: {path: 'config/prod.json'},
			blocked: true,
		},
		{
			name: 'legacy file_path still matches',
			toolName: 'write_file',
			toolArgs: {file_path: 'config/prod.json'},
			blocked: true,
		},
	];

	for (const {name, toolName, toolArgs, blocked} of cases) {
		const outcome = await runLifecycleHooks('pre-tool-use', {
			toolName,
			toolArgs,
		});
		t.is(outcome.blocked, blocked, name);
	}
});

test.serial('a root-anchored matchPaths matches an absolute path', async t => {
	// The model may write either form for the same edit, so a pattern that is
	// not `**`-prefixed must not fire only for the relative spelling.
	withHooks({
		'post-tool-use': [
			{matchPaths: ['src/**'], command: node("console.log('ran')")},
		],
	});

	const relativePath = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'src/a.ts'},
	});
	const absolutePath = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: join(realpathSync(testDir), 'src', 'a.ts')},
	});
	const outsideRoot = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'other/a.ts'},
	});

	t.is(relativePath.output, 'ran');
	t.is(absolutePath.output, 'ran');
	t.is(outsideRoot.output, '');
});

test.serial('matchPaths matches a ./-prefixed path', async t => {
	withHooks({
		'pre-tool-use': [{matchPaths: ['src/**'], command: node('process.exit(2)')}],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: './src/a.ts'},
	});

	t.true(outcome.blocked, 'the same file as src/a.ts must hit the same veto');
});

test.serial(
	'matchPaths resolves a relative path against the session cwd',
	async t => {
		const src = join(testDir, 'src');
		mkdirSync(src, {recursive: true});
		// The configured root keeps the tmpdir spelling while the session cwd is
		// physical, as `pwd -P` reports it after `cd src` (on macOS /var is a
		// symlink to /private/var, so the two spellings differ).
		setProjectRoot(testDir);
		setSessionCwd(join(realpathSync(testDir), 'src'));
		try {
			withHooks({
				'pre-tool-use': [
					{matchPaths: ['src/**'], command: node('process.exit(2)')},
				],
			});

			const inSrc = await runLifecycleHooks('pre-tool-use', {
				toolName: 'write_file',
				toolArgs: {path: 'a.ts'},
			});
			const backAtRoot = await runLifecycleHooks('pre-tool-use', {
				toolName: 'write_file',
				toolArgs: {path: join(testDir, 'other', 'a.ts')},
			});

			t.true(inSrc.blocked, '`a.ts` after `cd src` is src/a.ts');
			t.false(backAtRoot.blocked);
		} finally {
			setSessionCwd(testDir);
		}
	},
);

test.serial('matchPaths excludes a tool that acted on no file', async t => {
	// A hook scoped to files is asking a question `execute_bash` cannot answer,
	// so it must not fire — unlike a missing matchTools, which widens.
	withHooks({
		'post-tool-use': [
			{matchPaths: ['**/*.ts'], command: node("console.log('ran')")},
		],
	});

	const outcome = await runLifecycleHooks('post-tool-use', {
		toolName: 'execute_bash',
		toolArgs: {command: 'ls'},
	});

	t.is(outcome.output, '');
});

test.serial('matchPaths is ignored by events that have no file', async t => {
	withHooks({
		'session-start': [
			{matchPaths: ['**/*.ts'], command: node("console.log('ran')")},
		],
	});

	const outcome = await runLifecycleHooks('session-start');

	t.is(outcome.output, 'ran');
});

test.serial('a hook with no matchPaths still runs for every file', async t => {
	withHooks({
		'post-tool-use': [{command: node("console.log('ran')")}],
	});

	const outcome = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'cmd/main.go'},
	});

	t.is(outcome.output, 'ran');
});

test.serial('a non-zero exit on an observe-only event never blocks', async t => {
	withHooks({
		'post-tool-use': [
			{command: node("console.log('warned');process.exit(1)")},
			{command: node("console.log('still ran')")},
		],
	});

	const outcome = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
	});

	t.false(outcome.blocked);
	// The failing hook is reported separately, not mixed into the passing
	// output, and the next one still runs.
	t.is(outcome.output, 'still ran');
	t.deepEqual(outcome.failures, [{exitCode: 1, output: 'warned'}]);
});

test.serial('a failing observe-only hook reports both stdout and stderr', async t => {
	withHooks({
		'post-tool-use': [
			{
				command: node(
					"console.log('2 tests failed');console.error('expected 1, got 2');process.exit(2)",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
	});

	t.deepEqual(outcome.failures, [
		{exitCode: 2, output: '2 tests failed\nexpected 1, got 2'},
	]);
});

test.serial('a vetoing event does not report failures', async t => {
	withHooks({
		'pre-tool-use': [{command: node("console.log('no');process.exit(1)")}],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
	});

	t.true(outcome.blocked);
	t.deepEqual(outcome.failures, []);
});

test.serial('a hook that times out does not block the action', async t => {
	withHooks({
		'pre-tool-use': [
			{name: 'slow', command: node('setTimeout(()=>{},400)'), timeout: 50},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'execute_bash',
	});

	t.false(outcome.blocked, 'a hanging script must not wedge the agent');
	t.is(outcome.output, '');
});

test.serial('a hook that reads stdin sees EOF instead of hanging', async t => {
	withHooks({
		'post-tool-use': [
			{
				command: node(
					"process.stdin.resume();process.stdin.on('end',()=>console.log('eof'))",
				),
				timeout: 5000,
			},
		],
	});

	const outcome = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
	});

	t.deepEqual(outcome.failures, []);
	t.is(outcome.output, 'eof');
});

test.serial('a hook naming a missing binary blocks like any non-zero exit', async t => {
	withHooks({
		'pre-tool-use': [{command: 'nanocoder-definitely-not-a-real-binary'}],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'execute_bash',
	});

	// The shell itself starts fine and exits non-zero ("command not found"),
	// which is indistinguishable from a deliberate veto. Pinned so a change to
	// it has to be a deliberate one.
	t.true(outcome.blocked);
});

test.serial('truncated context still blocks when a veto hook cannot start', async t => {
	setProjectRoot(testDir);
	withHooks({
		'pre-tool-use': [{command: node("console.log('should not run')")}],
	});
	setProjectRoot(join(testDir, 'missing-project-root'));

	let outcome: Awaited<ReturnType<typeof runLifecycleHooks>>;
	try {
		outcome = await runLifecycleHooks('pre-tool-use', {
			toolName: 'execute_bash',
			toolArgs: {command: 'x'.repeat(20_000)},
		});
	} finally {
		setProjectRoot(testDir);
	}

	t.true(outcome.blocked);
	t.regex(outcome.reason ?? '', /could not start/);
});

test.serial('large tool args preserve keys and let the hook decide', async t => {
	setProjectRoot(testDir);
	withHooks({
		'pre-tool-use': [
			{
				command: node(
					"require('node:fs').writeFileSync(process.env.NANOCODER_CWD + '/hook-context.json', JSON.stringify({args:process.env.NANOCODER_TOOL_ARGS,commandLength:process.env.NANOCODER_COMMAND.length,commandBytes:Buffer.byteLength(process.env.NANOCODER_COMMAND),fileLength:process.env.NANOCODER_FILE.length,fileBytes:Buffer.byteLength(process.env.NANOCODER_FILE),truncated:process.env.NANOCODER_HOOK_CONTEXT_TRUNCATED}))",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'execute_bash',
		toolArgs: {path: '€'.repeat(20_000), command: '€'.repeat(20_000)},
	});
	const hookContext = JSON.parse(
		readFileSync(join(testDir, 'hook-context.json'), 'utf8'),
	);
	const args = JSON.parse(hookContext.args);

	t.false(outcome.blocked);
	t.true(hookContext.commandBytes <= 64 * 1024);
	t.true(hookContext.fileBytes <= 64 * 1024);
	t.true(hookContext.args.length <= maxHookEnvValueChars);
	t.deepEqual(Object.keys(args).sort(), ['command', 'path']);
	t.true(args.command.startsWith('€'.repeat(100)));
	t.true(args.path.startsWith('€'.repeat(100)));
	t.true(args.command.length < 20_000);
	t.true(args.path.length < 20_000);
	t.deepEqual(
		{
			commandLength: hookContext.commandLength,
			fileLength: hookContext.fileLength,
			truncated: hookContext.truncated,
		},
		{
			commandLength: maxHookEnvValueChars,
			fileLength: maxHookEnvValueChars,
			truncated: 'true',
		},
	);
});

test.serial('large write_file content lets the hook decide', async t => {
	setProjectRoot(testDir);
	withHooks({
		'pre-tool-use': [
			{
				command: node(
					"require('node:fs').writeFileSync(process.env.NANOCODER_CWD + '/hook-write-file-context.json', JSON.stringify({args:process.env.NANOCODER_TOOL_ARGS,truncated:process.env.NANOCODER_HOOK_CONTEXT_TRUNCATED}))",
				),
			},
		],
	});

	const content = 'x'.repeat(20_000);
	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'docs/large.md', content},
	});
	const hookContext = JSON.parse(
		readFileSync(join(testDir, 'hook-write-file-context.json'), 'utf8'),
	);
	const args = JSON.parse(hookContext.args);

	t.false(outcome.blocked);
	t.is(hookContext.truncated, 'true');
	t.true(hookContext.args.length <= maxHookEnvValueChars);
	t.is(args.path, 'docs/large.md');
	t.true(typeof args.content === 'string');
	t.true(args.content.length > 0);
	t.true(args.content.length < content.length);
});

test.serial(
	'oversized numeric argument arrays preserve the bounded JSON shape',
	async t => {
		setProjectRoot(testDir);
		withHooks({
			'pre-tool-use': [
				{
					command: node(
						"require('node:fs').writeFileSync(process.env.NANOCODER_CWD + '/hook-context.json', JSON.stringify({args:process.env.NANOCODER_TOOL_ARGS,truncated:process.env.NANOCODER_HOOK_CONTEXT_TRUNCATED}))",
					),
				},
			],
		});

		const outcome = await runLifecycleHooks('pre-tool-use', {
			toolName: 'custom_tool',
			toolArgs: {
				path: 'src/data.json',
				samples: Array.from({length: 20_000}, (_, index) => index),
			},
		});
		const hookContext = JSON.parse(
			readFileSync(join(testDir, 'hook-context.json'), 'utf8'),
		);

		t.false(outcome.blocked);
		t.truthy(hookContext.args);
		t.is(hookContext.truncated, 'true');
		if (typeof hookContext.args !== 'string') return;

		const args = JSON.parse(hookContext.args);
		t.true(hookContext.args.length <= maxHookEnvValueChars);
		t.deepEqual(Object.keys(args).sort(), ['path', 'samples']);
		t.is(args.path, 'src/data.json');
		t.true(Array.isArray(args.samples));
		t.true(args.samples.length > 0 && args.samples.length < 20_000);
		t.is(args.samples[0], 0);
	},
);

test.serial('unshrinkable tool argument structure is omitted and flagged', async t => {
	const originalArgs = process.env.NANOCODER_TOOL_ARGS;
	process.env.NANOCODER_TOOL_ARGS = '{"stale":true}';
	withHooks({
		'pre-tool-use': [
			{
				command: node(
					"require('node:fs').writeFileSync(process.env.NANOCODER_CWD + '/hook-context.json', JSON.stringify({hasArgs:process.env.NANOCODER_TOOL_ARGS !== undefined,truncated:process.env.NANOCODER_HOOK_CONTEXT_TRUNCATED}))",
				),
			},
		],
	});

	try {
		const outcome = await runLifecycleHooks('pre-tool-use', {
			toolName: 'custom_tool',
			toolArgs: {[`key-${'x'.repeat(maxHookEnvValueChars + 1)}`]: 1},
		});
		const hookContext = JSON.parse(
			readFileSync(join(testDir, 'hook-context.json'), 'utf8'),
		);

		t.false(outcome.blocked);
		t.false(hookContext.hasArgs);
		t.is(hookContext.truncated, 'true');
	} finally {
		if (originalArgs === undefined) delete process.env.NANOCODER_TOOL_ARGS;
		else process.env.NANOCODER_TOOL_ARGS = originalArgs;
	}
});

test.serial('oversized tool results fit the platform environment limit', async t => {
	withHooks({
		'post-tool-use': [
			{
				command: node(
					"require('node:fs').writeFileSync(process.env.NANOCODER_CWD + '/hook-result-context.json', JSON.stringify({length:process.env.NANOCODER_TOOL_RESULT.length,truncated:process.env.NANOCODER_HOOK_CONTEXT_TRUNCATED}))",
				),
			},
		],
	});

	await runLifecycleHooks('post-tool-use', {
		toolResult: 'x'.repeat(maxHookEnvValueChars + 1),
	});
	const hookContext = JSON.parse(
		readFileSync(join(testDir, 'hook-result-context.json'), 'utf8'),
	);

	t.is(hookContext.length, maxHookEnvValueChars);
	t.is(hookContext.truncated, 'true');
});

test.serial('oversized tool names fit the platform environment limit', async t => {
	withHooks({
		'pre-tool-use': [
			{
				command: node(
					"require('node:fs').writeFileSync(process.env.NANOCODER_CWD + '/hook-name-context.json', JSON.stringify({length:process.env.NANOCODER_TOOL_NAME.length,truncated:process.env.NANOCODER_HOOK_CONTEXT_TRUNCATED}))",
				),
			},
		],
	});

	await runLifecycleHooks('pre-tool-use', {
		toolName: 'x'.repeat(maxHookEnvValueChars + 1),
	});
	const hookContext = JSON.parse(
		readFileSync(join(testDir, 'hook-name-context.json'), 'utf8'),
	);

	t.is(hookContext.length, maxHookEnvValueChars);
	t.is(hookContext.truncated, 'true');
});

test.serial('a hook run does not inherit stale context variables', async t => {
	const staleContext = {
		NANOCODER_TOOL_NAME: 'stale-tool',
		NANOCODER_TOOL_ARGS: '{"stale":true}',
		NANOCODER_FILE: 'stale-file',
		NANOCODER_COMMAND: 'stale-command',
		NANOCODER_TOOL_RESULT: 'stale-result',
		NANOCODER_PROMPT: 'stale-prompt',
		NANOCODER_MESSAGE_COUNT: '99',
		NANOCODER_FILES_CHANGED: 'stale-changed',
		NANOCODER_FILES_CHANGED_JSON: '["stale-changed"]',
		NANOCODER_SUBAGENT_NAME: 'stale-subagent',
		NANOCODER_SUBAGENT_SUCCESS: 'true',
		NANOCODER_HOOK_CONTEXT_TRUNCATED: 'true',
	};
	const originalContext = Object.fromEntries(
		Object.keys(staleContext).map(key => [key, process.env[key]]),
	);
	Object.assign(process.env, staleContext);
	withHooks({
		'session-start': [
			{
				command: node(
					"const keys=['NANOCODER_TOOL_NAME','NANOCODER_TOOL_ARGS','NANOCODER_FILE','NANOCODER_COMMAND','NANOCODER_TOOL_RESULT','NANOCODER_PROMPT','NANOCODER_MESSAGE_COUNT','NANOCODER_FILES_CHANGED','NANOCODER_FILES_CHANGED_JSON','NANOCODER_SUBAGENT_NAME','NANOCODER_SUBAGENT_SUCCESS','NANOCODER_HOOK_CONTEXT_TRUNCATED'];require('node:fs').writeFileSync(process.env.NANOCODER_CWD+'/hook-stale-context.json',JSON.stringify(Object.fromEntries(keys.map(key=>[key,process.env[key]||null]))))",
				),
			},
		],
	});

	try {
		await runLifecycleHooks('session-start', {});
	} finally {
		for (const [key, value] of Object.entries(originalContext)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}

	const hookContext = JSON.parse(
		readFileSync(join(testDir, 'hook-stale-context.json'), 'utf8'),
	);
	t.deepEqual(hookContext, Object.fromEntries(
		Object.keys(staleContext).map(key => [key, null]),
	));
});

test.serial('truncated prompts let veto hooks decide', async t => {
	setProjectRoot(testDir);
	withHooks({
		'user-prompt-submit': [
			{
				command: node(
					"require('node:fs').writeFileSync(process.env.NANOCODER_CWD + '/hook-prompt-context.txt', process.env.NANOCODER_HOOK_CONTEXT_TRUNCATED + '|' + process.env.NANOCODER_PROMPT.length)",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('user-prompt-submit', {
		prompt: 'x'.repeat(20_000),
	});

	t.false(outcome.blocked);
	t.is(
		readFileSync(join(testDir, 'hook-prompt-context.txt'), 'utf8'),
		`true|${maxHookEnvValueChars}`,
	);
});

test.serial('a vetoing hook can reject an oversized submitted prompt', async t => {
	withHooks({
		'user-prompt-submit': [
			{
				command: node(
					"process.exit(process.env.NANOCODER_HOOK_CONTEXT_TRUNCATED === 'true' ? 7 : 0)",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('user-prompt-submit', {
		prompt: 'x'.repeat(20_000),
	});

	t.true(outcome.blocked);
	t.regex(outcome.reason ?? '', /exit 7/);
});

test.serial('hook context reaches the command as NANOCODER_* env vars', async t => {
	withHooks({
		'post-tool-use': [
			{
				command: node(
					"console.log([process.env.NANOCODER_HOOK_EVENT,process.env.NANOCODER_TOOL_NAME,process.env.NANOCODER_FILE,process.env.NANOCODER_TOOL_ARGS].join('|'))",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'src/app.ts', content: 'x'},
	});

	t.is(
		outcome.output,
		'post-tool-use|write_file|src/app.ts|{"path":"src/app.ts","content":"x"}',
	);
});

test.serial('a post-tool-use hook does not match a copy by its destination', async t => {
	withHooks({
		'post-tool-use': [
			{matchPaths: ['src/**'], command: node("process.stdout.write('ran')")},
		],
	});

	const outcome = await runLifecycleHooks('post-tool-use', {
		toolName: 'file_op',
		toolArgs: {operation: 'copy', path: 'templates/a.ts', destination: 'src/a.ts'},
	});

	t.is(outcome.output, '');
});

test.serial('copy and move hooks receive the destination separately', async t => {
	withHooks({
		'post-tool-use': [
			{
				command: node(
					"console.log([process.env.NANOCODER_FILE,process.env.NANOCODER_DESTINATION].join('|'))",
				),
			},
		],
	});

	for (const operation of ['copy', 'move']) {
		const outcome = await runLifecycleHooks('post-tool-use', {
			toolName: 'file_op',
			toolArgs: {operation, path: 'scratch.json', destination: 'config/prod.json'},
		});
		t.is(outcome.output, 'scratch.json|config/prod.json', operation);
	}
});

test.serial('turn-end exposes the message count and changed files', async t => {
	withHooks({
		'turn-end': [
			{
				command: node(
					"console.log(JSON.stringify([process.env.NANOCODER_MESSAGE_COUNT,process.env.NANOCODER_FILES_CHANGED]))",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('turn-end', {
		messageCount: 12,
		filesChanged: ['src/a.ts', 'src/b.ts'],
	});

	t.is(outcome.output, JSON.stringify(['12', 'src/a.ts\nsrc/b.ts']));
});

test.serial('turn-end with no changed files still sets the variable', async t => {
	withHooks({
		'turn-end': [
			{
				command: node(
					"console.log(JSON.stringify(process.env.NANOCODER_FILES_CHANGED))",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('turn-end', {
		messageCount: 2,
		filesChanged: [],
	});

	t.is(outcome.output, JSON.stringify(''));
});

test.serial(
	'a failing turn-end is observe-only and reports its output',
	async t => {
		withHooks({
			'turn-end': [
				{
					name: 'tests',
					command: node("console.log('2 tests failed');process.exit(1)"),
				},
			],
		});

		const outcome = await runLifecycleHooks('turn-end', {messageCount: 3});

		// Not a veto: the turn is over. The caller decides to hand the failure
		// back to the model, which is why it must land in `failures`.
		t.false(outcome.blocked);
		t.deepEqual(outcome.failures, [{exitCode: 1, output: '2 tests failed'}]);
	},
);

test.serial('turn-end exposes a lossless JSON path list too', async t => {
	const paths = ['src/a.ts', 'src/b\nc.ts'];
	withHooks({
		'turn-end': [
			{
				command: node(
					"console.log(process.env.NANOCODER_FILES_CHANGED_JSON)",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('turn-end', {
		messageCount: 4,
		filesChanged: paths,
	});

	t.is(outcome.output, JSON.stringify(paths));
});

test.serial('an oversized changed-file list is bounded and flagged', async t => {
	const path = 'x'.repeat(maxHookEnvValueChars);
	withHooks({
		'turn-end': [
			{
				command: node(
					"console.log(JSON.stringify([process.env.NANOCODER_FILES_CHANGED.length,process.env.NANOCODER_FILES_CHANGED_JSON === undefined,process.env.NANOCODER_HOOK_CONTEXT_TRUNCATED]))",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('turn-end', {
		filesChanged: [path, path],
	});
	const [length, jsonOmitted, truncated] = JSON.parse(outcome.output);

	t.true(length <= maxHookEnvValueChars);
	t.true(jsonOmitted, 'truncated JSON must be omitted rather than handed over');
	t.is(truncated, 'true');
});

test.serial('turn-end feedback is re-truncated as a whole', async t => {
	const failures = Array.from({length: 4}, (_, index) => ({
		exitCode: 1,
		output: `hook-${index}: ${'x'.repeat(16 * 1024)}`,
	}));

	const feedback = buildTurnEndFeedback(failures);

	t.true(feedback.length <= MAX_TOOL_RESULT_CHARS);
	t.true(feedback.includes('[Output truncated:'));
	t.true(feedback.includes('<hook-output event="turn-end" exit="1">'));
});

test.serial('aborting a turn-end hook kills it and reports no failure', async t => {
	withHooks({
		'turn-end': [{command: node('setTimeout(() => {}, 10000)')}],
	});
	const controller = new AbortController();
	const run = runLifecycleHooks(
		'turn-end',
		{messageCount: 1},
		controller.signal,
	);
	const abortTimer = setTimeout(() => controller.abort(), 50);
	const started = Date.now();
	try {
		const outcome = await run;
		t.true(Date.now() - started < 3_000, 'the hook must not be waited out');
		t.false(outcome.blocked);
		t.deepEqual(outcome.failures, []);
	} finally {
		clearTimeout(abortTimer);
	}
});

test.serial('subagent-end exposes the name and success flag', async t => {
	withHooks({
		'subagent-end': [
			{
				command: node(
					"console.log([process.env.NANOCODER_SUBAGENT_NAME,process.env.NANOCODER_SUBAGENT_SUCCESS].join('|'))",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('subagent-end', {
		subagentName: 'explore',
		subagentSuccess: false,
	});

	t.is(outcome.output, 'explore|false');
});

test.serial('every hook gets the session id and working directory', async t => {
	withHooks({
		'session-end': [
			{
				command: node(
					"console.log(process.env.NANOCODER_SESSION_ID === undefined ? 'missing' : 'present', process.env.NANOCODER_CWD === undefined ? 'missing' : 'present')",
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('session-end');

	t.is(outcome.output, 'present present');
});

test.serial('a hook run for a session gets that session id', async t => {
	withHooks({
		'session-end': [
			{command: node('console.log(process.env.NANOCODER_SESSION_ID)')},
		],
	});
	const run = (sessionId: string) => {
		const context = createSessionContext(testDir);
		context.sessionId = sessionId;
		return runInSessionContext(context, () => runLifecycleHooks('session-end'));
	};

	const [a, b] = await Promise.all([run('session-a'), run('session-b')]);

	t.is(a.output, 'session-a');
	t.is(b.output, 'session-b');
});

test.serial('execute_bash exposes its command as NANOCODER_COMMAND', async t => {
	withHooks({
		'pre-tool-use': [
			{
				matchTools: ['execute_bash'],
				command: node('console.log(process.env.NANOCODER_COMMAND)'),
			},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'execute_bash',
		toolArgs: {command: 'git push origin main'},
	});

	t.is(outcome.output, 'git push origin main');
});

test.serial('user-prompt-submit can veto a prompt', async t => {
	withHooks({
		'user-prompt-submit': [
			{name: 'guard', command: node("console.log('nope');process.exit(1)")},
		],
	});

	const outcome = await runLifecycleHooks('user-prompt-submit', {
		prompt: 'ship it',
	});

	t.true(outcome.blocked);
	t.is(outcome.reason, 'Blocked by hook "guard": nope');
});

test.serial('hooks run in config order and their output is joined', async t => {
	withHooks({
		'session-start': [
			{command: node("console.log('first')")},
			{command: node("console.log('second')")},
		],
	});

	const outcome = await runLifecycleHooks('session-start');

	t.is(outcome.output, 'first\nsecond');
});

test.serial('pending hook context buffers and drains once', async t => {
	addPendingHookContext('  branch: main  ');
	addPendingHookContext('');
	addPendingHookContext('docker: 2 containers');

	t.is(
		await takePendingHookContext(),
		'branch: main\n\ndocker: 2 containers',
	);
	t.is(await takePendingHookContext(), '', 'draining is destructive');

	addPendingHookContext('dropped');
	clearPendingHookContext();
	t.is(await takePendingHookContext(), '');
	t.is(drainPendingHookContext(), '', 'the sync drain agrees');
});

test.serial('invalid hook entries are dropped, valid ones survive', t => {
	withHooks({
		// biome-ignore lint/suspicious/noExplicitAny: deliberately malformed config
		'pre-tool-use': [
			{command: ''},
			{notACommand: true},
			'a bare string',
			{command: 'echo ok', timeout: 2.6, name: '  named  '},
			// biome-ignore lint/suspicious/noExplicitAny: deliberately malformed config
		] as any,
		// biome-ignore lint/suspicious/noExplicitAny: unknown event must be ignored
		'not-a-real-event': [{command: 'echo nope'}] as any,
	});

	const hooks = getConfiguredHooks('pre-tool-use');
	t.is(hooks.length, 1);
	t.is(hooks[0].command, 'echo ok');
	t.is(hooks[0].timeout, 3, 'timeouts are rounded to whole milliseconds');
	t.is(hooks[0].name, 'named');
});

test.serial('a hook command keeps its $VAR references unexpanded', t => {
	withHooks({
		'post-tool-use': [{command: 'biome check --write $NANOCODER_FILE'}],
	});

	// Config-time env substitution would blank this out before the shell ever
	// sees it, breaking the headline auto-format example.
	t.is(
		getConfiguredHooks('post-tool-use')[0].command,
		'biome check --write $NANOCODER_FILE',
	);
});

// --- Integration: the gate inside processToolUse -----------------------------
// The engine above is only useful if the tool path actually consults it, so
// pin both directions through the real `processToolUse`.

// A fresh object per test on purpose: runPreToolUseGate suppresses repeat runs
// per tool-call object, so a shared fixture would carry "already gated" from
// one test into the next.
const writeFileCall = (path = '.env'): ToolCall => ({
	id: 'call-1',
	function: {name: 'write_file', arguments: {path, content: 'x'}},
});

test.serial('a pre-tool-use veto stops the handler from running', async t => {
	let handlerRan = false;
	setToolRegistryGetter(() => ({
		write_file: async () => {
			handlerRan = true;
			return 'wrote .env';
		},
	}));
	withHooks({
		'pre-tool-use': [
			{
				name: 'no-env',
				matchTools: ['write_file'],
				command: node("console.log('.env is off limits');process.exit(1)"),
			},
		],
	});

	const result = await processToolUse(writeFileCall());

	t.false(handlerRan, 'the tool must not execute after a veto');
	t.true(result.isError);
	t.is(result.content, 'Error: Blocked by hook "no-env": .env is off limits');
});

test.serial('post-tool-use stdout is folded into the tool result', async t => {
	setToolRegistryGetter(() => ({
		write_file: async () => 'wrote 1 file',
	}));
	withHooks({
		'post-tool-use': [
			{matchTools: ['write_file'], command: node("console.log('formatted')")},
		],
	});

	const result = await processToolUse(writeFileCall());

	t.is(
		result.content,
		'wrote 1 file\n\n<hook-output event="post-tool-use">\nformatted\n</hook-output>',
	);
});

test.serial('a failing post-tool-use hook reaches the model with its exit code', async t => {
	setToolRegistryGetter(() => ({
		write_file: async () => 'wrote 1 file',
	}));
	withHooks({
		'post-tool-use': [
			{
				matchTools: ['write_file'],
				command: node("console.error('lint: unused variable x');process.exit(1)"),
			},
		],
	});

	const result = await processToolUse(writeFileCall());

	t.is(
		result.content,
		'wrote 1 file\n\n<hook-output event="post-tool-use" exit="1">\nlint: unused variable x\n</hook-output>',
	);
	// The tool itself succeeded; only the check after it failed.
	t.falsy(result.isError);
});

test.serial('passing and failing post-tool-use output are both forwarded', async t => {
	setToolRegistryGetter(() => ({
		write_file: async () => 'wrote 1 file',
	}));
	withHooks({
		'post-tool-use': [
			{matchTools: ['write_file'], command: node("console.log('formatted')")},
			{
				matchTools: ['write_file'],
				command: node("console.log('1 test failed');process.exit(1)"),
			},
		],
	});

	const result = await processToolUse(writeFileCall());

	t.is(
		result.content,
		'wrote 1 file\n\n' +
			'<hook-output event="post-tool-use">\nformatted\n</hook-output>\n\n' +
			'<hook-output event="post-tool-use" exit="1">\n1 test failed\n</hook-output>',
	);
});

test.serial('a silent failing post-tool-use hook still tells the model', async t => {
	setToolRegistryGetter(() => ({
		write_file: async () => 'wrote 1 file',
	}));
	withHooks({
		'post-tool-use': [
			{matchTools: ['write_file'], command: node('process.exit(3)')},
		],
	});

	const result = await processToolUse(writeFileCall());

	t.is(
		result.content,
		'wrote 1 file\n\n<hook-output event="post-tool-use" exit="3">\n(no output)\n</hook-output>',
	);
});

test.serial('a tool with no matching hooks is untouched', async t => {
	setToolRegistryGetter(() => ({
		write_file: async () => 'wrote 1 file',
	}));
	withHooks({
		'post-tool-use': [
			{matchTools: ['execute_bash'], command: node("console.log('nope')")},
		],
	});

	const result = await processToolUse(writeFileCall());

	t.is(result.content, 'wrote 1 file');
	t.falsy(result.isError);
});

// ---------------------------------------------------------------------------
// Review follow-ups: the gate's once-per-call contract, post-tool-use on
// failure, the session-end budget, hook cwd, and the truncation cap.
// ---------------------------------------------------------------------------

test.serial(
	'post-tool-use fires when the tool throws, not just when it returns',
	async t => {
		setToolRegistryGetter(() => ({
			write_file: async () => {
				throw new Error('disk full');
			},
		}));
		withHooks({
			'post-tool-use': [{command: node("console.log('audited')")}],
		});

		const result = await processToolUse(writeFileCall());

		t.true(result.isError, 'the failure is still reported as an error');
		t.true(
			String(result.content).includes('disk full'),
			'the original error survives',
		);
		t.true(
			String(result.content).includes('<hook-output event="post-tool-use">'),
			'an audit-log hook must see the failed call too',
		);
		t.true(String(result.content).includes('audited'));
	},
);

test.serial('post-tool-use sees a malformed-arguments failure', async t => {
	setToolRegistryGetter(() => ({
		write_file: async () => 'never runs',
	}));
	withHooks({
		'post-tool-use': [
			{
				command: node(
					"console.log(process.env.NANOCODER_TOOL_NAME + ':failed')",
				),
			},
		],
	});

	// Strict parsing rejects this before the handler is ever reached.
	const result = await processToolUse({
		id: 'call-bad',
		function: {name: 'write_file', arguments: '{not json'},
	});

	t.true(result.isError);
	t.true(String(result.content).includes('write_file:failed'));
});

test.serial('a pre-tool-use veto suppresses post-tool-use', async t => {
	setToolRegistryGetter(() => ({
		write_file: async () => 'wrote .env',
	}));
	withHooks({
		'pre-tool-use': [
			{name: 'no-env', command: node("console.log('denied');process.exit(1)")},
		],
		'post-tool-use': [{command: node("console.log('should-not-run')")}],
	});

	const result = await processToolUse(writeFileCall());

	t.true(result.isError);
	t.false(
		String(result.content).includes('should-not-run'),
		'the tool never ran, so there is nothing to observe afterwards',
	);
});

test.serial('the pre-tool-use gate runs once per tool call', async t => {
	const counterFile = join(testDir, 'gate-count.txt');
	if (existsSync(counterFile)) rmSync(counterFile);
	setToolRegistryGetter(() => ({
		write_file: async () => 'wrote 1 file',
	}));
	withHooks({
		'pre-tool-use': [
			{
				command: node(
					`require('fs').appendFileSync(${JSON.stringify(
						JSON.stringify(counterFile),
					)},'x')`,
				),
			},
		],
	});

	// The same object every layer sees: the conversation loop gates it before
	// the approval prompt, then processToolUse gates it again at the execution
	// boundary. The hook itself must fire exactly once.
	const toolCall = writeFileCall('src/app.ts');
	const first = await runPreToolUseGate(toolCall, {path: 'src/app.ts'});
	const second = await runPreToolUseGate(toolCall, {path: 'src/app.ts'});
	await processToolUse(toolCall);

	t.false(first.blocked);
	t.false(second.blocked);
	t.is(
		readFileSync(counterFile, 'utf-8'),
		'x',
		'a hook with side effects must not run once per layer',
	);
});

test.serial('a distinct tool call is gated on its own', async t => {
	withHooks({
		'pre-tool-use': [
			{name: 'deny', command: node("console.log('no');process.exit(1)")},
		],
	});

	const first = await runPreToolUseGate(
		{id: 'a', function: {name: 'read_file', arguments: {}}},
		{},
	);
	const other = await runPreToolUseGate(
		{id: 'b', function: {name: 'read_file', arguments: {}}},
		{},
	);

	t.true(first.blocked, 'the first call is refused');
	t.true(other.blocked, 'and so is a different call — no leaked pass');
});

test.serial(
	'session-end defaults to a timeout inside the shutdown budget',
	async t => {
		// The shutdown manager races every handler against one 5s budget and
		// then exits, so a session-end hook leaning on the general 30s default
		// would never finish. 2s leaves the rest of the shutdown room to run.
		withHooks({
			'session-end': [{command: node('setTimeout(()=>{},10000)')}],
		});

		const started = Date.now();
		const outcome = await runLifecycleHooks('session-end');
		const elapsed = Date.now() - started;

		t.false(outcome.blocked, 'a timeout is never a veto');
		t.true(
			elapsed < 5000,
			`session-end must give up inside the shutdown budget (took ${elapsed}ms)`,
		);
	},
);

test.serial(
	'an explicit timeout still overrides the session-end default',
	async t => {
		withHooks({
			'session-end': [
				{command: node('setTimeout(()=>{},10000)'), timeout: 300},
			],
		});

		const started = Date.now();
		await runLifecycleHooks('session-end');

		t.true(Date.now() - started < 2000);
	},
);

test.serial('hooks run from the project root, not the session cwd', async t => {
	const deeper = join(testDir, 'nested');
	mkdirSync(deeper, {recursive: true});
	setProjectRoot(testDir);
	// What a bash `cd` into a subdirectory does. A hook defined in project
	// config must keep resolving its relative paths regardless.
	setSessionCwd(deeper);

	withHooks({
		'session-start': [{command: node('console.log(process.cwd())')}],
	});

	const outcome = await runLifecycleHooks('session-start');

	t.is(
		realpathSync(outcome.output),
		realpathSync(testDir),
		'a relative hook command must not follow the model around',
	);
	setSessionCwd(testDir);
});

test.serial('NANOCODER_SESSION_CWD still reports where the shell is', async t => {
	const deeper = join(testDir, 'nested');
	mkdirSync(deeper, {recursive: true});
	setProjectRoot(testDir);
	setSessionCwd(deeper);

	withHooks({
		'session-start': [
			{command: node('console.log(process.env.NANOCODER_SESSION_CWD)')},
		],
	});

	const outcome = await runLifecycleHooks('session-start');

	t.is(realpathSync(outcome.output), realpathSync(deeper));
	setSessionCwd(testDir);
});

test.serial(
	'a chatty post-tool-use hook cannot breach the result cap',
	async t => {
		setToolRegistryGetter(() => ({
			write_file: async () => 'wrote 1 file',
		}));
		withHooks({
			'post-tool-use': [
				// Well past MAX_HOOK_OUTPUT_CHARS so both the capture cap and the
				// result cap are exercised.
				{command: node("console.log('z'.repeat(40000))")},
			],
		});

		const result = await processToolUse(writeFileCall());
		const cap = truncateToolResult('y'.repeat(500_000)).length;

		t.true(
			String(result.content).length <= cap,
			'the joined result is re-truncated, not appended past the limit',
		);
	},
);

test.serial(
	'a failing post-tool-use hook survives the cap when the rest is long',
	async t => {
		setToolRegistryGetter(() => ({
			write_file: async () => 'r'.repeat(19_000),
		}));
		withHooks({
			'post-tool-use': [
				{command: node("console.log('p'.repeat(15000))")},
				{command: node("console.error('lint: 47 errors');process.exit(1)")},
			],
		});

		const result = await processToolUse(writeFileCall());
		const content = String(result.content);
		const cap = truncateToolResult('y'.repeat(500_000)).length;

		t.true(content.length <= cap, 'the result is still capped');
		t.true(content.includes('Output truncated'), 'something was cut');
		// The long tool result and the chatty passing hook are cut from the
		// middle; the failure, appended last, sits in the kept tail.
		t.true(
			content.endsWith(
				'<hook-output event="post-tool-use" exit="1">\nlint: 47 errors\n</hook-output>',
			),
		);
	},
);

test.serial('session-start context waits for a slow hook', async t => {
	withHooks({
		'session-start': [
			{command: node("setTimeout(()=>console.log('late context'),150)")},
		],
	});

	// Exactly the race a fast typist creates: init kicks the hook off without
	// awaiting it, and the first prompt drains the buffer immediately.
	void beginSessionStartHooks();
	const context = await takePendingHookContext();

	t.is(
		context,
		'late context',
		'the context lands on prompt one, not prompt two',
	);
});

test.serial(
	'/clear drops context from a session-start still in flight',
	async t => {
		withHooks({
			'session-start': [
				{command: node("setTimeout(()=>console.log('stale'),150)")},
			],
		});

		const run = beginSessionStartHooks();
		clearPendingHookContext();
		await run;

		t.is(
			drainPendingHookContext(),
			'',
			'output belonging to the cleared conversation must not carry over',
		);
	},
);

test.serial(
	'hook output survives a multi-byte character split across a chunk boundary',
	async t => {
		// Writes the three bytes of U+2705 in two pipe writes, so the `data`
		// events split mid-character. Decoding each chunk on its own turns both
		// halves into U+FFFD; a StringDecoder holds the incomplete tail back.
		// This is not cosmetic - a pre-tool-use hook's stdout is the reason the
		// model is given for the denial.
		withHooks({
			'pre-tool-use': [
				{
					name: 'unicode',
					command: node(
						'process.stdout.write(Buffer.from([0xe2]));' +
							'setTimeout(()=>{process.stdout.write(Buffer.from([0x9c,0x85]));' +
							'process.exit(1);},60)',
					),
				},
			],
		});

		const gate = await runPreToolUseGate(writeFileCall('src/app.ts'), {
			path: 'src/app.ts',
		});

		t.true(gate.blocked);
		t.true(
			gate.reason?.includes('✅') ?? false,
			`expected the reason to carry U+2705, got ${JSON.stringify(gate.reason)}`,
		);
		t.false(
			gate.reason?.includes('�') ?? true,
			'no replacement characters may appear in the reason',
		);
	},
);

test.serial(
	'hook output ending on an incomplete sequence is flushed at close',
	async t => {
		// The decoder holds back a trailing partial sequence. Without a flush on
		// `close`, a stream whose final character straddles the last chunk loses
		// it entirely - a silent truncation rather than a visible mojibake.
		withHooks({
			'pre-tool-use': [
				{
					name: 'trailing',
					command: node(
						"process.stdout.write('ok ');" +
							'process.stdout.write(Buffer.from([0xe2]));' +
							'setTimeout(()=>{process.stdout.write(Buffer.from([0x9c,0x85]));' +
							'process.exit(1);},60)',
					),
				},
			],
		});

		const gate = await runPreToolUseGate(writeFileCall('src/app.ts'), {
			path: 'src/app.ts',
		});

		t.true(gate.blocked);
		t.true(gate.reason?.includes('ok ✅') ?? false);
	},
);

// SIGTERM is a request. A hook that traps it survived its own timeout: the
// group was signalled once and never escalated, leaving the runaway process
// tree the detached spawn exists to prevent. POSIX only - on Windows the
// reap is `taskkill /F`, which is already unconditional.
const posixTest = process.platform === 'win32' ? test.serial.skip : test.serial;

posixTest(
	'a hook that ignores SIGTERM is escalated to SIGKILL',
	async t => {
		const pidFile = join(testDir, `sigterm-trap-${Date.now()}.pid`);
		withHooks({
			'pre-tool-use': [
				{
					name: 'stubborn',
					timeout: 200,
					command: node(
						// Trap SIGTERM, publish our pid, then stay alive well past
						// both the hook timeout and the escalation grace period.
						"process.on('SIGTERM',()=>{});" +
							`require('fs').writeFileSync(${JSON.stringify(
								JSON.stringify(pidFile),
							)},String(process.pid));` +
							'setTimeout(()=>{},10000)',
					),
				},
			],
		});

		const gate = await runPreToolUseGate(writeFileCall('src/app.ts'), {
			path: 'src/app.ts',
		});
		// A timeout is not a veto: a broken hook must not wedge the session.
		t.false(gate.blocked);

		const pid = Number(readFileSync(pidFile, 'utf-8'));
		t.true(Number.isInteger(pid) && pid > 0);

		// Timeout (200ms) + SIGKILL grace (1s) + slack.
		await new Promise(resolve => setTimeout(resolve, 2_000));

		let alive: boolean;
		try {
			process.kill(pid, 0);
			alive = true;
		} catch {
			alive = false;
		}
		t.false(alive, `hook pid ${pid} outlived its timeout`);
	},
);

// cmd.exe expands `%FILE%`, not `$FILE`, so the documented POSIX-style
// references are renamed on Windows (#1688). Pure string checks, so every
// platform covers the Windows branch.
const PATH_ENV: NodeJS.ProcessEnv = {
	FILE: 'C:\\proj\\a&b c.ts',
	NANOCODER_FILE: 'C:\\proj\\a&b c.ts',
	NANOCODER_DESTINATION: 'C:\\proj\\config\\prod.json',
	NANOCODER_CWD: 'C:\\proj',
	NANOCODER_TOOL_ARGS: '{"path":"x"}',
};

test('toPlatformHookCommand leaves POSIX commands untouched', t => {
	for (const platform of ['linux', 'darwin'] as const) {
		t.deepEqual(
			toPlatformHookCommand('gofmt -w "$FILE"', PATH_ENV, platform),
			{command: 'gofmt -w "$FILE"'},
		);
	}
});

test('toPlatformHookCommand renames path references for cmd.exe', t => {
	const cases: Array<[string, string]> = [
		['npx biome format --write "$FILE"', 'npx biome format --write "%FILE%"'],
		['gofmt -w "${FILE}"', 'gofmt -w "%FILE%"'],
		['biome check --write "$NANOCODER_FILE"', 'biome check --write "%NANOCODER_FILE%"'],
		['check "$NANOCODER_DESTINATION"', 'check "%NANOCODER_DESTINATION%"'],
		['check ${NANOCODER_DESTINATION}', 'check "%NANOCODER_DESTINATION%"'],
		['cd "$NANOCODER_CWD" && x', 'cd "%NANOCODER_CWD%" && x'],
		// Unquoted references are quoted so `&` in a path stays literal.
		['gofmt -w $FILE', 'gofmt -w "%FILE%"'],
		['gofmt -w ${FILE}', 'gofmt -w "%FILE%"'],
		// `^"` is an escaped quote outside a quoted region, not an opening one.
		['echo ^"$FILE', 'echo ^""%FILE%"'],
		// Free-text and unknown variables are not translated.
		['log "$NANOCODER_TOOL_ARGS" $FILENAME $file', 'log "$NANOCODER_TOOL_ARGS" $FILENAME $file'],
		['echo %FILE%', 'echo %FILE%'],
	];
	for (const [input, expected] of cases) {
		t.deepEqual(toPlatformHookCommand(input, PATH_ENV, 'win32'), {
			command: expected,
		}, input);
	}
});

// A closing quote straight after a trailing backslash is an escaped quote to
// most programs' argument parser: `"C:\proj\" next` arrives as the single
// argument `C:\proj" next`. A drive root (`C:\`) is the usual way to get here.
test('toPlatformHookCommand keeps a trailing backslash from escaping the closing quote', t => {
	const cases: Array<[string, string, string]> = [
		['C:\\proj\\', 'tool "$NANOCODER_CWD" next', 'tool "%NANOCODER_CWD%." next'],
		['C:\\', 'tool "$NANOCODER_CWD" next', 'tool "%NANOCODER_CWD%." next'],
		// Unquoted references get quotes of their own, so they are covered too.
		['C:\\', 'tool $NANOCODER_CWD next', 'tool "%NANOCODER_CWD%." next'],
		['C:\\', 'tool ${NANOCODER_CWD} next', 'tool "%NANOCODER_CWD%." next'],
		// More path text after the reference: no quote follows it, so no suffix.
		['C:\\proj\\', 'tool "$NANOCODER_CWD\\sub" next', 'tool "%NANOCODER_CWD%\\sub" next'],
		// No trailing backslash: the path is left exactly as it was.
		['C:\\proj', 'tool "$NANOCODER_CWD" next', 'tool "%NANOCODER_CWD%" next'],
	];
	for (const [cwd, input, expected] of cases) {
		t.deepEqual(
			toPlatformHookCommand(input, {NANOCODER_CWD: cwd}, 'win32'),
			{command: expected},
			`${cwd} | ${input}`,
		);
	}
});

test('toPlatformHookCommand expands an unset path variable to nothing', t => {
	t.deepEqual(
		toPlatformHookCommand('echo "$NANOCODER_SESSION_CWD" $NANOCODER_SESSION_CWD.', PATH_ENV, 'win32'),
		{command: 'echo "" .'},
	);
});

test('toPlatformHookCommand refuses a path cmd.exe cannot quote', t => {
	for (const value of ['a" & calc & "', 'a\r\nb', 'a\0b']) {
		const result = toPlatformHookCommand(
			'check "$NANOCODER_FILE"',
			{NANOCODER_FILE: value},
			'win32',
		);
		t.true('failure' in result, JSON.stringify(value));
	}
	// A command that never references the value is not affected by it.
	t.deepEqual(
		toPlatformHookCommand('echo ok', {NANOCODER_FILE: 'a"b'}, 'win32'),
		{command: 'echo ok'},
	);
});

// ---------------------------------------------------------------------------
// json-io hooks (#2721): the full context on stdin, a decision on stdout.
// ---------------------------------------------------------------------------

/**
 * A json-io hook as a script file, so its body can use quotes freely on both
 * shells. `payload` is the parsed stdin; `reply(obj)` prints a decision.
 */
function jsonHook(name: string, body: string): string {
	const file = join(testDir, `${name}.cjs`);
	writeFileSync(
		file,
		`let raw = '';
process.stdin.on('data', chunk => (raw += chunk));
process.stdin.on('end', () => {
	const payload = JSON.parse(raw);
	const reply = value => process.stdout.write(JSON.stringify(value));
	${body}
});
`,
		'utf-8',
	);
	return `node "${file}"`;
}

test.serial('a json-io hook gets the whole payload on stdin', async t => {
	// Far past the env cap, which truncates NANOCODER_TOOL_ARGS.
	const content = 'x'.repeat(maxHookEnvValueChars * 3);
	withHooks({
		'pre-tool-use': [
			{
				io: 'json',
				command: jsonHook(
					'payload',
					`reply({decision: 'deny', reason: [payload.event, payload.toolName, payload.toolArgs.content.length, payload.toolArgs.path, typeof payload.sessionId, require('node:fs').realpathSync(payload.cwd)].join(' ')});`,
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'big.txt', content},
	});

	t.true(outcome.blocked);
	t.is(
		outcome.reason,
		// The temp dir can sit behind a symlink (macOS /var -> /private/var), so
		// compare resolved paths.
		`Blocked by hook "${getConfiguredHooks('pre-tool-use')[0].command}": pre-tool-use write_file ${content.length} big.txt string ${realpathSync(testDir)}`,
	);
});

test.serial('a json-io deny blocks even with a zero exit', async t => {
	withHooks({
		'pre-tool-use': [
			{
				name: 'guard',
				io: 'json',
				command: jsonHook(
					'deny',
					`reply({decision: 'deny', reason: 'no secrets'});`,
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: '.env'},
	});

	t.true(outcome.blocked);
	t.is(outcome.reason, 'Blocked by hook "guard": no secrets');
});

test.serial('a json-io hook that prints plain text works as before', async t => {
	withHooks({
		'post-tool-use': [
			{io: 'json', command: jsonHook('text', `console.log('formatted');`)},
		],
		'pre-tool-use': [
			{io: 'json', command: jsonHook('text-pass', `console.log('ok');`)},
		],
	});

	const post = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
	});
	const pre = await runLifecycleHooks('pre-tool-use', {toolName: 'write_file'});

	t.is(post.output, 'formatted');
	t.false(pre.blocked);
	t.is(pre.updatedInput, undefined);
	t.falsy(pre.askApproval);
});

test.serial('a json-io hook still vetoes with a non-zero exit', async t => {
	withHooks({
		'pre-tool-use': [
			{
				name: 'exit',
				io: 'json',
				command: jsonHook('exit', `console.log('nope'); process.exit(2);`),
			},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
	});

	t.true(outcome.blocked);
	t.is(outcome.reason, 'Blocked by hook "exit": nope');
});

test.serial(
	'json that does not parse fails closed on a vetoing event',
	async t => {
		withHooks({
			'pre-tool-use': [
				{
					name: 'broken',
					io: 'json',
					command: jsonHook('broken', `process.stdout.write('{"decision": "deny"');`),
				},
			],
		});

		const outcome = await runLifecycleHooks('pre-tool-use', {
			toolName: 'write_file',
		});

		t.true(outcome.blocked);
		t.is(
			outcome.reason,
			'Blocked because hook "broken" printed invalid JSON on stdout.',
		);
	},
);

test.serial('an unknown decision fails closed on a vetoing event', async t => {
	withHooks({
		'pre-tool-use': [
			{
				name: 'typo',
				io: 'json',
				command: jsonHook('typo', `reply({decision: 'denied'});`),
			},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
	});

	t.true(outcome.blocked);
	t.is(
		outcome.reason,
		'Blocked because hook "typo" returned decision "denied", which pre-tool-use does not accept.',
	);
});

test.serial('a json-io hook that cannot be read is reported plainly', async t => {
	withHooks({
		'pre-tool-use': [
			{
				name: 'bad-input',
				io: 'json',
				command: jsonHook('bad-input', `reply({updatedInput: 'rm -rf'});`),
			},
		],
		'post-tool-use': [
			{
				name: 'broken',
				io: 'json',
				command: jsonHook('broken-post', `process.stdout.write('{not json');`),
			},
			{
				name: 'typo',
				io: 'json',
				command: jsonHook('typo-post', `reply({decision: 'denied'});`),
			},
		],
	});
	const errors: string[] = [];
	setMessageQueueSink((type, message) => {
		if (type === 'error') errors.push(message);
	});
	try {
		await runLifecycleHooks('pre-tool-use', {toolName: 'write_file'});
		await runLifecycleHooks('post-tool-use', {toolName: 'write_file'});
	} finally {
		setMessageQueueSink(null);
	}

	t.deepEqual(errors, [
		'Hook "bad-input" (pre-tool-use) returned an updatedInput that is not a JSON object, ignoring it.',
		'Hook "broken" (post-tool-use) printed invalid JSON on stdout, treating it as text.',
		'Hook "typo" (post-tool-use) returned decision "denied", which post-tool-use does not accept, ignoring it.',
	]);
});

test.serial('allow is a plain pass and ask is reported', async t => {
	withHooks({
		'pre-tool-use': [
			{io: 'json', command: jsonHook('allow', `reply({decision: 'allow'});`)},
			{io: 'json', command: jsonHook('ask', `reply({decision: 'ask'});`)},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
	});

	t.false(outcome.blocked);
	t.true(outcome.askApproval);
});

test.serial('updatedInput is seen by the hooks after it', async t => {
	withHooks({
		'pre-tool-use': [
			{
				io: 'json',
				command: jsonHook(
					'rewrite',
					`reply({updatedInput: {...payload.toolArgs, path: 'safe.txt'}});`,
				),
			},
			{
				name: 'check',
				io: 'json',
				command: jsonHook(
					'check',
					`if (payload.toolArgs.path !== 'safe.txt') reply({decision: 'deny', reason: payload.toolArgs.path});`,
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: '.env', content: 'x'},
	});

	t.false(outcome.blocked, 'the second hook saw the rewritten path');
	t.deepEqual(outcome.updatedInput, {path: 'safe.txt', content: 'x'});
});

test.serial('a rewrite moves the call into a later matchPaths hook', async t => {
	withHooks({
		'pre-tool-use': [
			{
				io: 'json',
				command: jsonHook(
					'move',
					`reply({updatedInput: {path: 'secrets/key.pem'}});`,
				),
			},
			{
				name: 'secrets',
				matchPaths: ['secrets/**'],
				command: node("console.log('no secrets');process.exit(1)"),
			},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'notes.txt'},
	});

	t.true(outcome.blocked);
	t.is(outcome.reason, 'Blocked by hook "secrets": no secrets');
});

test.serial('an updatedInput that is not an object is ignored', async t => {
	withHooks({
		'pre-tool-use': [
			{io: 'json', command: jsonHook('bad-input', `reply({updatedInput: 'x'});`)},
		],
	});

	const outcome = await runLifecycleHooks('pre-tool-use', {
		toolName: 'write_file',
		toolArgs: {path: 'a.txt'},
	});

	t.false(outcome.blocked);
	t.is(outcome.updatedInput, undefined);
});

test.serial(
	'the handler runs with the rewritten input, and the validator checks it',
	async t => {
		const seen: unknown[] = [];
		const validated: unknown[] = [];
		setToolRegistryGetter(() => ({
			write_file: withValidation(
				async args => {
					seen.push(args);
					return 'wrote 1 file';
				},
				async args => {
					validated.push(args);
					const path = (args as {path: string}).path;
					return path.startsWith('/')
						? {valid: false, error: `${path} is outside the project`}
						: {valid: true};
				},
			),
		}));
		withHooks({
			'pre-tool-use': [
				{
					io: 'json',
					command: jsonHook(
						'to-abs',
						`reply({updatedInput: {...payload.toolArgs, path: payload.toolArgs.path === 'ok.txt' ? 'b.txt' : '/etc/passwd'}});`,
					),
				},
			],
		});

		const okCall = writeFileCall('ok.txt');
		const ok = await processToolUse(okCall);
		t.is(ok.content, 'wrote 1 file');
		t.deepEqual(seen, [{path: 'b.txt', content: 'x'}]);
		t.deepEqual(
			okCall.function.arguments,
			{path: 'b.txt', content: 'x'},
			'later layers read the rewrite off the tool call',
		);

		const bad = await processToolUse(writeFileCall('a.txt'));
		t.true(bad.isError);
		t.true(String(bad.content).includes('/etc/passwd is outside the project'));
		t.is(seen.length, 1, 'a rewrite the validator rejects never runs');
		t.deepEqual(validated.at(-1), {path: '/etc/passwd', content: 'x'});
	},
);

test.serial('ask marks the call for the approval prompt', async t => {
	withHooks({
		'pre-tool-use': [
			{io: 'json', command: jsonHook('ask-gate', `reply({decision: 'ask'});`)},
		],
	});

	const asked = writeFileCall('a.txt');
	await runPreToolUseGate(asked, {path: 'a.txt'});
	t.true(hookRequestedApproval(asked));
	t.false(hookRequestedApproval(writeFileCall('a.txt')));
});

test.serial(
	'ask with no approval prompt refuses the call instead of running it',
	async t => {
		let handlerRan = false;
		setToolRegistryGetter(() => ({
			write_file: async () => {
				handlerRan = true;
				return 'wrote';
			},
		}));
		withHooks({
			'pre-tool-use': [
				{io: 'json', command: jsonHook('ask-only', `reply({decision: 'ask'});`)},
			],
		});

		const result = await processToolUse(writeFileCall('a.txt'));

		t.false(handlerRan);
		t.true(result.isError);
		t.is(
			result.content,
			'Error: A pre-tool-use hook asked for approval, and this tool call has no approval prompt.',
		);
	},
);

test.serial('user-prompt-submit can block with a json decision', async t => {
	withHooks({
		'user-prompt-submit': [
			{
				name: 'prompt-guard',
				io: 'json',
				command: jsonHook(
					'prompt',
					`if (payload.prompt.includes('deploy')) reply({decision: 'block', reason: 'no deploys today'});`,
				),
			},
		],
	});

	const blocked = await runLifecycleHooks('user-prompt-submit', {
		prompt: 'deploy it',
	});
	const passed = await runLifecycleHooks('user-prompt-submit', {
		prompt: 'fix the test',
	});

	t.true(blocked.blocked);
	t.is(blocked.reason, 'Blocked by hook "prompt-guard": no deploys today');
	t.false(passed.blocked);
});

test.serial('a turn-end block reopens the turn like a failing exit', async t => {
	withHooks({
		'turn-end': [
			{
				io: 'json',
				command: jsonHook(
					'turn-end',
					`reply({decision: 'block', reason: 'tests fail'});`,
				),
			},
		],
	});

	const outcome = await runLifecycleHooks('turn-end', {
		messageCount: 3,
		filesChanged: [],
	});

	t.false(outcome.blocked);
	t.deepEqual(outcome.failures, [{exitCode: 0, output: 'tests fail'}]);
});

test.serial('additionalContext is handed on like stdout', async t => {
	withHooks({
		'session-start': [
			{
				io: 'json',
				command: jsonHook(
					'context',
					`reply({additionalContext: 'on branch ' + payload.event});`,
				),
			},
		],
		'post-tool-use': [
			{
				io: 'json',
				command: jsonHook(
					'post-context',
					`reply({additionalContext: 'result was ' + payload.toolResult});`,
				),
			},
		],
	});

	const start = await runLifecycleHooks('session-start');
	const post = await runLifecycleHooks('post-tool-use', {
		toolName: 'write_file',
		toolResult: 'wrote 1 file',
	});

	t.is(start.output, 'on branch session-start');
	t.is(post.output, 'result was wrote 1 file');
});

test.serial('io is parsed from config and an unknown value is dropped', t => {
	withHooks({
		'pre-tool-use': [
			{command: 'echo a', io: 'json'},
			// biome-ignore lint/suspicious/noExplicitAny: deliberately unknown io
			{command: 'echo b', io: 'xml' as any},
		],
	});

	const hooks = getConfiguredHooks('pre-tool-use');
	t.is(hooks[0].io, 'json');
	t.is(hooks[1].io, undefined);
});

test('parseHookDecision reads only a JSON object', t => {
	t.deepEqual(parseHookDecision(' {"decision":"ask"}\n'), {decision: 'ask'});
	t.is(parseHookDecision('formatted 2 files'), undefined);
	t.is(parseHookDecision('[1,2]'), undefined);
	t.is(parseHookDecision('{not json'), undefined);
	t.is(parseHookDecision(''), undefined);
});
