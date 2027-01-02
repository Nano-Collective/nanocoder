import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	assistantToolCallIndex,
	beginTimelineCapture,
	extractTimelineTargets,
	finishTimelineCapture,
	isTimelineMutatingTool,
	resolveTruncationPoint,
} from '@/acp/acp-timeline';
import {createSessionContext, runInSessionContext} from '@/services/session-context';
import {setSessionCwd} from '@/services/session-cwd';
import {TimelineManager} from '@/services/timeline-manager';
import type {Message, ToolCall} from '@/types/core';
import type {TimelineEntryMeta} from '@/types/timeline';

const mockToolManager = (readOnly: string[] = []) =>
	({
		isReadOnly: (name: string) => readOnly.includes(name),
	}) as any;

test('isTimelineMutatingTool - skips read-only tools', t => {
	t.false(isTimelineMutatingTool(mockToolManager(['read_file']), 'read_file'));
});

test('isTimelineMutatingTool - skips task-list and ask_user tools', t => {
	const manager = mockToolManager();
	t.false(isTimelineMutatingTool(manager, 'write_tasks'));
	t.false(isTimelineMutatingTool(manager, 'ask_user'));
});

test('isTimelineMutatingTool - treats file and bash tools as mutating', t => {
	const manager = mockToolManager(['read_file']);
	t.true(isTimelineMutatingTool(manager, 'write_file'));
	t.true(isTimelineMutatingTool(manager, 'string_replace'));
	t.true(isTimelineMutatingTool(manager, 'execute_bash'));
	t.true(isTimelineMutatingTool(manager, 'agent'));
	t.true(isTimelineMutatingTool(manager, 'git_add'));
});

test('extractTimelineTargets - file tools return their path args', t => {
	t.deepEqual(extractTimelineTargets('write_file', {path: 'src/a.ts'}), [
		'src/a.ts',
	]);
	t.deepEqual(
		extractTimelineTargets('string_replace', {path: 'src/a.ts', old_str: 'x'}),
		['src/a.ts'],
	);
	t.deepEqual(extractTimelineTargets('diff_edit', {path: 'src/a.ts'}), [
		'src/a.ts',
	]);
});

test('extractTimelineTargets - file_op includes destination for move/copy', t => {
	t.deepEqual(
		extractTimelineTargets('file_op', {
			operation: 'move',
			path: 'a.ts',
			destination: 'b.ts',
		}),
		['a.ts', 'b.ts'],
	);
	t.deepEqual(
		extractTimelineTargets('file_op', {operation: 'delete', path: 'a.ts'}),
		['a.ts'],
	);
	t.deepEqual(
		extractTimelineTargets('file_op', {operation: 'mkdir', path: 'dir'}),
		[],
	);
});

test('extractTimelineTargets - opaque tools return the git-diff fallback', t => {
	t.is(extractTimelineTargets('execute_bash', {command: 'rm -rf src'}), 'opaque');
	t.is(extractTimelineTargets('agent', {prompt: 'edit files'}), 'opaque');
	t.is(extractTimelineTargets('git_commit', {message: 'wip'}), 'opaque');
});

test('assistantToolCallIndex - returns the last assistant message index', t => {
	const messages: Message[] = [
		{role: 'user', content: 'hi'},
		{role: 'assistant', content: '', tool_calls: []},
	];
	t.is(assistantToolCallIndex(messages), 1);
});

test('assistantToolCallIndex - falls back to messages.length when none', t => {
	const messages: Message[] = [{role: 'user', content: 'hi'}];
	t.is(assistantToolCallIndex(messages), 1);
});

// ============================================================================
// Truncation point
// ============================================================================

const metaFor = (overrides: Partial<TimelineEntryMeta> = {}) =>
	({
		id: 'cp',
		seq: 1,
		toolCallId: 'call-1',
		toolName: 'write_file',
		title: 'write_file',
		timestamp: '2026-01-01T00:00:00.000Z',
		truncateToMessageIndex: 1,
		filesChanged: [],
		...overrides,
	}) as TimelineEntryMeta;

test('resolveTruncationPoint - locates the turn that issued the tool call', t => {
	const messages: Message[] = [
		{role: 'user', content: 'first'},
		{role: 'assistant', content: '', tool_calls: [{id: 'call-1'} as ToolCall]},
		{role: 'tool', content: 'ok', tool_call_id: 'call-1', name: 'write_file'},
	];
	// A stale index must not win over the message that actually matches.
	t.is(
		resolveTruncationPoint(messages, metaFor({truncateToMessageIndex: 99})),
		1,
	);
});

test('resolveTruncationPoint - clamps an out-of-range stored index', t => {
	const messages: Message[] = [{role: 'user', content: 'only'}];
	t.is(
		resolveTruncationPoint(
			messages,
			metaFor({toolCallId: 'gone', truncateToMessageIndex: 42}),
		),
		1,
	);
});

// ============================================================================
// Opaque capture (bash, agent, MCP)
// ============================================================================

const toolCall = (name: string, args: Record<string, unknown>): ToolCall =>
	({
		id: 'call-1',
		type: 'function',
		function: {name, arguments: args},
	}) as ToolCall;

/**
 * Minimal stand-in for the parts of TimelineManager the capture helpers touch.
 * `scans` is consumed one entry per getModifiedFiles call: the first is the
 * before scan, the second the after scan.
 */
const mockSession = (options: {
	scans: Array<{
		files: string[];
		truncated?: boolean;
		available?: boolean;
	}>;
	head?: Record<string, {kind: 'text'; content: string} | {kind: 'binary'}>;
	/** Disk contents for each snapshotPaths call, in order. */
	disks?: Array<Record<string, string | Buffer>>;
	/**
	 * HEAD commit for each getHeadCommit call, in order. A single value is
	 * returned for every probe; two values model a command that moved HEAD.
	 */
	headCommits?: Array<string | null>;
}) => {
	const scans = [...options.scans];
	const disks = [...(options.disks ?? [])];
	const headCommits = [...(options.headCommits ?? ['head-1'])];
	/** Each capture's before-images, decoded so assertions can compare text. */
	const captured: Array<Map<string, string | null>> = [];
	/** The same before-images as the bytes the timeline would write. */
	const capturedBytes: Array<Map<string, Buffer | null>> = [];
	const inputs: Array<{turnId?: string}> = [];
	return {
		captured,
		capturedBytes,
		inputs,
		session: {
			timeline: {
				getModifiedFiles: () => {
					const next = scans.shift() ?? {files: []};
					return {
						files: next.files,
						truncated: next.truncated ?? false,
						available: next.available ?? true,
					};
				},
				toRelativePath: (value: string) =>
					value.startsWith('..') ? null : value,
				getHeadCommit: () =>
					headCommits.length > 1
						? (headCommits.shift() ?? null)
						: (headCommits[0] ?? null),
				readHeadSnapshot: (value: string) => {
					const head = options.head?.[value];
					return head?.kind === 'text'
						? {kind: 'text', content: Buffer.from(head.content)}
						: (head ?? {kind: 'absent'});
				},
				// Fresh Buffers on every call, as reading the disk would return, so
				// an identity comparison cannot pass by accident.
				snapshotPaths: async (paths: string[]) => {
					const disk = disks.shift() ?? {};
					const map = new Map<string, Buffer | null>();
					for (const relative of paths) {
						const content = disk[relative];
						map.set(
							relative,
							content === undefined ? null : Buffer.from(content),
						);
					}
					return map;
				},
				capture: async (input: {
					files: Map<string, Buffer | null>;
					turnId?: string;
				}) => {
					// Matches TimelineManager.capture: an empty checkpoint is a no-op.
					if (input.files.size === 0) {
						return null;
					}
					capturedBytes.push(input.files);
					captured.push(
						new Map(
							[...input.files].map(([relative, content]) => [
								relative,
								content === null ? null : content.toString('utf-8'),
							]),
						),
					);
					inputs.push({turnId: input.turnId});
					return metaFor();
				},
			},
		} as any,
	};
};

test('opaque capture - a truncated before scan records no checkpoint', async t => {
	const {session, captured} = mockSession({
		scans: [{files: ['a.ts'], truncated: true}],
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'sed -i s/a/b/ *.ts'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);

	// A truncated scan makes dirty files look clean, so their before-images
	// would be taken from HEAD and revert would discard uncommitted work.
	t.is(context, null);
	t.is(captured.length, 0);
});

test('opaque capture - no checkpoint when git cannot answer', async t => {
	const {session} = mockSession({scans: [{files: [], available: false}]});

	t.is(
		await beginTimelineCapture(
			session,
			mockToolManager(),
			toolCall('execute_bash', {command: 'ls'}),
			[{role: 'assistant', content: ''}],
			'execute_bash',
		),
		null,
	);
});

test('opaque capture - newly dirty files take their before-image from HEAD', async t => {
	const {session, captured} = mockSession({
		scans: [{files: ['dirty.ts']}, {files: ['dirty.ts', 'clean.ts']}],
		disks: [{'dirty.ts': 'working copy'}, {'dirty.ts': 'agent edit'}],
		head: {'clean.ts': {kind: 'text', content: 'committed'}},
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'edit'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	t.is(captured.length, 1);
	// The already-dirty file keeps its on-disk before-image, not HEAD.
	t.is(captured[0].get('dirty.ts'), 'working copy');
	t.is(captured[0].get('clean.ts'), 'committed');
});

test('opaque capture - a file created during the call is not recorded as created', async t => {
	const {session, captured} = mockSession({
		scans: [{files: []}, {files: ['brand-new.ts']}],
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'touch brand-new.ts'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	// A path absent from HEAD cannot be attributed: the tool may have created
	// it, or the user may have while the command was running. Marking it
	// created would delete the user's file on revert, so it is left alone.
	t.is(captured.length, 0);
});

test('opaque capture - an unchanged dirty file is not checkpointed', async t => {
	const {session, captured} = mockSession({
		scans: [{files: ['notes.txt']}, {files: ['notes.txt']}],
		disks: [{'notes.txt': 'N1'}, {'notes.txt': 'N1'}],
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'ls'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	// The command did not touch notes.txt, so a later `/rewind` must not
	// overwrite an edit the user made after it finished.
	t.is(captured.length, 0);
});

test('opaque capture - a dirty file the call changed keeps its first before-image', async t => {
	const {session, captured} = mockSession({
		scans: [{files: ['notes.txt']}, {files: ['notes.txt']}],
		disks: [{'notes.txt': 'N1'}, {'notes.txt': 'N2'}],
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'sed -i s/N1/N2/ notes.txt'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	t.is(captured[0].get('notes.txt'), 'N1');
});

test('opaque capture - a committed dirty file is not checkpointed', async t => {
	// Edit notes.txt by hand (N1), then `git commit -am wip` leaves its bytes
	// unchanged but no longer dirty. Its before-image must drop out, or a later
	// edit (N2) plus `/rewind` would put N1 back.
	const {session, captured} = mockSession({
		scans: [{files: ['notes.txt']}, {files: []}],
		disks: [{'notes.txt': 'N1'}, {'notes.txt': 'N1'}],
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'git commit -am wip'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	t.is(captured.length, 0);
});

test('opaque capture - a soft reset does not restore unchanged files from HEAD', async t => {
	// After `git reset --soft HEAD~1` the file is dirty relative to the parent
	// commit, but its bytes never changed. HEAD moved during the call, so it
	// cannot supply the before-image.
	const {session, captured} = mockSession({
		scans: [{files: []}, {files: ['notes.txt']}],
		headCommits: ['head-2', 'head-1'],
		head: {'notes.txt': {kind: 'text', content: 'parent'}},
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'git reset --soft HEAD~1'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	t.is(captured.length, 0);
});

test('opaque capture - a tracked binary is skipped, not marked created', async t => {
	const {session, captured} = mockSession({
		scans: [{files: []}, {files: ['logo.png']}],
		head: {'logo.png': {kind: 'binary'}},
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'optipng logo.png'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	// Recording it as created would make revert delete a file that only
	// changed, and a UTF-8 snapshot of it would be corrupt either way.
	t.false(captured[0]?.has('logo.png') ?? false);
});

test('opaque capture - a truncated after scan abandons the checkpoint', async t => {
	const {session, captured} = mockSession({
		scans: [{files: []}, {files: ['a.ts'], truncated: true}],
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'edit'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	t.is(await finishTimelineCapture(session, context), null);
	t.is(captured.length, 0);
});

test('capture - the turn id reaches the checkpoint, for direct and opaque tools', async t => {
	const direct = mockSession({scans: []});
	await beginTimelineCapture(
		direct.session,
		mockToolManager(),
		toolCall('write_file', {path: 'a.ts'}),
		[{role: 'assistant', content: ''}],
		'write_file',
		'turn-1',
	);
	t.deepEqual(direct.inputs, [{turnId: 'turn-1'}]);

	const opaque = mockSession({
		scans: [{files: []}, {files: ['edited.ts']}],
		head: {'edited.ts': {kind: 'text', content: 'committed'}},
	});
	const context = await beginTimelineCapture(
		opaque.session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'sed -i s/a/b/ edited.ts'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
		'turn-2',
	);
	await finishTimelineCapture(opaque.session, context);
	t.deepEqual(opaque.inputs, [{turnId: 'turn-2'}]);
});

// #2653: the comparison has to be on bytes. Comparing decoded text would call
// two different non-UTF-8 files equal once both decode to U+FFFD.
test('opaque capture - an unchanged non-UTF-8 dirty file is not checkpointed', async t => {
	const latin1 = [0x63, 0x61, 0x66, 0xe9, 0x0a];
	const {session, captured} = mockSession({
		scans: [{files: ['legacy.txt']}, {files: ['legacy.txt']}],
		disks: [
			{'legacy.txt': Buffer.from(latin1)},
			{'legacy.txt': Buffer.from(latin1)},
		],
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'ls'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	t.is(captured.length, 0);
});

test('opaque capture - a changed non-UTF-8 dirty file keeps its exact bytes', async t => {
	const before = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
	const {session, capturedBytes} = mockSession({
		scans: [{files: ['legacy.txt']}, {files: ['legacy.txt']}],
		// Decodes to the same text as `before` (both bytes become U+FFFD).
		disks: [
			{'legacy.txt': before},
			{'legacy.txt': Buffer.from([0x63, 0x61, 0x66, 0xe8, 0x0a])},
		],
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'iconv'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	t.is(capturedBytes.length, 1);
	t.is(capturedBytes[0].get('legacy.txt')?.toString('hex'), before.toString('hex'));
});

test('direct capture rewinds a relative move after changing the session directory', async t => {
	const root = await fs.mkdtemp(join(tmpdir(), 'nanocoder-rewind-'));
	t.teardown(() => fs.rm(root, {recursive: true, force: true}));
	const src = join(root, 'src');
	await fs.mkdir(src);
	await fs.writeFile(join(src, 'from'), 'original');
	const session = {timeline: new TimelineManager(root, 'relative-move')};

	await runInSessionContext(createSessionContext(root), async () => {
		setSessionCwd(src);
		const capture = await beginTimelineCapture(
			session,
			mockToolManager(),
			toolCall('file_op', {operation: 'move', path: 'from', destination: 'to'}),
			0,
			'file_op',
		);
		await fs.rename(join(src, 'from'), join(src, 'to'));
		const entry = await finishTimelineCapture(session, capture);
		t.deepEqual(entry?.filesChanged, ['src/from', 'src/to']);

		const result = await session.timeline.revertKeepingChanges(entry!.id);
		t.deepEqual(result.filesFailed, []);
		t.is(await fs.readFile(join(src, 'from'), 'utf8'), 'original');
		await t.throwsAsync(fs.stat(join(src, 'to')), {code: 'ENOENT'});
	});
});
