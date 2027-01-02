import {resolve} from 'node:path';
import test from 'ava';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {
	addSessionApprovalRule,
	clearSessionApprovalRules,
	formatSessionApprovalRule,
	getSessionApprovalRules,
	sessionRulesCover,
	suggestSessionApprovalRule,
} from './session-approval-rules';
import {realResolvedPrefix} from '@/utils/fs/path-validation';
import {createFileToolApproval} from './tool-approval';

console.log('\nsession-approval-rules.spec.ts');

// A file tool whose deletes are irreversible, registered the way real file
// tools register, so the rules see it through the shared registry.
createFileToolApproval<{operation?: string}>('test_session_file_tool', {
	isIrreversible: args => args.operation === 'delete',
});

// The project's src folder, as the rules store it (absolute, symlinks resolved).
const SRC = realResolvedPrefix(resolve(process.cwd(), 'src'));

const OFFERABLE = {escalated: false, outsideCheckpoint: false, knownTool: true};

test.afterEach(() => {
	clearSessionApprovalRules();
});

test('suggests the exact, trimmed command for execute_bash', t => {
	t.deepEqual(
		suggestSessionApprovalRule(
			'execute_bash',
			{command: '  pnpm test  '},
			OFFERABLE,
		),
		{kind: 'bash-command', command: 'pnpm test'},
	);
});

test('reads bash arguments sent as a JSON string', t => {
	t.deepEqual(
		suggestSessionApprovalRule(
			'execute_bash',
			JSON.stringify({command: 'git status'}),
			OFFERABLE,
		),
		{kind: 'bash-command', command: 'git status'},
	);
});

test('offers nothing for an empty, non-string or multi-line bash command', t => {
	for (const args of [
		{command: '   '},
		{command: 42},
		{},
		{command: 'cat <<EOF\nhi\nEOF'},
		'not json',
	]) {
		t.is(
			suggestSessionApprovalRule('execute_bash', args, OFFERABLE),
			undefined,
			JSON.stringify(args),
		);
	}
});

test('offers nothing for an escalated prompt, a change outside the project, or an unknown tool', t => {
	const args = {command: 'pnpm test'};
	t.is(
		suggestSessionApprovalRule('execute_bash', args, {
			...OFFERABLE,
			escalated: true,
		}),
		undefined,
	);
	t.is(
		suggestSessionApprovalRule('test_session_file_tool', {path: '/tmp/x'}, {
			...OFFERABLE,
			outsideCheckpoint: true,
		}),
		undefined,
	);
	t.is(
		suggestSessionApprovalRule('mystery_tool', {}, {
			...OFFERABLE,
			knownTool: false,
		}),
		undefined,
	);
});

test('offers nothing for an irreversible call, and a folder rule for a reversible one', t => {
	t.is(
		suggestSessionApprovalRule(
			'test_session_file_tool',
			{operation: 'delete', path: 'src/a.ts'},
			OFFERABLE,
		),
		undefined,
	);
	t.deepEqual(
		suggestSessionApprovalRule(
			'test_session_file_tool',
			{operation: 'mkdir', path: 'src/a.ts'},
			OFFERABLE,
		),
		{kind: 'tool-in-dir', toolName: 'test_session_file_tool', dir: SRC},
	);
});

test('a file tool rule is scoped to the folder of the file', t => {
	t.deepEqual(
		suggestSessionApprovalRule('test_session_file_tool', {path: 'src/a.ts'}, OFFERABLE),
		{kind: 'tool-in-dir', toolName: 'test_session_file_tool', dir: SRC},
	);
	t.is(
		suggestSessionApprovalRule('test_session_file_tool', {}, OFFERABLE),
		undefined,
		'no path, no rule',
	);
	t.is(
		suggestSessionApprovalRule(
			'test_session_file_tool',
			{operation: 'move', path: 'src/a.ts', destination: 'docs/a.ts'},
			OFFERABLE,
		),
		undefined,
		'a move out of the folder is not offered',
	);
});

test('a folder rule covers that tool in the folder and below only', t => {
	const rules = [{kind: 'tool-in-dir', toolName: 'test_session_file_tool', dir: SRC} as const];
	t.true(sessionRulesCover(rules, 'test_session_file_tool', {path: 'src/a.ts'}));
	t.true(sessionRulesCover(rules, 'test_session_file_tool', {path: 'src/deep/b.ts'}));
	t.false(sessionRulesCover(rules, 'test_session_file_tool', {path: 'docs/a.md'}));
	t.false(sessionRulesCover(rules, 'test_session_file_tool', {path: 'src/../package.json'}));
	t.false(sessionRulesCover(rules, 'string_replace', {path: 'src/a.ts'}));
	t.false(sessionRulesCover(rules, 'test_session_file_tool', {}));
});

test('folder approvals are neither offered nor applied to Git internals', t => {
	const toolName = 'test_session_file_tool';
	const rules = [{kind: 'tool-in-dir', toolName, dir: SRC} as const];
	for (const args of [
		{path: 'src/.git/config'},
		{path: 'src/a.ts', destination: 'src/.git/HEAD'},
		JSON.stringify({path: 'src/.GIT/config'}),
	]) {
		t.is(suggestSessionApprovalRule(toolName, args, OFFERABLE), undefined);
		t.false(sessionRulesCover(rules, toolName, args));
	}
	t.true(sessionRulesCover(rules, toolName, {path: 'src/.gitignore'}));
});

test('a bare tool rule never covers a file tool', t => {
	const rules = [{kind: 'tool', toolName: 'test_session_file_tool'} as const];
	t.false(sessionRulesCover(rules, 'test_session_file_tool', {path: 'src/a.ts'}));
});

test('a tool rule covers only that tool', t => {
	const rules = [{kind: 'tool', toolName: 'web_search'} as const];
	t.true(sessionRulesCover(rules, 'web_search', {query: 'x'}));
	t.false(sessionRulesCover(rules, 'fetch_url', {url: 'x'}));
});

test('a bash rule covers the identical command only', t => {
	const rules = [{kind: 'bash-command', command: 'pnpm test'} as const];
	t.true(sessionRulesCover(rules, 'execute_bash', {command: 'pnpm test'}));
	t.true(sessionRulesCover(rules, 'execute_bash', {command: ' pnpm test\t'}));
	t.false(
		sessionRulesCover(rules, 'execute_bash', {command: 'pnpm test --watch'}),
	);
	t.false(
		sessionRulesCover(rules, 'execute_bash', {
			command: 'pnpm test && rm -rf src',
		}),
	);
});

test('a tool rule named execute_bash never covers bash', t => {
	const rules = [{kind: 'tool', toolName: 'execute_bash'} as const];
	t.false(sessionRulesCover(rules, 'execute_bash', {command: 'pnpm test'}));
});

test('no rule covers an irreversible call', t => {
	const rules = [
		{kind: 'tool-in-dir', toolName: 'test_session_file_tool', dir: SRC} as const,
	];
	t.true(
		sessionRulesCover(rules, 'test_session_file_tool', {
			operation: 'mkdir',
			path: 'src/x',
		}),
	);
	t.false(
		sessionRulesCover(rules, 'test_session_file_tool', {
			operation: 'delete',
			path: 'src/x',
		}),
	);
	t.false(sessionRulesCover(rules, 'test_session_file_tool', 'not json'));
});

test('add keeps one copy of each rule, and clear empties the store', t => {
	addSessionApprovalRule({kind: 'bash-command', command: 'pnpm test'});
	addSessionApprovalRule({kind: 'bash-command', command: 'pnpm test'});
	addSessionApprovalRule({kind: 'tool', toolName: 'web_search'});
	addSessionApprovalRule({kind: 'tool-in-dir', toolName: 'test_session_file_tool', dir: SRC});
	addSessionApprovalRule({kind: 'tool-in-dir', toolName: 'test_session_file_tool', dir: SRC});
	t.deepEqual(getSessionApprovalRules().map(formatSessionApprovalRule), [
		'pnpm test',
		'web_search',
		'test_session_file_tool in src/',
	]);
	clearSessionApprovalRules();
	t.deepEqual(getSessionApprovalRules(), []);
});

test('rules granted in one session are invisible to another', t => {
	const a = createSessionContext(process.cwd());
	const b = createSessionContext(process.cwd());
	runInSessionContext(a, () => {
		addSessionApprovalRule({kind: 'tool', toolName: 'test_session_file_tool'});
	});
	t.is(runInSessionContext(a, () => getSessionApprovalRules().length), 1);
	t.is(runInSessionContext(b, () => getSessionApprovalRules().length), 0);
	t.is(getSessionApprovalRules().length, 0, 'nor outside any session');
});
