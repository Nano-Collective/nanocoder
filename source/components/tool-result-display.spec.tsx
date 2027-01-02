import test from 'ava';
import stripAnsi from 'strip-ansi';
import type {BashExecutionState} from '../services/bash-executor';
import React from 'react';
import stripAnsi from 'strip-ansi';
import {ErrorMessage} from './message-box.js';
import ToolMessage from './tool-message.js';
import type {ToolManager} from '../tools/tool-manager.js';
import type {ToolCall, ToolResult} from '../types/core.js';
import {renderWithTheme} from '../test-utils/render-with-theme.js';
import {
	LiveCompactCounts,
	displayCompactCountsSummary,
	displayToolResult,
} from './tool-result-display.js';

// ============================================================================
// Type Definitions
// ============================================================================

interface ErrorMessageProps {
	message: string;
	hideTitle?: boolean;
	hideBox?: boolean;
}

interface ToolMessageProps {
	title?: string;
	message: string | React.ReactNode;
	hideTitle?: boolean;
	hideBox?: boolean;
	isBashMode?: boolean;
}

// ============================================================================
// Test Helpers
// ============================================================================

// Helper to create mock tool calls
function createMockToolCall(
	id: string,
	name: string,
	args: Record<string, unknown> = {},
): ToolCall {
	return {
		id,
		function: {
			name,
			arguments: args,
		},
	};
}

// Helper to create mock tool results
function createMockToolResult(
	toolCallId: string,
	name: string,
	content: string,
): ToolResult {
	return {
		tool_call_id: toolCallId,
		role: 'tool',
		name,
		content,
	};
}

// Mock addToChatQueue function
function createMockAddToChatQueue() {
	const queue: React.ReactNode[] = [];
	const addToChatQueue = (component: React.ReactNode) => {
		queue.push(component);
	};
	return {addToChatQueue, queue};
}

// Mock ToolManager
class MockToolManager implements Partial<ToolManager> {
	private formatters: Map<string, (args: unknown, content: string) => unknown>;

	constructor() {
		this.formatters = new Map();
	}

	registerFormatter(
		toolName: string,
		formatter: (args: unknown, content: string) => unknown,
	) {
		this.formatters.set(toolName, formatter);
	}

	getToolFormatter(toolName: string) {
		return this.formatters.get(toolName);
	}
}

// Helper to safely cast MockToolManager to ToolManager for tests
function asMockToolManager(mock: MockToolManager): ToolManager {
	return mock as unknown as ToolManager;
}

// ============================================================================
// Tests for Error Display
// ============================================================================

test('displayToolResult - displays error message for error result', async t => {
	const toolCall = createMockToolCall('call-1', 'TestTool');
	const result = createMockToolResult(
		'call-1',
		'TestTool',
		'Error: Something went wrong',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(toolCall, result, null, addToChatQueue);

	t.is(queue.length, 1);
	t.true(React.isValidElement(queue[0]));
	// Check that error component was created (ErrorMessage component)
	const element = queue[0] as React.ReactElement;
	t.is(element.type, ErrorMessage);
});

test('displayToolResult - renders a validation failure as a red error', async t => {
	const toolCall = createMockToolCall('call-1', 'TestTool');
	const result = createMockToolResult(
		'call-1',
		'TestTool',
		'⚒ Validation failed: one or more arguments have the wrong type\n  - `path`: expected string, received object',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(toolCall, result, null, addToChatQueue);

	t.is(queue.length, 1);
	const element = queue[0] as React.ReactElement<ErrorMessageProps>;
	t.is(element.type, ErrorMessage);
	// Full validation message is preserved (not stripped) so the field detail shows.
	t.regex(element.props.message, /Validation failed/);
	t.regex(element.props.message, /expected string, received object/);
});

test('displayToolResult - compact mode condenses an error to a one-liner', async t => {
	const toolCall = createMockToolCall('call-1', 'write_file');
	const result = createMockToolResult(
		'call-1',
		'write_file',
		'Error: Something went wrong with a very long verbose explanation',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(toolCall, result, null, addToChatQueue, true);

	t.is(queue.length, 1);
	const {lastFrame, unmount} = renderWithTheme(
		queue[0] as React.ReactElement,
	);
	const output = lastFrame();
	t.regex(output!, /write_file failed/);
	t.notRegex(output!, /verbose explanation/);
	unmount();
});

test('displayToolResult - compact mode condenses a validation failure too', async t => {
	const toolCall = createMockToolCall('call-1', 'write_file');
	const result = createMockToolResult(
		'call-1',
		'write_file',
		'⚒ Validation failed: Invalid file path: "/abs/path". Path must be relative.',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(toolCall, result, null, addToChatQueue, true);

	t.is(queue.length, 1);
	const {lastFrame, unmount} = renderWithTheme(
		queue[0] as React.ReactElement,
	);
	const output = lastFrame();
	t.regex(output!, /write_file failed/);
	t.notRegex(output!, /Invalid file path/);
	unmount();
});

test('displayToolResult - compact mode marks a non-zero exit as a failure', async t => {
	const toolCall = createMockToolCall('call-1', 'execute_bash');
	// A failed command's output is ordinary stdout/stderr with no "Error: "
	// prefix, so `isError` is the only thing separating it from a clean run.
	// Without it this folded into the "Ran 1 command" tally and read as success.
	const result: ToolResult = {
		...createMockToolResult(
			'call-1',
			'execute_bash',
			'EXIT_CODE: 1\nSTDERR:\nbuild failed\nSTDOUT:\n',
		),
		isError: true,
	};
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(toolCall, result, null, addToChatQueue, true);

	t.is(queue.length, 1);
	const {lastFrame, unmount} = renderWithTheme(queue[0] as React.ReactElement);
	t.regex(lastFrame()!, /execute_bash failed/);
	unmount();
});

test('displayToolResult - non-compact error still shows full message', async t => {
	const toolCall = createMockToolCall('call-1', 'write_file');
	const result = createMockToolResult(
		'call-1',
		'write_file',
		'Error: Something went wrong with a very long verbose explanation',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(toolCall, result, null, addToChatQueue);

	t.is(queue.length, 1);
	const element = queue[0] as React.ReactElement<ErrorMessageProps>;
	t.is(element.type, ErrorMessage);
	t.regex(element.props.message, /verbose explanation/);
});

test('displayToolResult - strips "Error: " prefix from error message', async t => {
	const toolCall = createMockToolCall('call-1', 'TestTool');
	const result = createMockToolResult(
		'call-1',
		'TestTool',
		'Error: File not found',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(toolCall, result, null, addToChatQueue);

	const element = queue[0] as React.ReactElement<ErrorMessageProps>;
	t.is(element.props.message, 'File not found');
});

test('displayToolResult - sets hideBox to true for error message', async t => {
	const toolCall = createMockToolCall('call-1', 'TestTool');
	const result = createMockToolResult(
		'call-1',
		'TestTool',
		'Error: Test error',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(toolCall, result, null, addToChatQueue);

	const element = queue[0] as React.ReactElement<ErrorMessageProps>;
	t.is(element.props.hideBox, true);
});

// ============================================================================
// Tests for No ToolManager (Silent Return)
// ============================================================================

test('displayToolResult - returns silently when toolManager is null and no error', async t => {
	const toolCall = createMockToolCall('call-1', 'TestTool');
	const result = createMockToolResult('call-1', 'TestTool', 'Success result');
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(toolCall, result, null, addToChatQueue);

	// With null toolManager and no error, function returns without adding to queue
	t.is(queue.length, 0);
});

// ============================================================================
// Tests for Formatter Execution
// ============================================================================

test('displayToolResult - uses formatter when available', async t => {
	const toolCall = createMockToolCall('call-1', 'ReadFile', {path: '/test'});
	const result = createMockToolResult('call-1', 'ReadFile', 'file contents');
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	const toolManager = new MockToolManager();
	let formatterCalled = false;
	toolManager.registerFormatter('ReadFile', (_args, content) => {
		formatterCalled = true;
		return `Formatted: ${content}`;
	});

	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	t.true(formatterCalled);
	t.is(queue.length, 1);
});

test('displayToolResult - displays formatted result as ToolMessage when formatter returns string', async t => {
	const toolCall = createMockToolCall('call-1', 'ReadFile', {path: '/test'});
	const result = createMockToolResult('call-1', 'ReadFile', 'raw content');
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	const toolManager = new MockToolManager();
	toolManager.registerFormatter('ReadFile', () => 'Formatted content');

	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	const element = queue[0] as React.ReactElement<ToolMessageProps>;
	t.is(element.type, ToolMessage);
	t.is(element.props.message, 'Formatted content');
	t.is(element.props.title, '⚒ ReadFile');
});

test('displayToolResult - clones React element when formatter returns element', async t => {
	const toolCall = createMockToolCall('call-1', 'CustomTool');
	const result = createMockToolResult('call-1', 'CustomTool', 'data');
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	const customElement = <div>Custom formatted result</div>;
	const toolManager = new MockToolManager();
	toolManager.registerFormatter('CustomTool', () => customElement);

	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	t.is(queue.length, 1);
	t.true(React.isValidElement(queue[0]));
	const element = queue[0] as React.ReactElement;
	t.truthy(element.key); // Should have a key added
});

test('displayToolResult - falls back to raw result when formatter throws', async t => {
	const toolCall = createMockToolCall('call-1', 'BrokenTool');
	const result = createMockToolResult('call-1', 'BrokenTool', 'raw result');
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	const toolManager = new MockToolManager();
	toolManager.registerFormatter('BrokenTool', () => {
		throw new Error('Formatter error');
	});

	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	t.is(queue.length, 1);
	const element = queue[0] as React.ReactElement<ToolMessageProps>;
	t.is(element.props.message, 'raw result');
	t.is(element.props.title, '⚒ BrokenTool');
});

test('displayToolResult - displays raw result when no formatter exists', async t => {
	const toolCall = createMockToolCall('call-1', 'NoFormatterTool');
	const result = createMockToolResult(
		'call-1',
		'NoFormatterTool',
		'raw content',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	const toolManager = new MockToolManager();
	// Don't register any formatter

	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	t.is(queue.length, 1);
	const element = queue[0] as React.ReactElement<ToolMessageProps>;
	t.is(element.props.message, 'raw content');
	t.is(element.props.title, '⚒ NoFormatterTool');
});

// ============================================================================
// Tests for Argument Parsing
// ============================================================================

test('displayToolResult - parses string arguments before passing to formatter', async t => {
	const toolCall = createMockToolCall('call-1', 'TestTool', {
		path: '/test',
	});
	const result = createMockToolResult('call-1', 'TestTool', 'result');
	const {addToChatQueue} = createMockAddToChatQueue();

	let receivedArgs: unknown;
	const toolManager = new MockToolManager();
	toolManager.registerFormatter('TestTool', (args, content) => {
		receivedArgs = args;
		return content;
	});

	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	t.deepEqual(receivedArgs, {path: '/test'});
});

test('displayToolResult - passes object arguments directly to formatter', async t => {
	const args = {path: '/test', recursive: true};
	const toolCall = createMockToolCall('call-1', 'TestTool', args);
	const result = createMockToolResult('call-1', 'TestTool', 'result');
	const {addToChatQueue} = createMockAddToChatQueue();

	let receivedArgs: unknown;
	const toolManager = new MockToolManager();
	toolManager.registerFormatter('TestTool', (args, content) => {
		receivedArgs = args;
		return content;
	});

	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	t.deepEqual(receivedArgs, args);
});

// ============================================================================
// Tests for Key Generation
// ============================================================================

test('displayToolResult - generates unique keys for successive calls', async t => {
	const toolCall = createMockToolCall('call-1', 'TestTool');
	const result = createMockToolResult('call-1', 'TestTool', 'result');
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	const toolManager = new MockToolManager();

	// Each call should produce a unique key from the shared key generator
	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);
	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	t.is(queue.length, 2);
	const element1 = queue[0] as React.ReactElement;
	const element2 = queue[1] as React.ReactElement;
	t.not(element1.key, element2.key);
});

test('displayToolResult - includes tool_call_id in key', async t => {
	const toolCall1 = createMockToolCall('call-1', 'TestTool');
	const result1 = createMockToolResult('call-1', 'TestTool', 'result');
	const toolCall2 = createMockToolCall('call-2', 'TestTool');
	const result2 = createMockToolResult('call-2', 'TestTool', 'result');
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	const toolManager = new MockToolManager();

	await displayToolResult(
		toolCall1,
		result1,
		asMockToolManager(toolManager),
		addToChatQueue,
	);
	await displayToolResult(
		toolCall2,
		result2,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	t.is(queue.length, 2);
	const element1 = queue[0] as React.ReactElement;
	const element2 = queue[1] as React.ReactElement;
	t.not(element1.key, element2.key);
	// The keys should reference different tool call ids
	t.regex(element1.key as string, /call-1/);
	t.regex(element2.key as string, /call-2/);
});

// ============================================================================
// Tests for hideBox Property
// ============================================================================

test('displayToolResult - sets hideBox to true for all ToolMessage displays', async t => {
	const toolCall = createMockToolCall('call-1', 'TestTool');
	const result = createMockToolResult('call-1', 'TestTool', 'result');
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	const toolManager = new MockToolManager();

	await displayToolResult(
		toolCall,
		result,
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	const element = queue[0] as React.ReactElement<ToolMessageProps>;
	t.is(element.props.hideBox, true);
});

// ============================================================================
// Real-World Scenario Tests
// ============================================================================

test('displayToolResult - handles complex multi-tool scenario', async t => {
	const {addToChatQueue, queue} = createMockAddToChatQueue();
	const toolManager = new MockToolManager();

	// Register formatters for different tools
	toolManager.registerFormatter('ReadFile', (args: any) => (
		<div>Read {args.path}</div>
	));
	toolManager.registerFormatter('ExecuteBash', (_, content) => (
		<div>Bash: {content}</div>
	));

	// Execute multiple tool results
	await displayToolResult(
		createMockToolCall('call-1', 'ReadFile', {path: '/test.txt'}),
		createMockToolResult('call-1', 'ReadFile', 'file contents'),
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	await displayToolResult(
		createMockToolCall('call-2', 'ExecuteBash', {command: 'ls'}),
		createMockToolResult('call-2', 'ExecuteBash', 'file1\nfile2'),
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	await displayToolResult(
		createMockToolCall('call-3', 'ToolWithoutFormatter'),
		createMockToolResult('call-3', 'ToolWithoutFormatter', 'raw output'),
		asMockToolManager(toolManager),
		addToChatQueue,
	);

	t.is(queue.length, 3);
	// All should be valid React elements
	queue.forEach(item => {
		t.true(React.isValidElement(item));
	});
});

// ============================================================================
// Tests for Compact Display Mode
// ============================================================================

test('displayToolResult - compact mode adds single compact element to queue', async t => {
	const toolCall = createMockToolCall('call-1', 'read_file', {path: '/test'});
	const result = createMockToolResult('call-1', 'read_file', 'file contents');
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(
		toolCall,
		result,
		null,
		addToChatQueue,
		true, // compact
	);

	t.is(queue.length, 1);
	t.true(React.isValidElement(queue[0]));
});

test('displayToolResult - compact mode condenses errors to a one-liner', async t => {
	const toolCall = createMockToolCall('call-1', 'read_file');
	const result = createMockToolResult(
		'call-1',
		'read_file',
		'Error: File not found',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(
		toolCall,
		result,
		null,
		addToChatQueue,
		true, // compact
	);

	t.is(queue.length, 1);
	const {lastFrame, unmount} = renderWithTheme(
		queue[0] as React.ReactElement,
	);
	const output = lastFrame();
	t.regex(output!, /read_file failed/);
	t.notRegex(output!, /File not found/);
	unmount();
});

// ============================================================================
// Tests for displayCompactCountsSummary
// ============================================================================

test('displayCompactCountsSummary - adds single wrapper element for all tool types', t => {
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	displayCompactCountsSummary(
		{read_file: 5, search_file_contents: 2},
		addToChatQueue,
	);

	t.is(queue.length, 1);
});

test('displayCompactCountsSummary - handles single tool type', t => {
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	displayCompactCountsSummary(
		{read_file: 3},
		addToChatQueue,
	);

	t.is(queue.length, 1);
});

test('displayCompactCountsSummary - handles empty counts', t => {
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	displayCompactCountsSummary(
		{},
		addToChatQueue,
	);

	t.is(queue.length, 0);
});

// ============================================================================
// LiveCompactCounts Component Tests
// ============================================================================

test('LiveCompactCounts - renders tool counts', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<LiveCompactCounts counts={{read_file: 3, search_file_contents: 2}} />,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Read 3 files/);
	t.regex(output!, /Searched for 2 patterns/);
	unmount();
});

test('LiveCompactCounts - renders single count without plural', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<LiveCompactCounts counts={{write_file: 1}} />,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Wrote 1 file/);
	t.notRegex(output!, /files/);
	unmount();
});

// Regression (#1556): git_status, git_diff and git_log used to share the
// same "Ran N git command(s)" phrasing, so a turn mixing them produced
// indistinguishable rows.
test('LiveCompactCounts - gives each git tool distinct phrasing', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<LiveCompactCounts
			counts={{git_status: 1, git_diff: 1, git_log: 1}}
		/>,
	);

	const output = lastFrame()!;
	const lines = output
		.split('\n')
		.map(line => line.trim())
		.filter(Boolean);
	t.is(lines.length, 3);
	t.is(new Set(lines).size, 3, 'each git tool row must be distinct');
	unmount();
});

test('LiveCompactCounts - renders empty counts without error', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<LiveCompactCounts counts={{}} />,
	);

	// Empty counts renders nothing - should not throw
	t.notThrows(() => lastFrame());
	unmount();
});

test('LiveCompactCounts - renders hammer icon for each entry', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<LiveCompactCounts counts={{read_file: 1, execute_bash: 2}} />,
	);

	const output = lastFrame();
	t.truthy(output);
	const hammerCount = (output!.match(/\u2692/g) || []).length;
	t.is(hammerCount, 2);
	unmount();
});

const distinctToolCounts = (toolCount: number) =>
	Object.fromEntries(
		Array.from({length: toolCount}, (_, i) => [`mcp_tool_${i + 1}`, 1]),
	);

test('LiveCompactCounts - caps rows at 5 with a "+N more" line', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<LiveCompactCounts counts={distinctToolCounts(8)} />,
	);

	const output = lastFrame()!;
	t.regex(output, /mcp_tool_5/);
	t.notRegex(output, /mcp_tool_6/);
	t.regex(output, /\+3 more/);
	t.is(output.trim().split('\n').length, 6);
	unmount();
});

test('LiveCompactCounts - shows exactly 5 tools without a "+N more" line', t => {
	const {lastFrame, unmount} = renderWithTheme(
		<LiveCompactCounts counts={distinctToolCounts(5)} />,
	);

	const output = lastFrame()!;
	t.regex(output, /mcp_tool_5/);
	t.notRegex(output, /more/);
	unmount();
});

// ============================================================================
// Compact Description Mapping Tests (via displayToolResult compact mode)
// ============================================================================

test('displayToolResult compact - read_file shows compact description', t => {
	const {addToChatQueue, queue} = createMockAddToChatQueue();
	const toolCall = createMockToolCall('1', 'read_file', {path: '/test.ts'});
	const result = createMockToolResult('1', 'read_file', 'file contents');

	displayToolResult(toolCall, result, null, addToChatQueue, true);

	t.is(queue.length, 1);
});

test('displayToolResult compact - execute_bash shows compact description', t => {
	const {addToChatQueue, queue} = createMockAddToChatQueue();
	const toolCall = createMockToolCall('1', 'execute_bash', {command: 'ls'});
	const result = createMockToolResult('1', 'execute_bash', 'output');

	displayToolResult(toolCall, result, null, addToChatQueue, true);

	t.is(queue.length, 1);
});

test('displayToolResult compact - unknown tool uses default description', t => {
	const {addToChatQueue, queue} = createMockAddToChatQueue();
	const toolCall = createMockToolCall('1', 'custom_mcp_tool', {});
	const result = createMockToolResult('1', 'custom_mcp_tool', 'output');

	displayToolResult(toolCall, result, null, addToChatQueue, true);

	t.is(queue.length, 1);
});

// ============================================================================
// Line Cap Tests
// ============================================================================

test('displayToolResult - names the /expand number when raw output is capped', async t => {
	const content = Array.from({length: 25}, (_, i) => `row ${i + 1}`).join(
		'\n',
	);
	const {addToChatQueue, queue} = createMockAddToChatQueue();

	await displayToolResult(
		createMockToolCall('call-1', 'NoFormatterTool'),
		createMockToolResult('call-1', 'NoFormatterTool', content),
		asMockToolManager(new MockToolManager()),
		addToChatQueue,
		false,
		4,
	);

	const element = queue[0] as React.ReactElement;
	t.regex(element.key as string, /call-1/);
	const {lastFrame, unmount} = renderWithTheme(element);
	const output = lastFrame()!;
	t.regex(output, /row 20/);
	t.notRegex(output, /row 21/);
	t.regex(output, /\+5 more lines · \/expand 4/);
	unmount();
});

async function renderCompactBash(
	state: Partial<BashExecutionState>,
	expandId?: number,
): Promise<string> {
	const {addToChatQueue, queue} = createMockAddToChatQueue();
	await displayToolResult(
		createMockToolCall('call-1', 'execute_bash'),
		{...createMockToolResult('call-1', 'execute_bash', 'EXIT_CODE: 1'), isError: true},
		null,
		addToChatQueue,
		true,
		expandId,
		{
			executionId: 'e1',
			command: 'npm test',
			outputPreview: '',
			fullOutput: '',
			stderr: '',
			isComplete: true,
			exitCode: null,
			error: null,
			...state,
		},
	);
	const {lastFrame, unmount} = renderWithTheme(queue[0] as React.ReactElement);
	const frame = stripAnsi(lastFrame()!);
	unmount();
	return frame;
}

test('displayToolResult - a failed command shows its exit code and last lines', async t => {
	const frame = await renderCompactBash(
		{exitCode: 2, fullOutput: 'one\ntwo\n\nthree\n', stderr: '\u001B[31mboom\u001B[0m\n'},
		7,
	);
	t.regex(frame, /Command failed \(exit code 2\) · npm test/);
	t.regex(frame, /\+1 earlier line · \/expand 7/);
	t.regex(frame, /two\n\s+three\n\s+boom/);
	t.notRegex(frame, /one\n/);
});

test('displayToolResult - a timed-out command says so', async t => {
	const frame = await renderCompactBash({error: 'Command timed out after 5 seconds'});
	t.regex(frame, /Command failed \(Command timed out after 5 seconds\)/);
});

test('displayToolResult - a cancelled command is not shown as a failure', async t => {
	for (const error of ['Cancelled by user', 'Cancelled via AbortSignal']) {
		const frame = await renderCompactBash({error, fullOutput: 'partial\n'});
		t.regex(frame, /Command cancelled · npm test/);
		t.notRegex(frame, /failed|partial/);
	}
});
