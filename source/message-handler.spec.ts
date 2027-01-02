import test from 'ava';
import type {
	ExternalToolSource,
	StructuredToolOutput,
	ToolCall,
	ToolHandler,
	ToolResult,
} from '@/types/index';
import type {ToolManager} from '@/tools/tool-manager';
import {
	getToolManager,
	processToolUse,
	setToolManagerGetter,
	setToolRegistryGetter,
} from './message-handler';
import {MAX_TOOL_RESULT_CHARS} from '@/constants';
import {executeBashTool} from '@/tools/execute-bash';

console.log(`\nmessage-handler.spec.ts`);

// Test helpers
const createMockToolCall = (
	name: string,
	args: Record<string, unknown>,
	id = 'test-call-id',
): ToolCall => ({
	id,
	function: {
		name,
		arguments: args,
	},
});

const createMockToolRegistry = (handlers: Record<string, ToolHandler>) => {
	return () => handlers;
};

// Reset state before each test
test.beforeEach(() => {
	// Reset the getters
	setToolRegistryGetter(() => ({}));
	setToolManagerGetter(() => null);
});

// Test setToolRegistryGetter
test('setToolRegistryGetter - sets the tool registry getter', t => {
	const mockRegistry = {
		testTool: async () => 'result',
	};
	const getter = createMockToolRegistry(mockRegistry);

	setToolRegistryGetter(getter);

	// Verify by using processToolUse which relies on the registry
	const toolCall = createMockToolCall('testTool', {});
	return processToolUse(toolCall).then(result => {
		t.is(result.role, 'tool');
		t.is(result.name, 'testTool');
	});
});

// Test setToolManagerGetter
test('setToolManagerGetter - sets the tool manager getter', t => {
	const mockManager = {
		getTool: () => undefined,
	} as unknown as ToolManager;

	setToolManagerGetter(() => mockManager);
	const result = getToolManager();

	t.is(result, mockManager);
});

test('setToolManagerGetter - returns null when not set', t => {
	setToolManagerGetter(() => null);
	const result = getToolManager();
	t.is(result, null);
});

// Test getToolManager
test('getToolManager - returns null when getter not set', t => {
	setToolManagerGetter(() => null);
	const result = getToolManager();
	t.is(result, null);
});

test('getToolManager - returns tool manager from getter', t => {
	const mockManager = {
		getTool: () => undefined,
	} as unknown as ToolManager;

	setToolManagerGetter(() => mockManager);
	const result = getToolManager();

	t.is(result, mockManager);
});

// Test processToolUse - failures before the handler runs
test('processToolUse - returns an error result when the registry is not initialized', async t => {
	setToolRegistryGetter(null as unknown as () => Record<string, ToolHandler>);

	const result = await processToolUse(createMockToolCall('anyTool', {}));

	t.is(result.tool_call_id, 'test-call-id');
	t.is(result.content, 'Error: Tool registry not initialized');
	t.true(result.isError);
});

test('processToolUse - a call carrying its own tool manager does not need the process-wide registry', async t => {
	setToolRegistryGetter(null as unknown as () => Record<string, ToolHandler>);
	const sessionTools = {
		getToolRegistry: () => ({session_only: async () => 'from the session'}),
	} as unknown as ToolManager;

	const result = await processToolUse(createMockToolCall('session_only', {}), {
		toolManager: sessionTools,
	});

	t.is(result.content, 'from the session');
});

test('processToolUse - returns an error result for an unknown tool', async t => {
	setToolRegistryGetter(
		createMockToolRegistry({
			knownTool: async () => 'result',
		}),
	);

	const result = await processToolUse(createMockToolCall('unknownTool', {}));

	t.is(result.tool_call_id, 'test-call-id');
	t.is(result.content, 'Error: Unknown tool: unknownTool');
	t.true(result.isError);
});

test('processToolUse - a call literally named __xml_validation_error__ is an ordinary unknown tool', async t => {
	setToolRegistryGetter(createMockToolRegistry({}));

	const result = await processToolUse(
		createMockToolCall('__xml_validation_error__', {
			error: 'Invalid XML format',
		}),
	);

	t.is(result.content, 'Error: Unknown tool: __xml_validation_error__');
	t.true(result.isError);
});

test('processToolUse - refuses a call whose arguments could not be parsed', async t => {
	// Such a call carries `{}` in place of its arguments. A tool that can run
	// with no arguments (git_status, list_directory) must not run on it.
	let ran = false;
	setToolRegistryGetter(
		createMockToolRegistry({
			git_status: async () => {
				ran = true;
				return 'clean';
			},
		}),
	);

	const result = await processToolUse({
		...createMockToolCall('git_status', {}),
		argumentsError: 'not valid JSON: Unexpected end of JSON input',
	});

	t.false(ran);
	t.true(result.isError);
	t.is(result.tool_call_id, 'test-call-id');
	t.regex(
		result.content,
		/^Invalid arguments for tool "git_status": not valid JSON: Unexpected end of JSON input\. The call was not run\./,
	);
});

// Test processToolUse - successful execution
test('processToolUse - executes tool successfully with object arguments', async t => {
	const mockHandler: ToolHandler = async (args: {path: string}) => {
		return `File content for ${args.path}`;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			read_file: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('read_file', {path: '/test/file.txt'});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.tool_call_id, 'test-call-id');
	t.is(result.role, 'tool');
	t.is(result.name, 'read_file');
	t.is(result.content, 'File content for /test/file.txt');
	t.is(result.structuredContent, undefined);
});

test('processToolUse - carries screenshot images beside the caption', async t => {
	setToolRegistryGetter(
		createMockToolRegistry({
			browser: async () => ({
				llmContent: 'Screenshot of http://localhost:3000/',
				images: [{data: 'abc', mediaType: 'image/jpeg'}],
			}),
		}),
	);

	const result = await processToolUse(
		createMockToolCall('browser', {action: 'screenshot'}),
	);

	t.is(result.content, 'Screenshot of http://localhost:3000/');
	t.deepEqual(result.images, [{data: 'abc', mediaType: 'image/jpeg'}]);
	t.false(result.content.includes('abc'));
});

test('processToolUse - carries structured handler output onto the result', async t => {
	const mockHandler: ToolHandler = async () => ({
		llmContent: '1 error found',
		structured: {diagnostics: [{file: 'x.ts', severity: 'error'}]},
	});

	setToolRegistryGetter(
		createMockToolRegistry({
			lsp_get_diagnostics: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('lsp_get_diagnostics', {});
	const result: ToolResult = await processToolUse(toolCall);

	// The text representation becomes `content`; the structured payload is
	// carried separately for the model.
	t.is(result.content, '1 error found');
	t.deepEqual(result.structuredContent, {
		diagnostics: [{file: 'x.ts', severity: 'error'}],
	});
});

test('processToolUse - carries isError on a visual tool result', async t => {
	setToolRegistryGetter(
		createMockToolRegistry({
			browser: async () => ({
				llmContent: 'Screenshot failed',
				images: [{data: 'abc', mediaType: 'image/jpeg'}],
				isError: true,
			}),
		}),
	);

	const result = await processToolUse(
		createMockToolCall('browser', {action: 'screenshot'}),
	);

	t.true(result.isError);
	t.deepEqual(result.images, [{data: 'abc', mediaType: 'image/jpeg'}]);
});

test('processToolUse - carries a handler-reported failure onto the result', async t => {
	// Handlers that fail without throwing report it on their output; the
	// result must carry it, since --json and ACP read isError and nothing else.
	setToolRegistryGetter(
		createMockToolRegistry({
			failing_tool: async () => ({llmContent: 'EXIT_CODE: 7', isError: true}),
		}),
	);

	const result = await processToolUse(createMockToolCall('failing_tool', {}));

	t.true(result.isError);
	t.is(result.content, 'EXIT_CODE: 7');
	t.is(
		result.structuredContent,
		undefined,
		'text-only output must not grow a structured payload',
	);
});

test('processToolUse - leaves isError unset when the handler reports success', async t => {
	setToolRegistryGetter(
		createMockToolRegistry({
			ok_tool: async () => ({llmContent: 'EXIT_CODE: 0', isError: false}),
		}),
	);

	const result = await processToolUse(createMockToolCall('ok_tool', {}));

	t.is(result.isError, undefined);
});

test('processToolUse - reports a non-zero shell exit as an error', async t => {
	// The reported repro, through the real execute_bash handler: before the
	// fix this came back byte-for-byte identical to a clean run.
	setToolRegistryGetter(
		createMockToolRegistry({
			execute_bash: async (args, options) =>
				executeBashTool.tool.execute!(args as {command: string}, {
					toolCallId: 'test',
					messages: [],
					...options,
				}),
		}),
	);

	const failed = await processToolUse(
		createMockToolCall('execute_bash', {command: 'exit 7'}),
	);
	const clean = await processToolUse(
		createMockToolCall('execute_bash', {command: 'true'}),
	);

	t.true(failed.isError);
	t.true(failed.content.includes('EXIT_CODE: 7'));
	t.is(clean.isError, undefined);
});

test('processToolUse - caps oversized LLM content but keeps structured output', async t => {
	const content = `HEAD\n${'middle\n'.repeat(MAX_TOOL_RESULT_CHARS)}TAIL`;

	setToolRegistryGetter(
		createMockToolRegistry({
			large_tool: async () => ({
				llmContent: content,
				structured: {available: true},
			}),
		}),
	);

	const result = await processToolUse(createMockToolCall('large_tool', {}));

	// At most the cap: the cut snaps to whitespace so it never splits a token.
	t.true(result.content.length <= MAX_TOOL_RESULT_CHARS);
	t.true(result.content.length > MAX_TOOL_RESULT_CHARS - 512);
	t.true(result.content.startsWith('HEAD\n'));
	t.true(result.content.endsWith('TAIL'));
	t.true(result.content.includes('Output truncated'));
	t.deepEqual(result.structuredContent, {available: true});
});

test('processToolUse - executes tool successfully with string arguments (JSON parsing)', async t => {
	const mockHandler: ToolHandler = async (args: {command: string}) => {
		return `Executed: ${args.command}`;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			execute_bash: mockHandler,
		}),
	);

	// Arguments as JSON string (simulating XML parser output)
	const toolCall: ToolCall = {
		id: 'bash-call-id',
		function: {
			name: 'execute_bash',
			arguments: {command: 'ls -la'} as Record<string, unknown>,
		},
	};

	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.tool_call_id, 'bash-call-id');
	t.is(result.role, 'tool');
	t.is(result.name, 'execute_bash');
	t.is(result.content, 'Executed: ls -la');
});

test('processToolUse - executes tool with complex nested arguments', async t => {
	const mockHandler: ToolHandler = async (args: {
		config: {nested: {value: number}};
	}) => {
		return `Value: ${args.config.nested.value}`;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			complex_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('complex_tool', {
		config: {
			nested: {
				value: 42,
			},
		},
	});

	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, 'Value: 42');
});

test('processToolUse - executes tool with array arguments', async t => {
	const mockHandler: ToolHandler = async (args: {items: string[]}) => {
		return `Items: ${args.items.join(', ')}`;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			list_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('list_tool', {
		items: ['a', 'b', 'c'],
	});

	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, 'Items: a, b, c');
});

test('processToolUse - executes tool with empty arguments', async t => {
	const mockHandler: ToolHandler = async () => {
		return 'Success';
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			no_args_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('no_args_tool', {});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, 'Success');
});

// Test processToolUse - error handling
test('processToolUse - catches and returns handler errors as tool result', async t => {
	const mockHandler: ToolHandler = async () => {
		throw new Error('Handler execution failed');
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			failing_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('failing_tool', {});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.tool_call_id, 'test-call-id');
	t.is(result.role, 'tool');
	t.is(result.name, 'failing_tool');
	t.is(result.content, 'Error: Handler execution failed');
});

test('processToolUse - catches non-Error exceptions', async t => {
	const mockHandler: ToolHandler = async () => {
		throw 'String error';
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			string_error_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('string_error_tool', {});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, 'Error: String error');
});

test('processToolUse - catches object exceptions', async t => {
	const mockHandler: ToolHandler = async () => {
		throw {message: 'Object error', code: 500};
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			object_error_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('object_error_tool', {});
	const result: ToolResult = await processToolUse(toolCall);

	t.true(result.content.startsWith('Error:'));
	t.true(result.content.includes('Object error'));
	t.true(result.content.includes('500'));
});

test('processToolUse - handles malformed JSON arguments in strict mode', async t => {
	const mockHandler: ToolHandler = async () => {
		return 'Should not reach here';
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			test_tool: mockHandler,
		}),
	);

	// Simulate malformed JSON arguments that fail strict parsing
	const toolCall: ToolCall = {
		id: 'malformed-id',
		function: {
			name: 'test_tool',
			arguments: '{invalid json}' as unknown as Record<string, unknown>,
		},
	};

	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.tool_call_id, 'malformed-id');
	t.is(result.role, 'tool');
	t.is(result.name, 'test_tool');
	t.true(result.content.includes('Error: Invalid tool arguments'));
});

// Test processToolUse - preserves tool_call_id
test('processToolUse - preserves tool_call_id in successful result', async t => {
	const mockHandler: ToolHandler = async () => 'result';

	setToolRegistryGetter(
		createMockToolRegistry({
			test_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('test_tool', {}, 'custom-call-id-123');
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.tool_call_id, 'custom-call-id-123');
});

test('processToolUse - preserves tool_call_id in error result', async t => {
	const mockHandler: ToolHandler = async () => {
		throw new Error('Failed');
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			test_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('test_tool', {}, 'error-call-id-456');
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.tool_call_id, 'error-call-id-456');
});

// Test processToolUse - async handler execution
test('processToolUse - handles async handlers correctly', async t => {
	const mockHandler: ToolHandler = async (args: {delay: number}) => {
		await new Promise(resolve => setTimeout(resolve, args.delay));
		return 'Async result';
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			async_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('async_tool', {delay: 10});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, 'Async result');
});

// Integration tests - multiple tools
test('processToolUse - handles multiple tool calls in sequence', async t => {
	let callCount = 0;
	const mockHandler: ToolHandler = async (args: {id: number}) => {
		callCount++;
		return `Call ${args.id}`;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			counter_tool: mockHandler,
		}),
	);

	const call1 = createMockToolCall('counter_tool', {id: 1}, 'call-1');
	const call2 = createMockToolCall('counter_tool', {id: 2}, 'call-2');
	const call3 = createMockToolCall('counter_tool', {id: 3}, 'call-3');

	const result1 = await processToolUse(call1);
	const result2 = await processToolUse(call2);
	const result3 = await processToolUse(call3);

	t.is(callCount, 3);
	t.is(result1.content, 'Call 1');
	t.is(result2.content, 'Call 2');
	t.is(result3.content, 'Call 3');
});

// Edge cases
test('processToolUse - handles null in arguments', async t => {
	const mockHandler: ToolHandler = async (args: {value: null}) => {
		return `Value is ${args.value}`;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			null_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('null_tool', {value: null});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, 'Value is null');
});

test('processToolUse - handles boolean arguments', async t => {
	const mockHandler: ToolHandler = async (args: {flag: boolean}) => {
		return args.flag ? 'enabled' : 'disabled';
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			bool_tool: mockHandler,
		}),
	);

	const toolCallTrue = createMockToolCall('bool_tool', {flag: true}, 'id-1');
	const toolCallFalse = createMockToolCall(
		'bool_tool',
		{flag: false},
		'id-2',
	);

	const resultTrue = await processToolUse(toolCallTrue);
	const resultFalse = await processToolUse(toolCallFalse);

	t.is(resultTrue.content, 'enabled');
	t.is(resultFalse.content, 'disabled');
});

test('processToolUse - handles numeric arguments', async t => {
	const mockHandler: ToolHandler = async (args: {
		int: number;
		float: number;
	}) => {
		return `int: ${args.int}, float: ${args.float}`;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			numeric_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('numeric_tool', {int: 42, float: 3.14});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, 'int: 42, float: 3.14');
});

test('processToolUse - handles special characters in string arguments', async t => {
	const mockHandler: ToolHandler = async (args: {text: string}) => {
		return args.text;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			text_tool: mockHandler,
		}),
	);

	const specialText = 'Hello "world"\nNew line\tTab\r\nWindows line';
	const toolCall = createMockToolCall('text_tool', {text: specialText});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, specialText);
});

// Test error message formatting
test('processToolUse - formats Error instance correctly', async t => {
	const mockHandler: ToolHandler = async () => {
		const error = new Error('Custom error message');
		error.name = 'CustomError';
		throw error;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			error_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('error_tool', {});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, 'Error: Custom error message');
});

test('processToolUse - handles undefined return value', async t => {
	const mockHandler: ToolHandler = async () => {
		return undefined as unknown as string;
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			undefined_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('undefined_tool', {});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, undefined);
});

test('processToolUse - handles empty string return value', async t => {
	const mockHandler: ToolHandler = async () => {
		return '';
	};

	setToolRegistryGetter(
		createMockToolRegistry({
			empty_tool: mockHandler,
		}),
	);

	const toolCall = createMockToolCall('empty_tool', {});
	const result: ToolResult = await processToolUse(toolCall);

	t.is(result.content, '');
});

test('processToolUse - runs a tool from the tool manager the call carries, not the process-wide set', async t => {
	setToolRegistryGetter(createMockToolRegistry({shared: async () => 'shared'}));
	const sessionTools = {
		getToolRegistry: () => ({session_only: async () => 'from the session'}),
	} as unknown as ToolManager;

	const result = await processToolUse(createMockToolCall('session_only', {}), {
		toolManager: sessionTools,
	});
	t.is(result.content, 'from the session');

	// The process-wide set is not consulted for that call, so a tool only it has is unknown.
	const unknown = await processToolUse(createMockToolCall('shared', {}), {
		toolManager: sessionTools,
	});
	t.is(unknown.content, 'Error: Unknown tool: shared');
	t.true(unknown.isError);
	// And a call that carries none still uses it.
	t.is((await processToolUse(createMockToolCall('shared', {}))).content, 'shared');
});

test('processToolUse - does not run a tool once the turn is cancelled', async t => {
	let ran = false;
	setToolRegistryGetter(() => ({
		write_file: async () => {
			ran = true;
			return 'written';
		},
	}));
	const controller = new AbortController();
	controller.abort();

	const result = await processToolUse(
		{id: 'call-1', function: {name: 'write_file', arguments: {}}},
		{abortSignal: controller.signal},
	);

	t.false(ran);
	t.is(result.tool_call_id, 'call-1');
	t.true(result.isError);
	t.regex(String(result.content), /cancelled by the user/i);
});

// ============================================================================
// External content marking
//
// A result is marked here, where the tool's declaration and the arguments of
// the call are both in hand; the message builder does the framing.
// ============================================================================

function managerFor(
	externalSource: ExternalToolSource | undefined,
	handler: () => Promise<string | StructuredToolOutput>,
): ToolManager {
	return {
		getToolRegistry: () => ({tool: handler}),
		getToolEntry: () => ({name: 'tool', externalSource}),
	} as unknown as ToolManager;
}

test('a web result carries the address the call read', async t => {
	const manager = managerFor({kind: 'web', urlArg: 'url'}, async () => 'page');

	const result = await processToolUse(
		createMockToolCall('tool', {url: 'https://example.test/page'}),
		{toolManager: manager},
	);

	t.deepEqual(result.externalSource, {
		kind: 'web',
		url: 'https://example.test/page',
	});
});

test('an MCP result carries the server that owns the tool', async t => {
	const manager = managerFor({kind: 'mcp', server: 'github'}, async () => 'issues');

	const result = await processToolUse(createMockToolCall('tool', {}), {
		toolManager: manager,
	});

	t.deepEqual(result.externalSource, {kind: 'mcp', server: 'github'});
});

test('a workspace result is not marked', async t => {
	const manager = managerFor(undefined, async () => 'file contents');

	const result = await processToolUse(createMockToolCall('tool', {}), {
		toolManager: manager,
	});

	t.is(result.externalSource, undefined);
});

test('a failed external call is marked: the failure text is the source', async t => {
	// An MCP server's error message is the server's text, and a fetch failure
	// quotes the URL it could not reach, so a failure is framed like output.
	const manager = managerFor({kind: 'web', urlArg: 'url'}, async () => {
		throw new Error('Failed to fetch URL: connection refused');
	});

	const result = await processToolUse(
		createMockToolCall('tool', {url: 'https://example.test/page'}),
		{toolManager: manager},
	);

	t.true(result.isError);
	t.deepEqual(result.externalSource, {
		kind: 'web',
		url: 'https://example.test/page',
	});
});

test('a failure the handler reports instead of throwing is marked too', async t => {
	// Same call, the other failure style: a handler that returns
	// `{llmContent, isError}` rather than throwing.
	const manager = managerFor({kind: 'mcp', server: 'github'}, async () => ({
		llmContent: 'Error: server exploded',
		isError: true,
	}));

	const result = await processToolUse(createMockToolCall('tool', {}), {
		toolManager: manager,
	});

	t.true(result.isError);
	t.deepEqual(result.externalSource, {kind: 'mcp', server: 'github'});
});

test('a handler can declare that this answer came from outside the workspace', async t => {
	// `agent` does this when the subagent read a page: the tool is not an
	// external source, but this particular answer is.
	const manager = managerFor(undefined, async () => ({
		llmContent: 'summary of the page',
		externalSource: {kind: 'subagent' as const},
	}));

	const result = await processToolUse(createMockToolCall('tool', {}), {
		toolManager: manager,
	});

	t.deepEqual(result.externalSource, {kind: 'subagent'});
});

test('processToolUse - preserves an abort-aware handler error', async t => {
	let handlerStarted!: () => void;
	const started = new Promise<void>(resolve => {
		handlerStarted = resolve;
	});
	setToolRegistryGetter(() => ({
		abort_aware_tool: async (_args, options) => {
			handlerStarted();
			return await new Promise<never>((_resolve, reject) => {
				options?.abortSignal?.addEventListener(
					'abort',
					() => reject(options.abortSignal?.reason),
					{once: true},
				);
			});
		},
	}));
	const controller = new AbortController();
	const pending = processToolUse(createMockToolCall('abort_aware_tool', {}), {
		abortSignal: controller.signal,
	});

	await started;
	controller.abort();
	const result = await pending;

	t.true(result.isError);
	t.regex(String(result.content), /aborted/i);
	t.notRegex(String(result.content), /cancelled by the user/i);
});

test('processToolUse - reports an in-flight handler result after cancellation', async t => {
	let finishHandler!: (value: string) => void;
	let handlerStarted!: () => void;
	const started = new Promise<void>(resolve => {
		handlerStarted = resolve;
	});
	const handlerResult = new Promise<string>(resolve => {
		finishHandler = resolve;
	});
	setToolRegistryGetter(() => ({
		slow_tool: async () => {
			handlerStarted();
			return await handlerResult;
		},
	}));
	const controller = new AbortController();
	let settled = false;
	const pending = processToolUse(createMockToolCall('slow_tool', {}), {
		abortSignal: controller.signal,
	}).then(result => {
		settled = true;
		return result;
	});

	await started;
	controller.abort();
	await new Promise<void>(resolve => setImmediate(resolve));
	t.false(settled, 'waits for a non-abort-aware in-flight handler to finish');
	finishHandler('completed after cancellation');
	const result = await pending;

	t.is(result.isError, undefined);
	t.is(result.content, 'completed after cancellation');
});

test('processToolUse - preserves a handler failure after cancellation', async t => {
	let failHandler!: (error: Error) => void;
	let handlerStarted!: () => void;
	const started = new Promise<void>(resolve => {
		handlerStarted = resolve;
	});
	const handlerResult = new Promise<string>((_resolve, reject) => {
		failHandler = reject;
	});
	setToolRegistryGetter(() => ({
		write_tool: async () => {
			handlerStarted();
			return await handlerResult;
		},
	}));
	const controller = new AbortController();
	const pending = processToolUse(createMockToolCall('write_tool', {}), {
		abortSignal: controller.signal,
	});

	await started;
	controller.abort();
	failHandler(new Error('write failed after side effect'));
	const result = await pending;

	t.true(result.isError);
	t.regex(String(result.content), /write failed after side effect/);
	t.notRegex(String(result.content), /cancelled by the user/i);
});

// ============================================================================
// Rewind checkpoints
// ============================================================================

async function rewindFixture(handlers: Record<string, ToolHandler>) {
	const fs = await import('node:fs');
	const path = await import('node:path');
	const {getSessionTimeline} = await import('@/services/rewind');
	fs.mkdirSync(path.join(process.cwd(), '.test-temp'), {recursive: true});
	const dir = fs.mkdtempSync(
		path.join(process.cwd(), '.test-temp', 'handler-rewind-'),
	);
	const sessionId = path.basename(dir);
	const toolManager = {
		getToolRegistry: () => handlers,
		getToolEntry: () => undefined,
		isReadOnly: () => false,
	} as unknown as ToolManager;
	return {
		dir,
		timeline: getSessionTimeline(sessionId, dir)!,
		run: (call: ToolCall) =>
			processToolUse(call, {
				toolManager,
				sessionId,
				turnId: 'turn-1',
				workingDirectory: dir,
			}),
		write: (file: string, text: string) =>
			fs.writeFileSync(path.join(dir, file), text),
		cleanup: () => fs.rmSync(dir, {recursive: true, force: true}),
	};
}

test('processToolUse - a failed edit leaves no rewind checkpoint', async t => {
	const fixture = await rewindFixture({
		string_replace: async () => {
			throw new Error('old_str not found');
		},
		write_file: async () => ({llmContent: 'refused', isError: true}),
	});
	try {
		fixture.write('user.txt', 'v1');
		const edit = await fixture.run(
			createMockToolCall('string_replace', {path: 'user.txt'}),
		);
		const create = await fixture.run(
			createMockToolCall('write_file', {path: 'nope.txt'}),
		);
		t.true(edit.isError);
		t.true(create.isError);
		t.deepEqual(await fixture.timeline.list(), []);
	} finally {
		fixture.cleanup();
	}
});

test('processToolUse - a partly applied edit that fails can still be rewound', async t => {
	const fixture = await rewindFixture({
		string_replace: async () => {
			fixture.write('user.txt', 'half');
			throw new Error('disk full');
		},
	});
	try {
		fixture.write('user.txt', 'v1');
		await fixture.run(
			createMockToolCall('string_replace', {path: 'user.txt'}),
		);
		const [entry] = await fixture.timeline.list();
		t.deepEqual(entry?.filesChanged, ['user.txt']);
		t.deepEqual(await fixture.timeline.describeRevert(entry!.id), {
			restore: ['user.txt'],
			remove: [],
			keep: [],
		});
	} finally {
		fixture.cleanup();
	}
});
