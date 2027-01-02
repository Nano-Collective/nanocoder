import {mkdtempSync, mkdirSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {addWorkingDirectory} from '@/services/working-directories';
import {
	escalationExplainsApproval,
	resolveToolApproval,
} from './approval-policy';
import {realResolvedPrefix} from '@/utils/fs/path-validation';
import {createFileToolApproval} from './runtime/tool-approval';

const parent = mkdtempSync(join(tmpdir(), 'nano-architect-'));
const primary = join(parent, 'primary');
const extra = join(parent, 'extra');
mkdirSync(primary);
mkdirSync(extra);
symlinkSync(extra, join(primary, 'alias'), 'dir');
const target = {approval: createFileToolApproval('write_file')};
const fileOp = {approval: createFileToolApproval('file_op')};
test.after.always(() => rmSync(parent, {recursive: true, force: true}));

for (const alwaysAllow of [[], ['write_file', 'file_op']]) {
	test(`architect asks for external mutations even with alwaysAllow=${alwaysAllow}`, async t => {
		await runInSessionContext(createSessionContext(primary), async () => {
			addWorkingDirectory({path: extra}, true);
			const ctx = {mode: 'architect' as const, alwaysAllow};
			t.true(
				await resolveToolApproval(
					'write_file',
					target,
					{path: join(extra, 'new.txt')},
					ctx,
				),
			);
			t.true(
				await resolveToolApproval(
					'write_file',
					target,
					JSON.stringify({path: 'alias/new.txt'}),
					ctx,
				),
			);
			t.false(
				await resolveToolApproval('write_file', target, {path: 'new.txt'}, ctx),
			);
			for (const [operation, path, destination, expected] of [
				['move', join(extra, 'a'), 'b', true],
				['move', 'a', join(extra, 'b'), true],
				['copy', join(extra, 'a'), 'b', false],
				['copy', 'a', join(extra, 'b'), true],
			] as const) {
				t.is(
					await resolveToolApproval(
						'file_op',
						fileOp,
						{operation, path, destination},
						ctx,
					),
					expected,
				);
			}
		});
	});
}

// Session approvals ("don't ask again this session" from the prompt).

const bash = {approval: () => true};
const pnpmTest = {command: 'pnpm test'};
const bashRule = [{kind: 'bash-command', command: 'pnpm test'}] as const;
// File tool rules are scoped to a folder, stored absolute with symlinks resolved.
const here = realResolvedPrefix(process.cwd());
const writeRuleIn = (dir: string) =>
	[{kind: 'tool-in-dir', toolName: 'write_file', dir: realResolvedPrefix(dir)}] as const;
const writeRule = writeRuleIn(process.cwd());
const deletable = {
	approval: createFileToolApproval<{operation?: string}>(
		'test_policy_deletable',
		{isIrreversible: args => args.operation === 'delete'},
	),
};

test('a session rule skips the prompt for the call it covers', async t => {
	const ctx = {mode: 'normal' as const, sessionRules: bashRule};
	t.false(await resolveToolApproval('execute_bash', bash, pnpmTest, ctx));
	t.true(
		await resolveToolApproval(
			'execute_bash',
			bash,
			{command: 'pnpm test --watch'},
			ctx,
		),
	);
});

test('a session rule does nothing in plan mode', async t => {
	t.true(
		await resolveToolApproval('execute_bash', bash, pnpmTest, {
			mode: 'plan',
			sessionRules: bashRule,
		}),
	);
});

test('a session rule never covers an irreversible call', async t => {
	const ctx = {
		mode: 'normal' as const,
		sessionRules: [
			{kind: 'tool-in-dir', toolName: 'test_policy_deletable', dir: here},
		] as const,
	};
	t.false(
		await resolveToolApproval(
			'test_policy_deletable',
			deletable,
			{operation: 'mkdir', path: 'x'},
			ctx,
		),
	);
	t.true(
		await resolveToolApproval(
			'test_policy_deletable',
			deletable,
			{operation: 'delete', path: 'x'},
			ctx,
		),
	);
});

test('a project-wide file grant keeps Git metadata protected', async t => {
	await runInSessionContext(createSessionContext(primary), async () => {
		mkdirSync(join(primary, '.git'));
		symlinkSync(join(primary, '.git'), join(primary, 'metadata'), 'junction');
		for (const mode of ['normal', 'auto-accept', 'architect'] as const) {
			const ctx = {mode, sessionRules: writeRuleIn(primary)};
			for (const path of ['.git/config', 'metadata/config']) {
				t.true(await resolveToolApproval('write_file', target, {path}, ctx));
			}
			t.false(await resolveToolApproval('write_file', target, {path: 'a.ts'}, ctx));
		}
	});
});

test('a session rule never covers a change outside the primary project', async t => {
	await runInSessionContext(createSessionContext(primary), async () => {
		addWorkingDirectory({path: extra}, true);
		// The rule's folder holds both projects, so only the project check can ask.
		const ctx = {mode: 'normal' as const, sessionRules: writeRuleIn(parent)};
		t.false(
			await resolveToolApproval(
				'write_file',
				target,
				{path: join(primary, 'a.ts')},
				ctx,
			),
		);
		t.true(
			await resolveToolApproval(
				'write_file',
				target,
				{path: join(extra, 'a.ts')},
				ctx,
			),
		);
	});
});

test('external-content escalation outranks a session rule, and is named as the reason', async t => {
	const ctx = {
		mode: 'auto-accept' as const,
		sessionRules: writeRule,
		externalContent: {inContext: true, escalate: true},
	};
	const args = {path: 'a.ts'};
	t.true(await resolveToolApproval('write_file', target, args, ctx));
	t.true(await escalationExplainsApproval('write_file', target, args, ctx));
});

test('a file tool rule skips the prompt only inside its folder', async t => {
	await runInSessionContext(createSessionContext(primary), async () => {
		const ctx = {
			mode: 'normal' as const,
			sessionRules: writeRuleIn(join(primary, 'src')),
		};
		t.false(
			await resolveToolApproval('write_file', target, {path: 'src/a.ts'}, ctx),
		);
		t.false(
			await resolveToolApproval(
				'write_file',
				target,
				{path: 'src/deep/b.ts'},
				ctx,
			),
		);
		t.true(
			await resolveToolApproval('write_file', target, {path: 'docs/a.md'}, ctx),
		);
		t.true(
			await resolveToolApproval('write_file', target, {path: 'a.ts'}, ctx),
		);
	});
});
