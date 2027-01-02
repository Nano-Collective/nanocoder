import {mkdirSync, mkdtempSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {reloadAppConfig} from '@/config/index';
import {
	createFileToolApproval,
	hasIrreversibleCalls,
	isFileMutationTool,
	isIrreversibleToolCall,
} from './tool-approval';

console.log('\ntool-approval.spec.ts');

test('returns a function', t => {
	const approvalFn = createFileToolApproval('write_file');
	t.is(typeof approvalFn, 'function');
});

test('returned function returns a boolean', t => {
	const approvalFn = createFileToolApproval('write_file');
	const result = approvalFn({}, 'normal');
	t.is(typeof result, 'boolean');
});

test('returned function is mode-aware', t => {
	// Yolo is handled centrally by resolveToolApproval, not this policy.
	const approvalFn = createFileToolApproval('write_file');
	t.true(approvalFn({}, 'normal'), 'normal mode requires approval');
	t.false(approvalFn({}, 'auto-accept'), 'auto-accept skips approval');
	t.false(approvalFn({}, 'headless'), 'headless skips approval');
	t.false(approvalFn({}, 'architect'), 'architect skips per-tool approval');
});

test('an irreversible call still requires approval in auto-accept', t => {
	const approvalFn = createFileToolApproval<{op: string}>('irreversible_tool', {
		isIrreversible: args => args.op === 'delete',
	});
	t.true(approvalFn({op: 'delete'}, 'auto-accept'));
	t.false(approvalFn({op: 'edit'}, 'auto-accept'), 'other calls are waived');
});

test('isIrreversible only changes auto-accept', t => {
	const approvalFn = createFileToolApproval('always_irreversible_tool', {
		isIrreversible: () => true,
	});
	t.true(approvalFn({}, 'normal'), 'normal already asks');
	t.false(approvalFn({}, 'headless'), 'headless has no one to ask');
	t.false(approvalFn({}, 'architect'), 'architect checkpoints instead');
});

test('isIrreversible is not consulted outside auto-accept', t => {
	let calls = 0;
	const approvalFn = createFileToolApproval('counted_tool', {
		isIrreversible: () => {
			calls++;
			return true;
		},
	});
	approvalFn({}, 'normal');
	approvalFn({}, 'headless');
	approvalFn({}, 'architect');
	t.is(calls, 0);
});

test('auto-accept requires approval when path or destination targets .git/', t => {
	const approvalFn = createFileToolApproval<{
		path?: string;
		destination?: string;
	}>('write_file');

	for (const path of [
		'.git',
		'.git/config',
		'.GIT/config',
		'.git\\hooks\\pre-commit',
		'sub/../.git/config',
		'/repo/.git/config',
		'C:\\repo\\.git\\config',
	]) {
		t.true(
			approvalFn({path}, 'auto-accept'),
			`path=${path} should require approval`,
		);
		t.true(
			approvalFn({destination: path}, 'auto-accept'),
			`destination=${path} should require approval`,
		);
	}

	for (const path of [
		'.gitignore',
		'.gitattributes',
		'.gitmodules',
		'.github/workflows/ci.yml',
		'src/index.ts',
		'foo/.git/../README.md',
	]) {
		t.false(
			approvalFn({path}, 'auto-accept'),
			`path=${path} should not require approval`,
		);
	}

	// Headless runs bash unasked, so asking here would guard nothing.
	t.false(approvalFn({path: '.git/config'}, 'headless'));
	t.true(approvalFn({path: '.git/config'}, 'architect'));
	t.false(approvalFn({path: 'src/index.ts'}, 'architect'));
	t.true(approvalFn({path: '.git/config'}, 'normal'));
});

test('other spellings of .git/ require approval too', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-alias-'));
	try {
		mkdirSync(join(dir, '.git'));
		symlinkSync(join(dir, '.git'), join(dir, 'link'), 'junction');
		const approvalFn = createFileToolApproval<Record<string, string>>('write_file');
		for (const args of [
			{path: join(dir, 'link', 'config')},
			{file_path: '.git/config'},
			{path: 'GIT~1\\config'},
			{path: '.git./config'},
		]) {
			t.true(approvalFn(args, 'auto-accept'), JSON.stringify(args));
		}
		t.false(approvalFn({path: join(dir, 'a.ts')}, 'auto-accept'));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('different tool names produce independent functions', t => {
	const fn1 = createFileToolApproval('write_file');
	const fn2 = createFileToolApproval('delete_file');
	t.not(fn1, fn2);
});

// ============================================================================
// alwaysAllow integration: a tool listed in agents.config.json's top-level
// alwaysAllow should short-circuit approval to `false` regardless of mode.
// ============================================================================

test.serial('alwaysAllow short-circuits approval for the listed tool', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'cfg-'));
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = dir;

	try {
		await writeFile(
			join(dir, 'agents.config.json'),
			JSON.stringify({
				nanocoder: {
					alwaysAllow: ['execute_bash'],
				},
			}),
			'utf-8',
		);
		reloadAppConfig();

		const approvalFn = createFileToolApproval('execute_bash');
		t.false(
			approvalFn({}, 'normal'),
			'always-allowed tool should not need approval even in normal mode',
		);

		const other = createFileToolApproval('write_file');
		// `write_file` isn't in alwaysAllow, so in normal mode it still needs
		// approval (the alwaysAllow path must not short-circuit it).
		t.true(other({}, 'normal'));

		// Pre-authorizing a tool covers its irreversible calls too.
		const irreversible = createFileToolApproval('execute_bash', {
			isIrreversible: () => true,
		});
		t.false(irreversible({}, 'auto-accept'));
	} finally {
		if (originalConfigDir === undefined) {
			delete process.env.NANOCODER_CONFIG_DIR;
		} else {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		}
		reloadAppConfig();
		await rm(dir, {recursive: true, force: true});
	}
});

// Architect waives approval for exactly the tools registered here, and reads
// the same set to decide what to checkpoint. The two questions must never be
// answered by separate lists, or a newly added mutator auto-executes outside
// the checkpoint and cannot be reverted.
test('registers every tool built through createFileToolApproval', t => {
	createFileToolApproval('some_new_file_tool');
	t.true(isFileMutationTool('some_new_file_tool'));
});

test('does not claim tools that never built a file approval', t => {
	t.false(isFileMutationTool('read_file'));
	t.false(isFileMutationTool('web_search'));
	t.false(isFileMutationTool('ask_user'));
});

test('covers the built-in file mutators once their modules are loaded', async t => {
	await import('@/tools/file-ops/write-file');
	await import('@/tools/file-ops/string-replace');
	await import('@/tools/file-ops/diff-edit');
	await import('@/tools/file-ops/file-op');
	await import('@/tools/lsp-format-document');

	for (const name of [
		'write_file',
		'string_replace',
		'diff_edit',
		'file_op',
		// The one a hardcoded capture list missed: it mutates files and
		// architect auto-executes it, so it has to be checkpointed too.
		'lsp_format_document',
	]) {
		t.true(isFileMutationTool(name), `${name} should be a file mutation tool`);
	}
});

test('isIrreversibleToolCall asks the tool its own isIrreversible check', t => {
	createFileToolApproval<{operation?: string}>('test_irreversible_tool', {
		isIrreversible: args => args.operation === 'delete',
	});
	t.true(hasIrreversibleCalls('test_irreversible_tool'));
	t.true(
		isIrreversibleToolCall('test_irreversible_tool', {operation: 'delete'}),
	);
	t.true(
		isIrreversibleToolCall(
			'test_irreversible_tool',
			JSON.stringify({operation: 'delete'}),
		),
	);
	t.false(
		isIrreversibleToolCall('test_irreversible_tool', {operation: 'mkdir'}),
	);
});

test('isIrreversibleToolCall fails safe on arguments it cannot read', t => {
	createFileToolApproval<{operation: string}>('test_irreversible_strict', {
		isIrreversible: args => args.operation.startsWith('del'),
	});
	t.true(isIrreversibleToolCall('test_irreversible_strict', 'not json'));
	t.true(isIrreversibleToolCall('test_irreversible_strict', undefined));
});

test('a tool without an isIrreversible check has no irreversible calls', t => {
	createFileToolApproval('test_reversible_tool');
	t.false(hasIrreversibleCalls('test_reversible_tool'));
	t.false(isIrreversibleToolCall('test_reversible_tool', {path: 'a'}));
	t.false(isIrreversibleToolCall('never_registered_tool', {}));
});
