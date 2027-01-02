import test from 'ava';
import React from 'react';
import type {ToolApprovalAnswer} from '../../tools/runtime/tool-approval-decision';
import {renderWithTheme} from '../../test-utils/render-with-theme';
import {ChatInput} from './chat-input';
import type {ChatInputProps} from './chat-input';

function createDefaultProps(
	overrides: Partial<ChatInputProps> = {},
): ChatInputProps {
	return {
		isCancelling: false,
		isToolExecuting: false,
		isQuestionMode: false,
		pendingToolCalls: [],
		currentToolIndex: 0,
		pendingQuestion: null,
		onQuestionAnswer: () => {},
		mcpInitialized: true,
		pendingSubagentApproval: null,
		onSubagentToolApproval: () => {},
		pendingToolConfirmation: null,
		onToolConfirmation: () => {},
		customCommands: [],
		inputDisabled: false,
		isBusy: false,
		developmentMode: 'normal',
		contextPercentUsed: null,
		contextSource: null,
		onSubmit: async () => {},
		onToggleMode: () => {},
		onToggleReasoningExpanded: () => {},
		...overrides,
	};
}

test('ChatInput renders without error', t => {
	const props = createDefaultProps();
	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	unmount();
});

test('ChatInput shows UserInput when ready for input', t => {
	const props = createDefaultProps({
		mcpInitialized: true,
		isToolExecuting: false,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	unmount();
});

test('ChatInput keeps the prompt when no provider is active, so /model is reachable', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<ChatInput {...createDefaultProps({currentModel: ''})} />,
	);
	t.regex(lastFrame()!, /Ask anything/);
	unmount();
});

test('ChatInput shows loading spinner when not initialized', t => {
	const props = createDefaultProps({
		mcpInitialized: false,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Loading/);
	unmount();
});

test('ChatInput shows tool confirmation when a tool awaits approval', t => {
	const mockToolCall = {
		id: 'test-1',
		function: {name: 'test_tool', arguments: {}},
	};

	const props = createDefaultProps({
		pendingToolConfirmation: {toolCall: mockToolCall as never},
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	unmount();
});

test('ChatInput shows tool execution indicator when executing', t => {
	const mockToolCall = {
		id: 'test-1',
		function: {name: 'test_tool', arguments: {}},
	};

	const props = createDefaultProps({
		isToolExecuting: true,
		pendingToolCalls: [mockToolCall],
		currentToolIndex: 0,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	unmount();
});

test('ChatInput keeps UserInput visible while a tool is executing', t => {
	const mockToolCall = {
		id: 'test-1',
		function: {name: 'test_tool', arguments: {}},
	};

	const props = createDefaultProps({
		isToolExecuting: true,
		isBusy: true,
		inputDisabled: true,
		pendingToolCalls: [mockToolCall],
		currentToolIndex: 0,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	// New minimal header removed — input shows short placeholder instead
	t.regex(output!, /Ask anything\.\.\./);
	t.regex(output!, /Press Esc to cancel/);
	unmount();
});

test('ChatInput keeps modal decision states ahead of busy input', t => {
	const mockToolCall = {
		id: 'test-1',
		function: {name: 'test_tool', arguments: {}},
	};

	const props = createDefaultProps({
		isToolExecuting: true,
		isBusy: true,
		inputDisabled: true,
		pendingToolConfirmation: {toolCall: mockToolCall as never},
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /What would you like me to help with\?/);
	unmount();
});

test('ChatInput shows cancelling indicator when cancelling', t => {
	const props = createDefaultProps({
		isCancelling: true,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	unmount();
});

test('ChatInput shows question prompt when in question mode', t => {
	const props = createDefaultProps({
		isQuestionMode: true,
		pendingQuestion: {
			question: 'Which database?',
			options: ['PostgreSQL', 'SQLite'],
			allowFreeform: true,
		},
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Which database/);
	t.regex(output!, /PostgreSQL/);
	t.regex(output!, /SQLite/);
	unmount();
});

test('ChatInput does not show question prompt when not in question mode', t => {
	const props = createDefaultProps({
		isQuestionMode: false,
		pendingQuestion: null,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /Which database/);
	unmount();
});

test('ChatInput shows live compact counts when compactToolCounts provided', t => {
	const props = createDefaultProps({
		compactToolCounts: {read_file: 5, search_file_contents: 2},
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Read 5 files/);
	t.regex(output!, /Searched for 2 patterns/);
	unmount();
});

test('ChatInput does not show compact counts when null', t => {
	const props = createDefaultProps({
		compactToolCounts: null,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /Read.*files/);
	unmount();
});

test('ChatInput shows live task list when liveTaskList provided', t => {
	const props = createDefaultProps({
		liveTaskList: [
			{id: '1', title: 'First task', status: 'completed', createdAt: '', updatedAt: ''},
			{id: '2', title: 'Second task', status: 'in_progress', createdAt: '', updatedAt: ''},
			{id: '3', title: 'Third task', status: 'pending', createdAt: '', updatedAt: ''},
		],
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	// Note: marginLeft={-1} in the component cuts off the first character in tests
	t.regex(output!, /asks/);
	t.regex(output!, /First task/);
	t.regex(output!, /Second task/);
	t.regex(output!, /Third task/);
	unmount();
});

test('ChatInput does not show task list when liveTaskList is null', t => {
	const props = createDefaultProps({
		liveTaskList: null,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /Tasks/);
	unmount();
});

test('ChatInput hides live task list and shows collapsed badge when showTaskList is false', t => {
	const props = createDefaultProps({
		liveTaskList: [
			{id: '1', title: 'First task', status: 'completed', createdAt: '', updatedAt: ''},
			{id: '2', title: 'Second task', status: 'in_progress', createdAt: '', updatedAt: ''},
		],
		showTaskList: false,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /First task/);
	t.regex(output!, /Tasks \(~1\/2 Ctrl\+T\)/);
	unmount();
});

test('ChatInput shows unread badge when showTaskList is false and taskListHasUnread is true', t => {
	const props = createDefaultProps({
		liveTaskList: [
			{id: '1', title: 'First task', status: 'completed', createdAt: '', updatedAt: ''},
			{id: '2', title: 'Second task', status: 'in_progress', createdAt: '', updatedAt: ''},
		],
		showTaskList: false,
		taskListHasUnread: true,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /First task/);
	t.regex(output!, /Tasks \(~1\/2\* Ctrl\+T\)/);
	unmount();
});

test('ChatInput renders the task list and no collapsed badge when showTaskList is true', t => {
	const props = createDefaultProps({
		liveTaskList: [
			{id: '1', title: 'First task', status: 'completed', createdAt: '', updatedAt: ''},
			{id: '2', title: 'Second task', status: 'in_progress', createdAt: '', updatedAt: ''},
		],
		showTaskList: true,
	});

	const {lastFrame, unmount} = renderWithTheme(<ChatInput {...props} />);
	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /First task/);
	t.notRegex(output!, /Tasks \(~1\/2/);
	unmount();
});

const approvalRequest = {
	toolCall: {
		id: 'call-1',
		function: {name: 'some_tool', arguments: {}},
	},
};

// Swaps the approval in and out under one mounted tree, as the app does.
function mountSwitchable(props: React.ComponentProps<typeof ChatInput>) {
	let setApproval: (answer: ChatInputProps['onToolConfirmation'] | null) => void;
	function Harness() {
		const [answer, setAnswer] = React.useState<
			ChatInputProps['onToolConfirmation'] | null
		>(null);
		setApproval = next => setAnswer(() => next);
		return (
			<ChatInput
				{...props}
				pendingToolConfirmation={answer ? approvalRequest : null}
				onToolConfirmation={answer ?? (() => {})}
			/>
		);
	}
	const app = renderWithTheme(<Harness />);
	return {
		...app,
		setApproval: (answer: ChatInputProps['onToolConfirmation'] | null) =>
			setApproval(answer),
	};
}

const settle = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms));

/** The prompt is drawn a moment before it listens for keys. */
const untilListening = async (lastFrame: () => string | undefined) => {
	await until(() => /╰/.test(lastFrame() ?? '') || /normal mode/.test(lastFrame() ?? ''));
	await settle(500);
};

/** Waits for a condition; a loaded machine can be far slower than usual. */
const until = async (condition: () => boolean, timeoutMs = 9000) => {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error('Timed out waiting');
		await new Promise(resolve => setTimeout(resolve, 20));
	}
};

test('ChatInput keeps an unsent draft, and its undo history, across an approval', async t => {
	const props = createDefaultProps({mcpInitialized: true, client: {}});
	const {stdin, lastFrame, setApproval, unmount} = mountSwitchable(props);
	await untilListening(lastFrame);
	for (const char of 'my draft') stdin.write(char);
	await until(() => /my draft/.test(lastFrame()!));

	const answers: ToolApprovalAnswer[] = [];
	setApproval(confirmed => answers.push(confirmed));
	await until(() => /Do you want to execute/.test(lastFrame()!));

	// The rest of the sentence lands on the prompt: it must not answer it.
	stdin.write('1');
	stdin.write('\r');
	await settle();
	t.deepEqual(answers, []);

	setApproval(null);
	await until(() => /my draft/.test(lastFrame()!));
	// The prompt can be drawn a moment before it listens for keys.
	await settle(200);
	stdin.write('!');
	await until(() => /my draft!/.test(lastFrame()!));
	stdin.write('\u001A');
	stdin.write('\u001A');
	await until(() => /my draf\b/.test(lastFrame()!));
	t.pass();
	unmount();
});

test('ChatInput drops an Enter that arrives as the approval replaces the prompt', async t => {
	const props = createDefaultProps({mcpInitialized: true, client: {}});
	const {stdin, lastFrame, setApproval, unmount} = mountSwitchable(props);
	await untilListening(lastFrame);
	stdin.write('x');
	stdin.write('\u007F');
	await settle();

	const answers: ToolApprovalAnswer[] = [];
	setApproval(confirmed => answers.push(confirmed));
	await settle(150);
	t.regex(lastFrame()!, /Do you want to execute/);
	stdin.write('\r');
	await settle();
	t.deepEqual(answers, []);

	await settle(600);
	stdin.write('\r');
	await settle();
	t.deepEqual(answers, [{kind: 'approve'}]);
	unmount();
});
