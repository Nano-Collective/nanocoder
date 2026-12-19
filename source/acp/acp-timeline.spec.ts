import test from 'ava';
import {
	assistantToolCallIndex,
	beginTimelineCapture,
	extractTimelineTargets,
	finishTimelineCapture,
	isTimelineMutatingTool,
	resolveTruncationPoint,
} from '@/acp/acp-timeline';
import type {
	OpaqueCaptureBaseline,
	OpaqueCaptureBeginResult,
	OpaqueCaptureFinishResult,
} from '@/services/opaque-capture';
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

test('extractTimelineTargets - opaque tools return the workspace-diff fallback', t => {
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
// Capture forwarding (opaque capture itself is tested in opaque-capture.spec)
// ============================================================================

const toolCall = (name: string, args: Record<string, unknown>): ToolCall =>
	({
		id: 'call-1',
		type: 'function',
		function: {name, arguments: args},
	}) as ToolCall;

const baselineFixture: OpaqueCaptureBaseline = {
	mode: 'git',
	headCommit: 'head-1',
	beforePaths: new Set<string>(),
	files: new Map<string, Buffer | null>(),
};

/**
 * Minimal stand-in for the parts of TimelineManager the capture helpers
 * touch. Opaque capture itself lives in `OpaqueWorkspaceCapture`; this mock
 * only checks what the capture helpers forward and skip.
 */
const mockSession = (
	options: {
		beginResult?: OpaqueCaptureBeginResult;
		finishResult?: OpaqueCaptureFinishResult;
		disk?: Record<string, string | Buffer>;
	} = {},
) => {
	const captured: Array<Map<string, string | null>> = [];
	const capturedBytes: Array<Map<string, Buffer | null>> = [];
	const inputs: Array<{turnId?: string; toolName?: string}> = [];
	const counts = {begin: 0, finish: 0};
	return {
		captured,
		capturedBytes,
		inputs,
		counts,
		session: {
			timeline: {
				beginOpaqueCapture: async () => {
					counts.begin += 1;
					return (
						options.beginResult ?? {kind: 'ready', baseline: baselineFixture}
					);
				},
				finishOpaqueCapture: async () => {
					counts.finish += 1;
					return options.finishResult ?? {files: new Map()};
				},
				snapshotPaths: async (paths: string[]) => {
					const disk = options.disk ?? {};
					const map = new Map<string, Buffer | null>();
					for (const relative of paths) {
						const content = disk[relative];
						map.set(relative, content === undefined ? null : Buffer.from(content));
					}
					return map;
				},
				capture: async (input: {
					files: Map<string, Buffer | null>;
					turnId?: string;
					toolName?: string;
				}) => {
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
					inputs.push({turnId: input.turnId, toolName: input.toolName});
					return metaFor();
				},
			},
		} as any,
	};
};

test('opaque capture - a skipped begin records no checkpoint and does not finish', async t => {
	const {session, captured, counts} = mockSession({
		beginResult: {kind: 'skipped', reason: 'too-many-files', fileCount: 6000},
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'sed -i s/a/b/ *.ts'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);

	t.is(context, null);
	t.is(counts.begin, 1);
	t.is(counts.finish, 0);
	t.is(captured.length, 0);
});

test('opaque capture - finish forwards before-images and created files', async t => {
	const createdAndEdited = new Map<string, Buffer | null>([
		['dirty.ts', Buffer.from('working copy')],
		['brand-new.ts', null],
	]);
	const {session, captured, counts} = mockSession({
		finishResult: {files: createdAndEdited},
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'edit'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	await finishTimelineCapture(session, context);

	t.is(counts.begin, 1);
	t.is(counts.finish, 1);
	t.is(captured.length, 1);
	t.is(captured[0].get('dirty.ts'), 'working copy');
	t.is(captured[0].get('brand-new.ts'), null);
});

test('opaque capture - a skipped finish records no checkpoint', async t => {
	const {session, captured, counts} = mockSession({
		finishResult: {files: new Map(), skipReason: 'timeout'},
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'edit'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	t.is(await finishTimelineCapture(session, context), null);
	t.is(counts.finish, 1);
	t.is(captured.length, 0);
});

test('opaque capture - an unchanged call records no checkpoint', async t => {
	const {session, captured} = mockSession({
		finishResult: {files: new Map()},
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('execute_bash', {command: 'ls'}),
		[{role: 'assistant', content: ''}],
		'execute_bash',
	);
	t.is(await finishTimelineCapture(session, context), null);
	t.is(captured.length, 0);
});

test('direct capture - snapshotPaths feeds the checkpoint', async t => {
	const {session, captured, inputs} = mockSession({
		disk: {'a.ts': 'old'},
	});

	const context = await beginTimelineCapture(
		session,
		mockToolManager(),
		toolCall('write_file', {path: 'a.ts'}),
		[{role: 'assistant', content: ''}],
		'write_file',
	);

	t.is(captured.length, 1);
	t.is(captured[0].get('a.ts'), 'old');
	t.is(inputs[0]?.toolName, 'write_file');
	t.is(context?.mode, 'direct');
});

test('capture - the turn id reaches the checkpoint, for direct and opaque tools', async t => {
	const direct = mockSession({disk: {'a.ts': 'before'}});
	await beginTimelineCapture(
		direct.session,
		mockToolManager(),
		toolCall('write_file', {path: 'a.ts'}),
		[{role: 'assistant', content: ''}],
		'write_file',
		'turn-1',
	);
	t.deepEqual(direct.inputs, [{turnId: 'turn-1', toolName: 'write_file'}]);

	const opaque = mockSession({
		finishResult: {
			files: new Map([['edited.ts', Buffer.from('committed')]]),
		},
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
	t.deepEqual(opaque.inputs, [{turnId: 'turn-2', toolName: 'execute_bash'}]);
});
