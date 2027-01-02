import {stripVTControlCharacters} from 'node:util';
import {createFileToolApproval} from '../tools/runtime/tool-approval';
import {resolve} from 'node:path';
import test, {type ExecutionContext} from 'ava';
import React from 'react';
import {setToolManagerGetter} from '../message-handler';
import {renderWithTheme} from '../test-utils/render-with-theme';
import type {ToolManager} from '../tools/tool-manager';
import type {ToolApprovalDecision} from '../tools/runtime/tool-approval-decision';
import type {ToolCall} from '../types/core';
import ToolConfirmation from './tool-confirmation';

console.log('\ntool-confirmation.spec.tsx');

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const SCHEMA_TOOL = {
	inputSchema: {
		jsonSchema: {
			type: 'object',
			properties: {
				path: {type: 'string'},
			},
		},
	},
};

type MockManagerOverrides = {
	getMCPToolInfo?: ToolManager['getMCPToolInfo'];
	getToolEntry?: ToolManager['getToolEntry'];
	getToolValidator?: ToolManager['getToolValidator'];
	getToolFormatter?: ToolManager['getToolFormatter'];
};

function mockToolManager(overrides: MockManagerOverrides = {}): ToolManager {
	return {
		getMCPToolInfo: () => ({isMCPTool: false}),
		getToolEntry: () => ({tool: SCHEMA_TOOL}),
		getToolValidator: () => undefined,
		getToolFormatter: () => undefined,
		...overrides,
	} as unknown as ToolManager;
}

type ConfirmationRecord = {
	confirmations: ToolApprovalDecision[];
	cancels: number[];
};

function toolCall(name: string, args: Record<string, unknown>): ToolCall {
	return {
		id: 'call-1',
		function: {name, arguments: args},
	};
}

function mountConfirmation(
	t: ExecutionContext,
	overrides: MockManagerOverrides,
	args: Record<string, unknown>,
	name = 'schema_tool',
) {
	const record: ConfirmationRecord = {confirmations: [], cancels: []};
	// One instance, not one per call: the component reads getToolManager() on
	// every render and feeds it to the preview effect's dependency array, so a
	// fresh mock each time would re-run the effect on every render and spin
	// React's update-depth limit. The app installs a stable singleton here.
	const manager = mockToolManager(overrides);
	setToolManagerGetter(() => manager);
	const app = renderWithTheme(
		<ToolConfirmation
			toolCall={toolCall(name, args)}
			onConfirm={confirmed => record.confirmations.push(confirmed)}
			onCancel={() => {
				record.cancels.push(1);
			}}
		/>,
	);
	t.teardown(() => {
		app.unmount();
		setToolManagerGetter(() => null);
	});
	return {...app, record};
}

// Wait until `predicate` holds or the window elapses. Long enough for the
// async preview/validation effect to settle and any auto-cancel to fire.
async function waitUntil(predicate: () => boolean, timeoutMs = 400) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) return;
		await sleep(20);
	}
}

// Keys sent before the checks settle are dropped on purpose (the selector is
// not mounted yet), so tests that answer the prompt wait for it first.
function waitForPrompt(lastFrame: () => string | undefined) {
	return waitUntil(() => /Yes, execute this tool/.test(lastFrame() ?? ''));
}

// Under React 19.3 + Ink 8, a component's passive effects — where useInput
// subscribes to the stdin emitter — flush only after the frame that mounts it
// has been committed. A key written into that window reaches handlers that
// were already subscribed but not the freshly mounted selector, where it
// vanishes. Tests that answer the prompt therefore yield here once the prompt
// frame is visible, before writing to it.
const yieldToInputSubscription = () => sleep(50);

function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>(r => {
		resolve = r;
	});
	return {promise, resolve};
}

test.before(() => {
	setToolManagerGetter(() => null);
});

test(
	'approval prompt is shown (not auto-approved) when arguments fail schema validation',
	async t => {
		const {lastFrame, record} = mountConfirmation(t, {}, {path: {nested: true}});

		// On the buggy behavior the auto-approve effect fires quickly, so the
		// loop stops as soon as a confirmation is recorded.
		await waitUntil(() => record.confirmations.length > 0);

		const frame = lastFrame();

		t.deepEqual(
			record.confirmations,
			[],
			'tool must not be auto-approved when its arguments fail schema validation',
		);
		t.regex(frame, /wrong type/i, 'validation error should be visible');
		t.regex(
			frame,
			/Do you want to execute tool/,
			'approval prompt must render together with the validation error',
		);
	},
);

test('approval prompt renders for well-typed arguments with no validation error', async t => {
	const {lastFrame, record} = mountConfirmation(t, {}, {path: 'a.txt'});

	// Let the (async) preview effect settle: a stray validation error would
	// have been rendered by the time this returns.
	await waitUntil(() => record.confirmations.length > 0);

	const frame = lastFrame();

	t.deepEqual(record.confirmations, [], 'well-typed tool must not auto-approve');
	t.regex(frame, /Do you want to execute tool/, 'approval prompt must render');
	t.false(/wrong type/i.test(frame), 'no validation error for well-typed args');
});

test('validator failure renders the error with the prompt and is not auto-approved', async t => {
	const {lastFrame, record} = mountConfirmation(
		t,
		{
			getToolValidator: () => async () => ({
				valid: false,
				error: 'path is not writable',
			}),
		},
		{path: 'a.txt'},
	);

	await waitUntil(() => record.confirmations.length > 0);

	const frame = lastFrame();

	t.deepEqual(
		record.confirmations,
		[],
		'validator-failing tool must not auto-approve',
	);
	t.regex(frame, /path is not writable/, 'validator error should be visible');
	t.regex(frame, /Do you want to execute tool/, 'approval prompt must render');
});

test('formatter crash auto-cancels without showing the approval prompt', async t => {
	const {lastFrame, record} = mountConfirmation(
		t,
		{
			getToolFormatter: () => async () => {
				throw new Error('boom');
			},
		},
		{path: 'a.txt'},
	);

	await waitUntil(() => record.confirmations.length > 0);

	const frame = lastFrame();

	t.deepEqual(record.confirmations, [{kind: 'decline'}], 'formatter crash must auto-cancel');
	// Match only up to the wrap point: at the harness's fixed render width the
	// message breaks mid-sentence and the hint column is interleaved after it,
	// so anything spanning the break would be asserting on the box layout.
	t.regex(
		frame,
		/cancelled due to formatter/,
		'cancellation message should render',
	);
	t.false(
		/Do you want to execute tool/.test(frame),
		'approval prompt must not render',
	);
});

test('pressing Enter on the "No" option declines the tool', async t => {
	const {stdin, lastFrame, record} = mountConfirmation(
		t,
		{},
		{path: 'a.txt'},
	);
	await waitForPrompt(lastFrame);
	await yieldToInputSubscription();

	// Move the highlight down to "No, cancel execution" and select it. Let the
	// highlight re-render before pressing Enter so the selection actually lands
	// on the second option rather than the still-highlighted "Yes".
	stdin.write('\u001B[B');
	await sleep(50);
	stdin.write('\r');

	await waitUntil(() => record.confirmations.length > 0);
	t.deepEqual(
		record.confirmations,
		[{kind: 'decline'}],
		'selecting "No" must decline the tool',
	);
});

test('Down and Enter arriving in one input chunk decline the tool instead of executing it', async t => {
	const {stdin, lastFrame, record} = mountConfirmation(
		t,
		{},
		{path: 'a.txt'},
	);
	await waitForPrompt(lastFrame);
	await yieldToInputSubscription();

	stdin.write('\u001B[B\r');

	await waitUntil(() => record.confirmations.length > 0);
	t.deepEqual(
		record.confirmations,
		[{kind: 'decline'}],
		'chunked Down+Enter must select "No, cancel execution" and not approve the tool',
	);
});

test('pressing Escape cancels the confirmation', async t => {
	const {stdin, record} = mountConfirmation(t, {}, {path: 'a.txt'});

	stdin.write('\u001B');

	await waitUntil(() => record.cancels.length > 0);
	t.deepEqual(record.cancels, [1], 'Escape must cancel the confirmation');
	t.deepEqual(record.confirmations, [], 'cancelling must not confirm the tool');
});

test('MCP tools render the server-qualified prompt', async t => {
	const {lastFrame, record} = mountConfirmation(
		t,
		{getMCPToolInfo: () => ({isMCPTool: true, serverName: 'weather'})},
		{path: 'a.txt'},
	);

	await waitUntil(() => record.confirmations.length > 0);

	const frame = lastFrame();
	t.regex(frame, /from server "weather"/, 'server name should be visible');
	t.regex(frame, /MCP tool "schema_tool"/, 'MCP tool should be labelled');
});

test('a second answer from the same instance is ignored', async t => {
	const {stdin, lastFrame, record} = mountConfirmation(
		t,
		{},
		{path: 'a.txt'},
	);
	await waitForPrompt(lastFrame);

	// Approve, then press Escape before the app would have unmounted this
	// instance. The queue resolves its head on every answer, so a second answer
	// here would settle the next queued request without ever showing it.
	await yieldToInputSubscription();
	stdin.write('\r');
	await waitUntil(() => record.confirmations.length > 0);
	stdin.write('\u001B');
	await sleep(50);

	t.deepEqual(record.confirmations, [{kind: 'approve'}], 'the tool must be confirmed once');
	t.deepEqual(record.cancels, [], 'Escape after an answer must do nothing');
});

test('the guard resets when a new request reuses the instance', async t => {
	// chat-input keys this component on toolCall.id, so a queue advance
	// normally remounts it. This covers the other path: if that key is ever
	// dropped, React reuses the instance and the new request must still be
	// answerable rather than silently blocked by the previous answer.
	const record: ConfirmationRecord = {confirmations: [], cancels: []};
	const manager = mockToolManager();
	setToolManagerGetter(() => manager);

	let advance: (next: ToolCall) => void = () => {};
	function Harness() {
		const [call, setCall] = React.useState(toolCall('schema_tool', {
			path: 'a.txt',
		}));
		advance = setCall;
		return (
			<ToolConfirmation
				toolCall={call}
				onConfirm={confirmed => record.confirmations.push(confirmed)}
				onCancel={() => {
					record.cancels.push(1);
				}}
			/>
		);
	}

	const app = renderWithTheme(<Harness />);
	t.teardown(() => {
		app.unmount();
		setToolManagerGetter(() => null);
	});

	await waitForPrompt(app.lastFrame);
	await yieldToInputSubscription();
	app.stdin.write('\r');
	await waitUntil(() => record.confirmations.length > 0);

	advance({id: 'call-2', function: {name: 'schema_tool', arguments: {path: 'b.txt'}}});
	await sleep(50);
	// Escape, not Enter: it is the path that was double-firing, so answering the
	// reused instance through it proves the reset re-opens every answer route
	// rather than just the one the first request happened to use.
	app.stdin.write('\u001B');
	await waitUntil(() => record.cancels.length > 0);

	t.deepEqual(
		record.confirmations,
		[{kind: 'approve'}],
		'the first answer must not be repeated',
	);
	t.deepEqual(
		record.cancels,
		[1],
		'the second request must be answerable in a reused instance',
	);
});

test('a validator that throws reports the error without auto-cancelling', async t => {
	// Only a formatter crash auto-cancels. A validation error has to leave the
	// prompt standing so the user still answers it, which means the answer-once
	// guard must not be spent on the way through.
	const {lastFrame, record} = mountConfirmation(
		t,
		{
			getToolValidator: (() => async () => {
				throw new Error('validator exploded');
			}) as unknown as ToolManager['getToolValidator'],
		},
		{path: 'a.txt'},
	);

	await waitUntil(() => /Validation error/.test(lastFrame() ?? ''));

	t.regex(lastFrame() ?? '', /validator exploded/);
	t.deepEqual(record.confirmations, [], 'a validation error must not answer');
	t.deepEqual(record.cancels, [], 'a validation error must not auto-cancel');
});

test('Enter is ignored while the validator is still running', async t => {
	const validation = deferred<{valid: true}>();
	const {stdin, lastFrame, record} = mountConfirmation(
		t,
		{getToolValidator: () => () => validation.promise},
		{path: 'a.txt'},
	);

	await waitUntil(() => /Checking tool call/.test(lastFrame() ?? ''));
	const pendingFrame = lastFrame() ?? '';
	t.regex(pendingFrame, /Checking tool call/, 'pending state must be visible');
	t.regex(pendingFrame, /Press Escape to cancel/);
	t.false(
		/Yes, execute this tool/.test(pendingFrame),
		'selector must not render while the validator runs',
	);

	stdin.write('\r');
	await sleep(50);
	t.deepEqual(record.confirmations, [], 'Enter must not approve mid-check');

	validation.resolve({valid: true});
	await waitForPrompt(lastFrame);
	t.false(/Checking tool call/.test(lastFrame() ?? ''));
	t.deepEqual(
		record.confirmations,
		[],
		'an early Enter must not be replayed once the prompt appears',
	);

	await yieldToInputSubscription();
	stdin.write('\r');
	await waitUntil(() => record.confirmations.length > 0);
	t.deepEqual(record.confirmations, [{kind: 'approve'}]);
});

test('Enter is ignored while the formatter preview is loading', async t => {
	const preview = deferred<string>();
	const {stdin, lastFrame, record} = mountConfirmation(
		t,
		{getToolFormatter: () => () => preview.promise},
		{path: 'a.txt'},
	);

	await waitUntil(() => /Loading preview/.test(lastFrame() ?? ''));
	const loadingFrame = lastFrame() ?? '';
	t.regex(loadingFrame, /Loading preview/);
	t.false(
		/Yes, execute this tool/.test(loadingFrame),
		'selector must not render while the preview loads',
	);

	stdin.write('\r');
	await sleep(50);
	t.deepEqual(record.confirmations, [], 'Enter must not approve blind');

	preview.resolve('preview body');
	await waitForPrompt(lastFrame);
	t.regex(lastFrame() ?? '', /preview body/, 'preview renders before prompt');
	t.deepEqual(record.confirmations, []);
});

test('Escape cancels while the checks are still running', async t => {
	const validation = deferred<{valid: true}>();
	const {stdin, lastFrame, record} = mountConfirmation(
		t,
		{getToolValidator: () => () => validation.promise},
		{path: 'a.txt'},
	);

	await waitUntil(() => /Checking tool call/.test(lastFrame() ?? ''));
	stdin.write('\u001B');
	await waitUntil(() => record.cancels.length > 0);

	t.deepEqual(record.cancels, [1], 'Escape must cancel mid-check');
	t.deepEqual(record.confirmations, []);
	validation.resolve({valid: true});
});

test('a formatter crash does not cancel the next request in a reused instance', async t => {
	// The crash auto-cancels the first request. If its error state carried over
	// to the next request, the auto-cancel would fire again and decline that
	// call before the user ever saw it.
	let crash = true;
	const record: ConfirmationRecord = {confirmations: [], cancels: []};
	const manager = mockToolManager({
		getToolFormatter: () => async () => {
			if (crash) throw new Error('boom');
			return 'healthy preview';
		},
	});
	setToolManagerGetter(() => manager);

	let advance: (next: ToolCall) => void = () => {};
	function Harness() {
		const [call, setCall] = React.useState(toolCall('schema_tool', {
			path: 'a.txt',
		}));
		advance = setCall;
		return (
			<ToolConfirmation
				toolCall={call}
				onConfirm={confirmed => record.confirmations.push(confirmed)}
				onCancel={() => {
					record.cancels.push(1);
				}}
			/>
		);
	}

	const app = renderWithTheme(<Harness />);
	t.teardown(() => {
		app.unmount();
		setToolManagerGetter(() => null);
	});

	await waitUntil(() => record.confirmations.length > 0);
	t.deepEqual(record.confirmations, [{kind: 'decline'}], 'the crash must auto-cancel');

	crash = false;
	advance({id: 'call-2', function: {name: 'schema_tool', arguments: {path: 'b.txt'}}});
	await waitForPrompt(app.lastFrame);

	const frame = app.lastFrame() ?? '';
	t.deepEqual(
		record.confirmations,
		[{kind: 'decline'}],
		'the healthy request must not be auto-cancelled',
	);
	t.regex(frame, /healthy preview/);
	t.false(/cancelled due to formatter/.test(frame));
});

test('the escalation reason is shown above the question', async t => {
	const manager = mockToolManager();
	setToolManagerGetter(() => manager);
	const app = renderWithTheme(
		<ToolConfirmation
			toolCall={toolCall('write_file', {path: 'a.txt'})}
			reason="External content (fetch_url https://example.test/p) is in context: this call can change files or reach the network."
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	t.teardown(() => {
		app.unmount();
		setToolManagerGetter(() => null);
	});

	await waitForPrompt(app.lastFrame);
	const frame = app.lastFrame() ?? '';

	t.regex(frame, /External content \(fetch_url https:\/\/example\.test\/p\)/);
	t.regex(frame, /Do you want to execute tool "write_file"\?/);
});

test('no reason line is shown when the prompt is an ordinary one', async t => {
	const manager = mockToolManager();
	setToolManagerGetter(() => manager);
	const app = renderWithTheme(
		<ToolConfirmation
			toolCall={toolCall('schema_tool', {path: 'a.txt'})}
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	t.teardown(() => {
		app.unmount();
		setToolManagerGetter(() => null);
	});

	await waitForPrompt(app.lastFrame);
	const frame = app.lastFrame() ?? '';

	t.false(/External content/.test(frame));
});

test.serial(
	'approval warns that external mutations are outside checkpoint coverage',
	async t => {
		createFileToolApproval('write_file');
		const app = mountConfirmation(
			t,
			{},
			{path: resolve(process.cwd(), '../outside.txt')},
			'write_file',
		);
		await waitForPrompt(app.lastFrame);
		t.regex(app.lastFrame() ?? '', /Undo and checkpoints/);
		t.regex(app.lastFrame() ?? '', /will not cover those files/);
		t.deepEqual(app.record.confirmations, []);
	},
);

// Decline with a note, and "don't ask again this session".

const DOWN = '\u001B[B';

async function press(stdin: {write: (data: string) => void}, ...keys: string[]) {
	for (const key of keys) {
		stdin.write(key);
		await sleep(50);
	}
}

createFileToolApproval<{operation?: string}>('test_confirm_deletable', {
	isIrreversible: args => args.operation === 'delete',
});

test('an eligible bash call offers "don\'t ask again" for its exact command, last', async t => {
	const {lastFrame} = mountConfirmation(t, {}, {command: 'pnpm test'}, 'execute_bash');
	await waitForPrompt(lastFrame);
	const frame = lastFrame() ?? '';
	const order = [
		'Yes, execute this tool',
		'No, cancel execution',
		'No, and tell the agent what to do instead',
		"Yes, and don't ask again this session for `pnpm test`",
	].map(label => frame.indexOf(label));
	t.false(order.includes(-1), frame);
	t.deepEqual([...order].sort((a, b) => a - b), order, 'options keep their order');
});

test('choosing "don\'t ask again" answers with the rule', async t => {
	const {stdin, lastFrame, record} = mountConfirmation(t, {}, {command: 'pnpm test'}, 'execute_bash');
	await waitForPrompt(lastFrame);
	await yieldToInputSubscription();
	await press(stdin, DOWN, DOWN, DOWN, '\r');
	await waitUntil(() => record.confirmations.length > 0);
	t.deepEqual(record.confirmations, [
		{kind: 'approve-session', rule: {kind: 'bash-command', command: 'pnpm test'}},
	]);
});

test('no "don\'t ask again" for an irreversible call, a multi-line command, or a validation error', async t => {
	const deletable = mountConfirmation(t, {}, {operation: 'delete'}, 'test_confirm_deletable');
	await waitForPrompt(deletable.lastFrame);
	t.notRegex(deletable.lastFrame() ?? '', /don't ask again/);
	t.regex(deletable.lastFrame() ?? '', /tell the agent what to do instead/);
	deletable.unmount();

	const multiline = mountConfirmation(t, {}, {command: 'cat <<EOF\nx\nEOF'}, 'execute_bash');
	await waitForPrompt(multiline.lastFrame);
	t.notRegex(multiline.lastFrame() ?? '', /don't ask again/);
	multiline.unmount();

	const invalid = mountConfirmation(t, {getToolValidator: () => async () => ({valid: false, error: 'bad args'})}, {command: 'pnpm test'}, 'execute_bash');
	await waitForPrompt(invalid.lastFrame);
	t.notRegex(invalid.lastFrame() ?? '', /don't ask again/);
});

test('a reversible call of a tool with irreversible calls says those still ask, on a line of its own', async t => {
	const {lastFrame} = mountConfirmation(t, {}, {operation: 'mkdir', path: 'src/a.ts'}, 'test_confirm_deletable');
	await waitForPrompt(lastFrame);
	// Colour codes (CI forces colour) would split the sentence.
	const text = stripVTControlCharacters(lastFrame() ?? '').replace(/[│\s]+/g, ' ');
	t.regex(text, /never covers test_confirm_deletable deletes or overwrites/);
});

test('an escalated prompt does not offer "don\'t ask again"', async t => {
	const manager = mockToolManager();
	setToolManagerGetter(() => manager);
	const app = renderWithTheme(
		<ToolConfirmation
			toolCall={toolCall('execute_bash', {command: 'pnpm test'})}
			reason="The model has read content from outside this workspace"
			onConfirm={() => {}}
			onCancel={() => {}}
		/>,
	);
	t.teardown(() => {
		app.unmount();
		setToolManagerGetter(() => null);
	});
	await waitForPrompt(app.lastFrame);
	t.notRegex(app.lastFrame() ?? '', /don't ask again/);
});

test('declining with a note answers with the trimmed note', async t => {
	const {stdin, lastFrame, record} = mountConfirmation(t, {}, {command: 'npm i'}, 'execute_bash');
	await waitForPrompt(lastFrame);
	await yieldToInputSubscription();
	await press(stdin, DOWN, DOWN, '\r');
	await waitUntil(() => /Tell the agent what to do instead/.test(lastFrame() ?? ''));
	t.regex(lastFrame() ?? '', /Enter to send, Escape to go back/);
	t.deepEqual(record.confirmations, [], 'opening the note does not answer');

	await yieldToInputSubscription();
	await press(stdin, ' use pnpm ');
	await waitUntil(() => /use pnpm/.test(lastFrame() ?? ''));
	await press(stdin, '\r');
	await waitUntil(() => record.confirmations.length > 0);
	t.deepEqual(record.confirmations, [{kind: 'decline', note: 'use pnpm'}]);
});

test('an empty note declines like "No"', async t => {
	const {stdin, lastFrame, record} = mountConfirmation(t, {}, {command: 'npm i'}, 'execute_bash');
	await waitForPrompt(lastFrame);
	await yieldToInputSubscription();
	await press(stdin, DOWN, DOWN, '\r');
	await waitUntil(() => /Tell the agent what to do instead/.test(lastFrame() ?? ''));
	await yieldToInputSubscription();
	await press(stdin, '\r');
	await waitUntil(() => record.confirmations.length > 0);
	t.deepEqual(record.confirmations, [{kind: 'decline'}]);
});

test('Escape in the note goes back to the options without cancelling', async t => {
	const {stdin, lastFrame, record} = mountConfirmation(t, {}, {command: 'npm i'}, 'execute_bash');
	await waitForPrompt(lastFrame);
	await yieldToInputSubscription();
	await press(stdin, DOWN, DOWN, '\r');
	await waitUntil(() => /Tell the agent what to do instead/.test(lastFrame() ?? ''));
	await yieldToInputSubscription();
	await press(stdin, 'half a thought', '\u001B');
	await waitUntil(() => /Yes, execute this tool/.test(lastFrame() ?? ''));
	t.regex(lastFrame() ?? '', /Yes, execute this tool/, 'the options are back');
	t.deepEqual(record.cancels, [], 'Escape in the note does not cancel');
	t.deepEqual(record.confirmations, []);

	await yieldToInputSubscription();
	await press(stdin, '\u001B');
	await waitUntil(() => record.cancels.length > 0);
	t.deepEqual(record.cancels, [1], 'a second Escape cancels as before');
});

test('a digit only moves the highlight; approving takes Enter', async t => {
	const {stdin, lastFrame, record} = mountConfirmation(t, {}, {path: 'a.txt'});
	await waitForPrompt(lastFrame);
	await yieldToInputSubscription();

	stdin.write('2');
	await waitUntil(() => />\s+✗ No/.test(lastFrame() ?? ''));
	t.deepEqual(record.confirmations, []);

	stdin.write('1');
	await waitUntil(() => />\s+✓ Yes/.test(lastFrame() ?? ''));
	t.deepEqual(record.confirmations, []);

	stdin.write('\r');
	await waitUntil(() => record.confirmations.length > 0);
	t.deepEqual(record.confirmations, [{kind: 'approve'}]);
});

test('text typed into the prompt never approves, an arrow then Enter does', async t => {
	const {stdin, lastFrame, record} = mountConfirmation(t, {}, {path: 'a.txt'});
	await waitForPrompt(lastFrame);
	await yieldToInputSubscription();

	for (const char of 'step 1 of 2') stdin.write(char);
	stdin.write('\r');
	await waitUntil(() => /You were typing/.test(lastFrame() ?? ''));
	t.regex(lastFrame() ?? '', /You were typing/);
	t.notRegex(lastFrame() ?? '', />\s+[✓✗]/, 'nothing is highlighted');
	t.deepEqual(record.confirmations, []);

	stdin.write('\u001B[A');
	stdin.write('\r');
	await waitUntil(() => record.confirmations.length > 0);
	t.deepEqual(record.confirmations, [{kind: 'approve'}]);
});
