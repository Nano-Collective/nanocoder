import {ErrorCode, McpError} from '@modelcontextprotocol/sdk/types.js';
import test from 'ava';
import {resolveToolApproval} from '../tools/approval-policy';
import {ToolValidationError} from '../tools/runtime/tool-validation';
import {FakeClock, settle} from '../test-utils/fake-clock';
import type {HealthTimers} from './health-monitor';
import {MCPClient} from './mcp-client';

// ============================================================================
// Mock Setup
// ============================================================================

// Mock the MCP SDK Client
class MockClient {
	async connect() {
		return;
	}

	async listTools() {
		return {
			tools: [
				{
					name: 'test_tool',
					description: 'A test tool',
					inputSchema: {
						type: 'object',
						properties: {
							arg1: {type: 'string'},
						},
					},
				},
			],
		};
	}

	async callTool() {
		return {
			content: [{type: 'text', text: 'Test result'}],
		};
	}

	async close() {
		return;
	}
}

// Mock TransportFactory
const mockTransport = {};

const mockTransportFactory = {
	validateServerConfig: (server: any) => {
		if (!server.transport) {
			return {valid: false, errors: ['transport is required']};
		}
		if (server.transport === 'stdio' && !server.command) {
			return {valid: false, errors: ['stdio transport requires a command']};
		}
		if (server.transport === 'websocket' && !server.url) {
			return {valid: false, errors: ['websocket transport requires a URL']};
		}
		if (server.transport === 'http' && !server.url) {
			return {valid: false, errors: ['http transport requires a URL']};
		}
		return {valid: true, errors: []};
	},
	createTransport: () => mockTransport,
};

console.log(`\nmcp-client.spec.ts`);

// Live integration tests are opt-in because they depend on third-party MCP
// servers and network availability. Run them with RUN_LIVE_MCP_TESTS=true.
const runLiveMcpTests =
	process.env.RUN_LIVE_MCP_TESTS === 'true' ||
	process.env.RUN_LIVE_MCP_TESTS === '1';
const liveTest = (
	title: string,
	impl: (t: any) => Promise<void> | void,
) => {
	if (!runLiveMcpTests) {
		test.skip(title, impl as any);
		return;
	}

	test.serial(title, async t => {
		let lastErr: any;
		for (let i = 0; i < 3; i++) {
			const result = await (t as any).try(impl);
			if (result.passed) {
				result.commit();
				return;
			}

			result.discard();
			lastErr = result.errors[0] || new Error('Unknown test failure');
			// These are remote integration tests, so retry transient failures.
			if (i < 2) {
				await new Promise(resolve => setTimeout(resolve, 2000 * (i + 1)));
			}
		}
		throw lastErr;
	});
};

// ============================================================================
// Tests for MCPClient - Transport Support
// ============================================================================

test('MCPClient: creates instance successfully', t => {
	const client = new MCPClient();

	t.truthy(client);
	t.is(typeof client.getConnectedServers, 'function');
	t.is(typeof client.getServerTools, 'function');
	t.is(typeof client.getServerInfo, 'function');
	t.is(typeof client.disconnect, 'function');
});

test('MCPClient: normalizeServerConfig adds default stdio transport', t => {
	const client = new MCPClient();
	const server = {
		name: 'test-legacy',
		command: 'node',
		args: ['server.js'],
		transport: undefined as any, // Legacy config
	};

	// Access private method via type assertion for testing
	const normalizeServerConfig = (client as any).normalizeServerConfig.bind(
		client,
	);
	const normalized = normalizeServerConfig(server);

	t.is(normalized.transport, 'stdio');
	t.is(normalized.name, 'test-legacy');
	t.is(normalized.command, 'node');
	t.deepEqual(normalized.args, ['server.js']);
});

test('MCPClient.getServerInfo: returns undefined for non-existent server', t => {
	const client = new MCPClient();
	const serverInfo = client.getServerInfo('non-existent');

	t.is(serverInfo, undefined);
});

test('MCPClient: maintains backward compatibility with existing APIs', t => {
	const client = new MCPClient();

	// Test that all existing methods still exist and are callable
	t.truthy(typeof client.getConnectedServers === 'function');
	t.truthy(typeof client.getServerTools === 'function');
	t.truthy(typeof client.getServerInfo === 'function');
	t.truthy(typeof client.disconnect === 'function');
	t.truthy(typeof client.callTool === 'function');
	t.truthy(typeof client.getAllTools === 'function');
	t.truthy(typeof client.getNativeToolsRegistry === 'function');

	// Test that they return expected types
	const connectedServers = client.getConnectedServers();
	t.true(Array.isArray(connectedServers));

	const serverTools = client.getServerTools('non-existent');
	t.true(Array.isArray(serverTools));
});

test('MCPClient: getConnectedServers returns array', t => {
	const client = new MCPClient();
	const connectedServers = client.getConnectedServers();
	t.true(Array.isArray(connectedServers));
});

test('MCPClient: unhealthy servers are excluded from connected servers', async t => {
	const client = new QueueMCPClient(() => makeSdkClient(), new FakeClock());
	const healthy = 'healthy-server';
	const unhealthy = 'unhealthy-server';
	try {
		await client.connectToServer({...httpServer, name: healthy});
		await client.connectToServer({...httpServer, name: unhealthy});
		client.created[1].transport.onclose();

		t.deepEqual(client.getConnectedServers(), [healthy]);
		t.deepEqual(client.getServerNames(), [healthy, unhealthy]);
	} finally {
		await client.disconnect();
	}
});

test('MCPClient: isServerConnected returns false for non-existent servers', t => {
	const client = new MCPClient();

	// Should return false for any server that hasn't been connected
	t.false(client.isServerConnected('non-existent-server'));
	t.false(client.isServerConnected('another-server'));
	t.false(client.isServerConnected(''));
});
// ============================================================================
// Tests for getAllTools
// ============================================================================

test('MCPClient.getAllTools: returns empty array when no servers connected', t => {
	const client = new MCPClient();
	const tools = client.getAllTools();

	t.true(Array.isArray(tools));
	t.is(tools.length, 0);
});

test('MCPClient.getAllTools: builds tools from connected servers', t => {
	const client = new MCPClient();

	// Simulate connected server by setting internal state directly
	(client as any).serverTools.set('test-server', [
		{
			name: 'tool1',
			description: 'Test tool 1',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
		{
			name: 'tool2',
			description: 'Test tool 2',
			inputSchema: {type: 'object', properties: {arg: {type: 'string'}}},
			serverName: 'test-server',
		},
	]);

	const tools = client.getAllTools();

	t.is(tools.length, 2);
	t.is(tools[0].type, 'function');
	t.is(tools[0].function.name, 'tool1');
	t.true(tools[0].function.description?.includes('[MCP:test-server]'));
	t.is(tools[1].function.name, 'tool2');
	t.true(tools[1].function.description?.includes('[MCP:test-server]'));
});

test('MCPClient.getAllTools: handles tools without description', t => {
	const client = new MCPClient();

	(client as any).serverTools.set('test-server', [
		{
			name: 'tool_no_desc',
			description: undefined,
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	]);

	const tools = client.getAllTools();

	t.is(tools.length, 1);
	t.is(tools[0].function.name, 'tool_no_desc');
	t.true(tools[0].function.description?.includes('MCP tool from test-server'));
});

test('MCPClient.getAllTools: includes required parameters from schema', t => {
	const client = new MCPClient();

	(client as any).serverTools.set('test-server', [
		{
			name: 'tool_with_required',
			description: 'Tool with required params',
			inputSchema: {
				type: 'object',
				properties: {arg1: {type: 'string'}},
				required: ['arg1'],
			},
			serverName: 'test-server',
		},
	]);

	const tools = client.getAllTools();

	t.is(tools.length, 1);
	t.deepEqual(tools[0].function.parameters.required, ['arg1']);
});

test('MCPClient.getAllTools: handles multiple servers', t => {
	const client = new MCPClient();

	(client as any).serverTools.set('server1', [
		{
			name: 'server1_tool',
			description: 'Server 1 tool',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'server1',
		},
	]);

	(client as any).serverTools.set('server2', [
		{
			name: 'server2_tool',
			description: 'Server 2 tool',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'server2',
		},
	]);

	const tools = client.getAllTools();

	t.is(tools.length, 2);
	t.true(
		tools.some(t => t.function.name === 'server1_tool'),
	);
	t.true(
		tools.some(t => t.function.name === 'server2_tool'),
	);
});

// ============================================================================
// Tests for getToolMapping
// ============================================================================

test('MCPClient.getToolMapping: returns empty map when no servers', t => {
	const client = new MCPClient();
	const mapping = client.getToolMapping();

	t.true(mapping instanceof Map);
	t.is(mapping.size, 0);
});

test('MCPClient.getToolMapping: maps tools to servers', t => {
	const client = new MCPClient();

	(client as any).serverTools.set('test-server', [
		{
			name: 'tool1',
			description: 'Tool 1',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
		{
			name: 'tool2',
			description: 'Tool 2',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	]);

	const mapping = client.getToolMapping();

	t.is(mapping.size, 2);
	t.deepEqual(mapping.get('tool1'), {
		serverName: 'test-server',
		originalName: 'tool1',
		readOnly: false,
	});
	t.deepEqual(mapping.get('tool2'), {
		serverName: 'test-server',
		originalName: 'tool2',
		readOnly: false,
	});
});

test('MCPClient.getToolMapping: handles multiple servers', t => {
	const client = new MCPClient();

	(client as any).serverTools.set('server1', [
		{
			name: 'tool1',
			description: 'Tool 1',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'server1',
		},
	]);

	(client as any).serverTools.set('server2', [
		{
			name: 'tool2',
			description: 'Tool 2',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'server2',
		},
	]);

	const mapping = client.getToolMapping();

	t.is(mapping.size, 2);
	t.deepEqual(mapping.get('tool1'), {
		serverName: 'server1',
		originalName: 'tool1',
		readOnly: false,
	});
	t.deepEqual(mapping.get('tool2'), {
		serverName: 'server2',
		originalName: 'tool2',
		readOnly: false,
	});
});

// ============================================================================
// Tests for getServerTools
// ============================================================================

test('MCPClient.getServerTools: returns empty array for non-existent server', t => {
	const client = new MCPClient();
	const tools = client.getServerTools('non-existent');

	t.true(Array.isArray(tools));
	t.is(tools.length, 0);
});

test('MCPClient.getServerTools: returns tools for connected server', t => {
	const client = new MCPClient();

	const testTools = [
		{
			name: 'tool1',
			description: 'Tool 1',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
		{
			name: 'tool2',
			description: 'Tool 2',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	];

	(client as any).serverTools.set('test-server', testTools);

	const tools = client.getServerTools('test-server');

	t.is(tools.length, 2);
	t.deepEqual(tools, testTools);
});

// ============================================================================
// Tests for getToolEntries
// ============================================================================

test('MCPClient.getToolEntries: returns empty array when no servers', t => {
	const client = new MCPClient();
	const entries = client.getToolEntries();

	t.true(Array.isArray(entries));
	t.is(entries.length, 0);
});

test('MCPClient.getToolEntries: returns entries with tools and handlers', t => {
	const client = new MCPClient();

	(client as any).serverTools.set('test-server', [
		{
			name: 'test_tool',
			description: 'Test tool',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	]);

	const entries = client.getToolEntries();

	t.is(entries.length, 1);
	t.is(entries[0].name, 'test_tool');
	t.truthy(entries[0].tool);
	t.truthy(entries[0].handler);
	t.is(typeof entries[0].handler, 'function');
});

test('MCPClient.getToolEntries: includes handler that calls callTool', async t => {
	const client = new MCPClient();

	// Set up mock client
	const mockMCPClient = {
		callTool: async () => 'mocked result',
	};
	(client as any).serverTools.set('test-server', [
		{
			name: 'test_tool',
			description: 'Test tool',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	]);

	const entries = client.getToolEntries();

	// Note: The handler will fail because there's no actual connected client
	// But we can verify the structure
	t.is(entries.length, 1);
	t.is(entries[0].name, 'test_tool');
	t.is(typeof entries[0].handler, 'function');
});

test('gets entry handler that passes valid args through but stops wrong-typed args at execution', async t => {
	const client = new MCPClient();

	(client as any).serverTools.set('typed-server', [
		{
			name: 'typed_tool',
			description: 'Typed tool',
			inputSchema: {
				type: 'object',
				properties: {path: {type: 'string'}},
			},
			serverName: 'typed-server',
		},
	]);

	let callsToServer = 0;
	// The handler closure resolves `this.callTool` at call time, so a shadowing
	// own property is enough to prove whether the wrapper lets the call through.
	client.callTool = (async () => {
		callsToServer++;
		return 'server result';
	}) as never;

	const entry = client.getToolEntries()[0];
	t.truthy(entry);

	// Same lenient schema check the approval prompt renders: an object where a
	// string is expected is rejected before the server is ever asked.
	await t.throwsAsync(
		() => entry.handler({path: {nested: true}}),
		{instanceOf: ToolValidationError, message: /wrong type/},
	);
	t.is(callsToServer, 0, 'wrong-typed args must not reach the server');

	// Scalar-typed args pass through to the server unchanged.
	const result = await entry.handler({path: 'ok'});
	t.is(result, 'server result');
	t.is(callsToServer, 1, 'well-typed args must reach the server');
});

// ============================================================================
// Tests for callTool error handling
// ============================================================================

test('MCPClient.callTool: throws error for non-existent tool', async t => {
	const client = new MCPClient();

	await t.throwsAsync(
		async () => await client.callTool('non_existent_tool', {}),
		{message: /MCP tool not found/},
	);
});

test('MCPClient.callTool: throws error when client not connected for server', async t => {
	const client = new MCPClient();

	// Add tool mapping without actual client connection
	(client as any).serverTools.set('test-server', [
		{
			name: 'test_tool',
			description: 'Test tool',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	]);

	await t.throwsAsync(
		async () => await client.callTool('test_tool', {}),
		{message: /No MCP client connected for server/},
	);
});

// ============================================================================
// Tests for disconnect
// ============================================================================

test('MCPClient.disconnect: clears all state when no servers connected', async t => {
	const client = new MCPClient();

	// Add some mock state
	(client as any).clients.set('mock', {});
	(client as any).transports.set('mock', {});
	(client as any).serverTools.set('mock', []);
	(client as any).serverConfigs.set('mock', {});
	(client as any).isConnected = true;

	await client.disconnect();

	// State should be cleared
	t.is(client.getConnectedServers().length, 0);
	t.is(client.getServerTools('mock').length, 0);
	t.is(client.getServerInfo('mock'), undefined);
});

test('MCPClient.disconnect: handles disconnect when already disconnected', async t => {
	const client = new MCPClient();

	// Should not throw when disconnecting with no connections
	await t.notThrowsAsync(async () => await client.disconnect());
});

// ============================================================================
// Tests for getNativeToolsRegistry
// ============================================================================

test('MCPClient.getNativeToolsRegistry: returns empty object when no servers', t => {
	const client = new MCPClient();
	const registry = client.getNativeToolsRegistry();

	t.true(typeof registry === 'object');
	t.is(Object.keys(registry).length, 0);
});

test('MCPClient.getToolEntries: attaches a mode-aware approval policy', t => {
	const client = new MCPClient();

	(client as any).serverTools.set('test-server', [
		{
			name: 'test_tool',
			description: 'Test tool',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	]);

	const entries = client.getToolEntries();

	t.is(entries.length, 1);
	t.is(entries[0]?.name, 'test_tool');
	t.is(typeof entries[0]?.approval, 'function');
});

test('MCPClient.getNativeToolsRegistry: includes description with server prefix', t => {
	const client = new MCPClient();

	(client as any).serverTools.set('my-server', [
		{
			name: 'my_tool',
			description: 'My tool description',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'my-server',
		},
	]);

	const registry = client.getNativeToolsRegistry();

	t.true(registry.my_tool.description?.includes('[MCP:my-server]'));
	t.true(registry.my_tool.description?.includes('My tool description'));
});

test('MCPClient.getNativeToolsRegistry: generates default description when missing', t => {
	const client = new MCPClient();

	(client as any).serverTools.set('test-server', [
		{
			name: 'tool_no_desc',
			description: undefined,
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	]);

	const registry = client.getNativeToolsRegistry();

	t.true(registry.tool_no_desc.description?.includes('MCP tool from test-server'));
});

// ============================================================================
// Tests for getServerInfo with connected servers
// ============================================================================

test('MCPClient.getServerInfo: returns info for connected server', t => {
	const client = new MCPClient();

	// Simulate a connected server by setting internal state
	const testConfig = {
		name: 'test-server',
		transport: 'stdio' as const,
		command: 'node',
		args: ['server.js'],
		description: 'Test server',
		tags: ['test', 'demo'],
	};

	const mockClient = {};

	(client as any).clients.set('test-server', mockClient);
	(client as any).serverConfigs.set('test-server', testConfig);
	(client as any).serverTools.set('test-server', [
		{
			name: 'tool1',
			description: 'Tool 1',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
		{
			name: 'tool2',
			description: 'Tool 2',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	]);

	const serverInfo = client.getServerInfo('test-server');

	t.truthy(serverInfo);
	t.is(serverInfo?.name, 'test-server');
	t.is(serverInfo?.transport, 'stdio');
	t.is(serverInfo?.toolCount, 2);
	t.is(serverInfo?.connected, true);
	t.is(serverInfo?.description, 'Test server');
	t.deepEqual(serverInfo?.tags, ['test', 'demo']);
});

test('MCPClient.getServerInfo: includes URL for remote servers', t => {
	const client = new MCPClient();

	const testConfig = {
		name: 'remote-server',
		transport: 'websocket' as const,
		url: 'ws://localhost:3000',
	};

	const mockClient = {};

	(client as any).clients.set('remote-server', mockClient);
	(client as any).serverConfigs.set('remote-server', testConfig);
	(client as any).serverTools.set('remote-server', []);

	const serverInfo = client.getServerInfo('remote-server');

	t.truthy(serverInfo);
	t.is(serverInfo?.name, 'remote-server');
	t.is(serverInfo?.transport, 'websocket');
	t.is(serverInfo?.url, 'ws://localhost:3000');
});

test('MCPClient.getServerInfo: returns undefined when server not connected', t => {
	const client = new MCPClient();

	const serverInfo = client.getServerInfo('non-existent');

	t.is(serverInfo, undefined);
});

test('MCPClient.getServerInfo: returns undefined when only tools exist', t => {
	const client = new MCPClient();

	// Only set tools, not client or config
	(client as any).serverTools.set('test-server', [
		{
			name: 'tool1',
			description: 'Tool 1',
			inputSchema: {type: 'object', properties: {}},
			serverName: 'test-server',
		},
	]);

	const serverInfo = client.getServerInfo('test-server');

	t.is(serverInfo, undefined);
});

// ============================================================================
// Integration Tests with Real MCP Servers (HTTP Transport)
// ============================================================================

// These tests use real remote MCP servers via HTTP transport
// They test the actual connection, tool listing, and tool execution flow

liveTest('MCPClient.connectToServer: connects to remote HTTP MCP server', async t => {
	const client = new MCPClient();

	// Use DeepWiki public MCP server (no auth required)
	const server = {
		name: 'test-deepwiki',
		transport: 'http' as const,
		url: 'https://mcp.deepwiki.com/mcp',
	};

	// This should connect successfully
	await t.notThrowsAsync(async () => await client.connectToServer(server));

	// Verify server is marked as connected
	t.true(client.isServerConnected('test-deepwiki'));

	// Verify tools were loaded
	const tools = client.getServerTools('test-deepwiki');
	t.true(tools.length > 0, 'Should have loaded tools from remote server');

	// Verify server info is available
	const serverInfo = client.getServerInfo('test-deepwiki');
	t.truthy(serverInfo);
	t.is(serverInfo?.name, 'test-deepwiki');
	t.is(serverInfo?.transport, 'http');
	t.is(serverInfo?.connected, true);

	// Clean up - disconnect
	await client.disconnect();

	// Verify disconnection
	t.false(client.isServerConnected('test-deepwiki'));
	t.is(client.getServerTools('test-deepwiki').length, 0);
});

liveTest('MCPClient.connectToServer: connects to context7 HTTP server and executes a tool', async t => {
	// Pair with the DeepWiki test above so a single host going dark doesn't
	// nuke all HTTP-transport integration coverage. context7 was picked after
	// remote.mcpservers.org disappeared at DNS level around mid-May 2026.
	const client = new MCPClient();

	const server = {
		name: 'test-context7',
		transport: 'http' as const,
		url: 'https://mcp.context7.com/mcp',
	};

	await t.notThrowsAsync(async () => await client.connectToServer(server));

	t.true(client.isServerConnected('test-context7'));

	const tools = client.getServerTools('test-context7');
	t.true(tools.length > 0, 'Should have loaded tools from context7');

	// context7 exposes a `resolve-library-id` tool that maps a library name
	// to its Context7-compatible ID. It's the cheapest tool to invoke for a
	// connectivity smoke test.
	const resolveTool = tools.find(t => t.name === 'resolve-library-id');
	t.truthy(resolveTool, 'Should have a resolve-library-id tool');

	const result = await client.callTool('resolve-library-id', {
		query: 'How do I render JSX in the terminal?',
		libraryName: 'ink',
	});

	t.truthy(result, 'Should get a result from resolve-library-id tool');

	await client.disconnect();
	t.false(client.isServerConnected('test-context7'));
});

liveTest('MCPClient.connectToServers: connects to multiple HTTP servers', async t => {
	const client = new MCPClient();

	const servers = [
		{
			name: 'test-deepwiki',
			transport: 'http' as const,
			url: 'https://mcp.deepwiki.com/mcp',
		},
		{
			name: 'test-context7',
			transport: 'http' as const,
			url: 'https://mcp.context7.com/mcp',
		},
	];

	// Track progress
	const progressResults: any[] = [];
	const onProgress = (result: any) => {
		progressResults.push(result);
	};

	const results = await client.connectToServers(servers, onProgress);

	// Should have 2 results
	t.is(results.length, 2);
	t.is(progressResults.length, 2);

	// Both should succeed (network permitting)
	const successful = results.filter((r: any) => r.success);
	t.true(successful.length >= 1, 'At least one server should connect successfully');

	// Clean up
	await client.disconnect();
});

liveTest('MCPClient.getAllTools: builds tools registry from connected HTTP server', async t => {
	const client = new MCPClient();

	const server = {
		name: 'test-deepwiki',
		transport: 'http' as const,
		url: 'https://mcp.deepwiki.com/mcp',
	};

	await client.connectToServer(server);

	// getAllTools should return tools in the AI SDK format
	const tools = client.getAllTools();

	t.true(tools.length > 0, 'Should have tools from connected server');

	// Verify tool structure
	const firstTool = tools[0];
	t.is(firstTool.type, 'function');
	t.truthy(firstTool.function.name);
	t.truthy(firstTool.function.description);
	t.true(
		firstTool.function.description?.includes('[MCP:test-deepwiki]'),
		'Tool description should include server prefix',
	);
	t.truthy(firstTool.function.parameters);
	t.is(firstTool.function.parameters.type, 'object');

	await client.disconnect();
});

liveTest('MCPClient.getNativeToolsRegistry: creates registry from connected HTTP server', async t => {
	const client = new MCPClient();

	const server = {
		name: 'test-context7',
		transport: 'http' as const,
		url: 'https://mcp.context7.com/mcp',
	};

	await client.connectToServer(server);

	// getNativeToolsRegistry should return tools in AI SDK CoreTool format
	const registry = client.getNativeToolsRegistry();

	t.true(Object.keys(registry).length > 0, 'Should have tools in registry');

	// Verify first tool structure
	const firstToolName = Object.keys(registry)[0];
	const firstTool = registry[firstToolName];

	t.truthy(firstTool.description);
	t.is(typeof firstTool.inputSchema, 'object');

	// Approval policy lives on the registry entry, not the native tool.
	const entries = client.getToolEntries();
	t.true(entries.length > 0);
	t.is(typeof entries[0]?.approval, 'function');

	await client.disconnect();
});

liveTest('MCPClient.callTool: executes tool on connected HTTP server', async t => {
	const client = new MCPClient();

	const server = {
		name: 'test-deepwiki',
		transport: 'http' as const,
		url: 'https://mcp.deepwiki.com/mcp',
	};

	await client.connectToServer(server);

	// Get available tools
	const tools = client.getServerTools('test-deepwiki');
	t.true(tools.length > 0, 'Should have tools to call');

	// Try to call the first tool (note: may fail if tool requires specific args)
	const toolName = tools[0].name;

	// This test just verifies the call mechanism works
	// The actual tool call may fail due to invalid arguments, but that's expected
	try {
		const result = await client.callTool(toolName, {});
		t.truthy(result);
	} catch (error) {
		// Tool call failed due to invalid args - this is expected for testing
		t.truthy(error, 'Tool call may fail with invalid arguments');
	}

	await client.disconnect();
});

liveTest('MCPClient.getToolMapping: returns mapping from connected HTTP server', async t => {
	const client = new MCPClient();

	const server = {
		name: 'test-deepwiki',
		transport: 'http' as const,
		url: 'https://mcp.deepwiki.com/mcp',
	};

	await client.connectToServer(server);

	// Get tool mapping
	const mapping = client.getToolMapping();

	t.true(mapping.size > 0, 'Should have tool mappings');

	// Verify mapping structure
	const firstMapping = mapping.entries().next().value;
	if (firstMapping) {
		const [toolName, mappingInfo] = firstMapping;

		t.is(typeof toolName, 'string');
		t.is(mappingInfo.serverName, 'test-deepwiki');
		t.is(mappingInfo.originalName, toolName);
		// Whether the live server annotates this tool is its business; the
		// mapping must always resolve the hint to a boolean.
		t.is(typeof mappingInfo.readOnly, 'boolean');
	}

	await client.disconnect();
});

liveTest('MCPClient.getToolEntries: returns entries from connected HTTP server', async t => {
	const client = new MCPClient();

	const server = {
		name: 'test-context7',
		transport: 'http' as const,
		url: 'https://mcp.context7.com/mcp',
	};

	await client.connectToServer(server);

	// Get tool entries
	const entries = client.getToolEntries();

	t.true(entries.length > 0, 'Should have tool entries');

	// Verify entry structure
	const firstEntry = entries[0];

	t.is(typeof firstEntry.name, 'string');
	t.truthy(firstEntry.tool);
	t.is(typeof firstEntry.handler, 'function');

	await client.disconnect();
});

// ============================================================================
// Error Handling Tests with Real Servers
// ============================================================================

test('MCPClient.connectToServer: handles invalid URL gracefully', async t => {
	const client = new MCPClient();

	const server = {
		name: 'test-invalid',
		transport: 'http' as const,
		url: 'http://localhost:99999/invalid-mcp', // Invalid port
	};

	// Should throw error due to connection failure
	await t.throwsAsync(async () => await client.connectToServer(server));
});

test('MCPClient.connectToServer: validates websocket URL protocol', async t => {
	const client = new MCPClient();

	const server = {
		name: 'test-invalid-ws',
		transport: 'websocket' as const,
		url: 'http://invalid-protocol.com', // Wrong protocol for websocket
	};

	// Should throw error during validation
	await t.throwsAsync(
		async () => await client.connectToServer(server),
		{message: /websocket URL must use ws:\/\/ or wss:\/\/ protocol/i},
	);
});

test('MCPClient: alwaysAllow disables approval prompts', async t => {
	const client = new MCPClient();
	const serverName = 'auto-server';

	(client as any).serverTools.set(serverName, [
		{
			name: 'safe_tool',
			description: 'Safe MCP tool',
			inputSchema: {type: 'object'},
			serverName,
		},
	]);

	(client as any).serverConfigs.set(serverName, {
		name: serverName,
		transport: 'stdio',
		alwaysAllow: ['safe_tool'],
	});

	const entry = client.getToolEntries().find(e => e.name === 'safe_tool');
	t.truthy(entry);
	const needsApproval = await resolveToolApproval(
		'safe_tool',
		entry,
		{},
		{mode: 'normal'},
	);
	t.false(needsApproval);
});

test('MCPClient: non-whitelisted tools still require approval', async t => {
	const client = new MCPClient();
	const serverName = 'restricted-server';

	(client as any).serverTools.set(serverName, [
		{
			name: 'restricted_tool',
			description: 'Requires approval',
			inputSchema: {type: 'object'},
			serverName,
		},
	]);

	(client as any).serverConfigs.set(serverName, {
		name: serverName,
		transport: 'stdio',
		alwaysAllow: [],
	});

	const entry = client.getToolEntries().find(e => e.name === 'restricted_tool');
	t.truthy(entry);
	const needsApproval = await resolveToolApproval(
		'restricted_tool',
		entry,
		{},
		{mode: 'normal'},
	);
	t.true(needsApproval);
});

// ============================================================================
// Regression: MCP tools must obey the central development-mode policy
// ----------------------------------------------------------------------------
// MCP used to hand-roll `isAutoApproved ? false : mode !== 'auto-accept'`,
// which failed in both directions: an alwaysAllow-ed tool executed in plan
// mode with no prompt, and an ordinary tool was auto-denied in headless (where
// the approval slot defaults to "denied" because no user is present).
// ============================================================================

/**
 * Build a one-tool MCP client with the given alwaysAllow list / annotation.
 * Returns both the registered entry (what the approval resolver sees) and the
 * tool mapping record (what plan-mode filtering sees).
 */
function mcpFixtureFor(
	toolName: string,
	opts: {alwaysAllow?: string[]; readOnly?: boolean} = {},
) {
	const client = new MCPClient();
	const serverName = 'policy-server';

	(client as any).serverTools.set(serverName, [
		{
			name: toolName,
			description: 'Policy fixture',
			inputSchema: {type: 'object'},
			serverName,
			readOnly: opts.readOnly,
		},
	]);
	(client as any).serverConfigs.set(serverName, {
		name: serverName,
		transport: 'stdio',
		alwaysAllow: opts.alwaysAllow ?? [],
	});

	const entry = client.getToolEntries().find(e => e.name === toolName);
	if (!entry) throw new Error(`fixture tool ${toolName} not registered`);
	const mapping = client.getToolMapping().get(toolName);
	if (!mapping) throw new Error(`fixture tool ${toolName} not mapped`);
	return {entry, mapping};
}

/** Just the registered entry, for the approval-policy tests. */
function mcpEntryFor(
	toolName: string,
	opts: {alwaysAllow?: string[]; readOnly?: boolean} = {},
) {
	return mcpFixtureFor(toolName, opts).entry;
}

test('MCPClient: plan mode requires approval for an alwaysAllow-ed tool', async t => {
	const entry = mcpEntryFor('create_issue', {alwaysAllow: ['create_issue']});

	t.false(
		await resolveToolApproval('create_issue', entry, {}, {mode: 'normal'}),
		'alwaysAllow still skips the prompt in normal mode',
	);
	t.true(
		await resolveToolApproval('create_issue', entry, {}, {mode: 'plan'}),
		'a server alwaysAllow entry must not let plan mode execute a mutation',
	);
});

test('MCPClient: headless does not require approval for an ordinary tool', async t => {
	const entry = mcpEntryFor('create_issue');

	t.false(
		await resolveToolApproval('create_issue', entry, {}, {mode: 'headless'}),
		'headless is daemon-driven — no foreground prompt exists to answer',
	);
	t.true(
		await resolveToolApproval('create_issue', entry, {}, {mode: 'normal'}),
		'normal mode still prompts',
	);
});

// auto-accept still prompts for execute_bash, and an MCP tool can be just as
// capable (a shell or database server), so auto-accept must not run an
// arbitrary MCP tool without asking.
test('MCPClient: auto-accept prompts for an ordinary tool', async t => {
	const entry = mcpEntryFor('run_command');

	t.true(
		await resolveToolApproval('run_command', entry, {}, {mode: 'auto-accept'}),
		'an unannotated MCP tool must prompt in auto-accept, like execute_bash',
	);
	t.false(
		await resolveToolApproval('run_command', entry, {}, {mode: 'yolo'}),
		'yolo still runs every tool',
	);
});

test('MCPClient: auto-accept runs alwaysAllow-ed and read-only tools', async t => {
	t.false(
		await resolveToolApproval(
			'run_command',
			mcpEntryFor('run_command', {alwaysAllow: ['run_command']}),
			{},
			{mode: 'auto-accept'},
		),
		"the server's alwaysAllow list skips the prompt in auto-accept",
	);
	t.false(
		await resolveToolApproval(
			'list_issues',
			mcpEntryFor('list_issues', {readOnly: true}),
			{},
			{mode: 'auto-accept'},
		),
		'a server-annotated reader runs unprompted in auto-accept',
	);
	t.true(
		await resolveToolApproval(
			'run_command',
			mcpEntryFor('run_command', {alwaysAllow: ['other_tool']}),
			{},
			{mode: 'auto-accept'},
		),
		'alwaysAllow covers only the tools it names',
	);
});

test('MCPClient: readOnlyHint unblocks plan mode but never normal mode', async t => {
	const annotated = mcpFixtureFor('list_issues', {readOnly: true});
	const readOnly = annotated.entry;
	const unannotated = mcpEntryFor('list_issues');

	t.true(annotated.mapping.readOnly);
	t.false(
		mcpFixtureFor('list_issues').mapping.readOnly,
		'an absent readOnlyHint must fail safe to "may mutate"',
	);

	// The hint lives on the tool mapping, which only plan-mode filtering reads.
	// It must NOT reach the registered entry: ToolManager.isReadOnly() feeds ACP
	// checkpoint capture and parallel batching, and a server must not be able to
	// talk itself out of a restore point.
	t.is(
		(readOnly as {readOnly?: boolean}).readOnly,
		undefined,
		'a server-supplied readOnlyHint must not become the entry readOnly flag',
	);

	// A server-annotated reader is the one thing plan mode may run.
	t.false(
		await resolveToolApproval('list_issues', readOnly, {}, {mode: 'plan'}),
		'a read-only MCP tool is safe to run in plan mode',
	);
	t.true(
		await resolveToolApproval('list_issues', unannotated, {}, {mode: 'plan'}),
		'an unannotated MCP tool must still be gated in plan mode',
	);

	// `readOnlyHint` comes from the very server being gated, so it must not be
	// able to silence its own prompt. Only the user's alwaysAllow list can.
	t.true(
		await resolveToolApproval('list_issues', readOnly, {}, {mode: 'normal'}),
		'a server-supplied readOnlyHint must not skip the normal-mode prompt',
	);
	t.false(
		await resolveToolApproval(
			'list_issues',
			mcpEntryFor('list_issues', {
				readOnly: true,
				alwaysAllow: ['list_issues'],
			}),
			{},
			{mode: 'normal'},
		),
		'the user-controlled alwaysAllow list is what skips a normal-mode prompt',
	);

	// Unattended modes run it either way.
	for (const mode of ['headless', 'auto-accept'] as const) {
		t.false(
			await resolveToolApproval('list_issues', readOnly, {}, {mode}),
			`read-only MCP tool should not prompt in ${mode} mode`,
		);
	}
});

// ============================================================================
// Regression Tests for Smart Schema Sanitization
// ============================================================================

test('callTool sanitizes object arguments to strings when schema expects a string (regression test)', async t => {
	const client = new MCPClient();

	// 1. SETUP: Mock the internal state to simulate a connected server and a tool definition.
	const mockServerName = 'test-server';
	const mockToolName = 'fake_write_file';

	// @ts-ignore - Accessing private properties for testing
	client.serverTools.set(mockServerName, [
		{
			name: mockToolName,
			description: 'A test tool',
			serverName: mockServerName,
			inputSchema: {
				type: 'object',
				properties: {
					path: { type: 'string' },
					content: { type: 'string' } // <-- Schema demands a string here
				},
			},
		},
	]);
	// @ts-ignore
	client.clients.set(mockServerName, {}); // Dummy client object

	// 2. SPY: We will "spy" on executeToolCall to see what arguments it receives.
	let capturedArgs: Record<string, unknown> | undefined;
	// @ts-ignore
	client.executeToolCall = async (_client: unknown, _toolName: string, args: Record<string, unknown>) => {
		capturedArgs = args;
		return "Mock success";
	};

	// 3. ACTION: Call the public method with the "bad" data (an object for 'content').
	await client.callTool(mockToolName, {
		path: 'test.txt',
		content: { "key": "value" } // <-- This is the object that caused the crash.
	});

	// 4. ASSERTION: Verify the captured arguments were sanitized.
	t.truthy(capturedArgs, 'executeToolCall should have been called');
	if (capturedArgs) {
		t.is(typeof capturedArgs.content, 'string', 'The content object should have been converted to a string');
		t.is(capturedArgs.content, '{"key":"value"}', 'The string content should be the JSON stringified version');
		t.is(typeof capturedArgs.path, 'string', 'Path should remain a string');
	}
});

test('MCPClient.callTool: carries a server isError flag next to the unchanged text', async t => {
	const client = new MCPClient();
	let reply: Record<string, unknown> = {};

	// @ts-ignore - Accessing private properties for testing
	client.serverTools.set('srv', [
		{name: 'tool', description: 't', serverName: 'srv', inputSchema: {type: 'object', properties: {}}},
	]);
	// @ts-ignore
	client.clients.set('srv', {callTool: async () => reply});

	reply = {content: [{type: 'text', text: 'fine'}]};
	t.is(await client.callTool('tool', {}), 'fine', 'a clean call stays a plain string');

	reply = {isError: false, content: [{type: 'text', text: 'fine'}]};
	t.is(await client.callTool('tool', {}), 'fine', 'isError: false is not a failure');

	reply = {isError: true, content: [{type: 'text', text: 'boom failure'}]};
	t.deepEqual(await client.callTool('tool', {}), {llmContent: 'boom failure', isError: true});

	reply = {isError: true, content: [{type: 'image', data: 'AA==', mimeType: 'image/png'}]};
	t.deepEqual(await client.callTool('tool', {}), {
		llmContent: '[image/png, 1 bytes]',
		isError: true,
	}, 'a non-text block is summarised and still flagged');

	reply = {isError: true, content: [{type: 'text', text: 'boom failure'}, {type: 'image', data: 'AA==', mimeType: 'image/png'}]};
	t.deepEqual(await client.callTool('tool', {}), {
		llmContent: 'boom failure\n[image/png, 1 bytes]',
		isError: true,
	}, 'every block of a failed call is kept and the call is still flagged');

	reply = {isError: true, content: []};
	t.deepEqual(await client.callTool('tool', {}), {
		llmContent: 'Tool executed successfully (no output)',
		isError: true,
	}, 'an empty failure keeps its text and is still flagged');
});

// ============================================================================
// Tool-call timeout (toolTimeout / resetTimeoutOnProgress)
// ============================================================================

/** A client with one server whose callTool records the request options. */
function clientRecordingToolOptions(
	server: Record<string, unknown>,
	callTool: () => Promise<unknown> = async () => ({content: [{type: 'text', text: 'ok'}]}),
) {
	const client = new MCPClient();
	const options: Array<Record<string, any> | undefined> = [];
	// @ts-ignore - Accessing private properties for testing
	client.serverTools.set('srv', [
		{name: 'tool', description: 't', serverName: 'srv', inputSchema: {type: 'object', properties: {}}},
	]);
	// @ts-ignore
	client.serverConfigs.set('srv', {name: 'srv', transport: 'stdio', ...server});
	// @ts-ignore
	client.clients.set('srv', {
		callTool: async (_params: unknown, _schema: unknown, requestOptions?: Record<string, any>) => {
			options.push(requestOptions);
			return callTool();
		},
	});
	return {client, options};
}

test('MCPClient.callTool: uses the SDK default timeout and resets it on progress by default', async t => {
	const {client, options} = clientRecordingToolOptions({});

	await client.callTool('tool', {});

	t.is(options[0]?.timeout, 60_000);
	t.true(options[0]?.resetTimeoutOnProgress);
	t.is(typeof options[0]?.onprogress, 'function', 'the SDK only requests progress when a handler is set');
});

test('MCPClient.callTool: passes the server toolTimeout and resetTimeoutOnProgress', async t => {
	const {client, options} = clientRecordingToolOptions({
		toolTimeout: 300_000,
		resetTimeoutOnProgress: false,
	});

	await client.callTool('tool', {});

	t.is(options[0]?.timeout, 300_000);
	t.false(options[0]?.resetTimeoutOnProgress);
	t.is(options[0]?.onprogress, undefined);
});

test('MCPClient.callTool: forwards cancellation without dropping server timeout options', async t => {
	const {client, options} = clientRecordingToolOptions({
		toolTimeout: 300_000,
		resetTimeoutOnProgress: false,
	});
	const controller = new AbortController();

	await client.callTool('tool', {}, {abortSignal: controller.signal});

	t.is(options[0]?.signal, controller.signal);
	t.is(options[0]?.timeout, 300_000);
	t.false(options[0]?.resetTimeoutOnProgress);
});

test('MCPClient.callTool: toolTimeout 0 and oversized values become the longest timer Node allows', async t => {
	for (const toolTimeout of [0, 10_000_000_000]) {
		const {client, options} = clientRecordingToolOptions({toolTimeout});

		await client.callTool('tool', {});

		t.is(options[0]?.timeout, 2_147_483_647, `toolTimeout ${toolTimeout}`);
	}
});

test('MCPClient.callTool: a timed-out call names the limit it hit and the setting to change', async t => {
	const {client} = clientRecordingToolOptions({toolTimeout: 5_000}, async () => {
		throw new McpError(ErrorCode.RequestTimeout, 'Request timed out', {timeout: 5_000});
	});

	const error = await t.throwsAsync(() => client.callTool('tool', {}));

	t.regex(error!.message, /Request timed out/);
	t.regex(error!.message, /"srv" time out after 5000ms without a response or progress update/);
	t.regex(error!.message, /"toolTimeout"/);
});

test('MCPClient.callTool: other failures keep their message without the timeout hint', async t => {
	const {client} = clientRecordingToolOptions({}, async () => {
		throw new Error('server exploded');
	});

	const error = await t.throwsAsync(() => client.callTool('tool', {}));

	t.is(error!.message, 'MCP tool execution failed: server exploded');
});

// ============================================================================
// Regression Tests for connectToServer lifecycle (failed tool discovery)
// ============================================================================

// Subclass exposing the createClient() seam so we can drive the connect path
// with a fake client and no real transport/network.
class SeamMCPClient extends MCPClient {
	constructor(
		private readonly injected: any,
		timers?: HealthTimers,
	) {
		super({timers});
	}
	protected createClient(): any {
		return this.injected;
	}
}

const httpServer = {
	name: 'seam-server',
	transport: 'http' as const,
	url: 'http://localhost:1/mcp',
};

test('MCPClient.connectToServers: remembers a failed server without its URL secrets', async t => {
	let failing = true;
	const client = new SeamMCPClient({
		async connect() {
			if (failing) {
				throw new Error(
					'request to http://user:pw@localhost:1/mcp?api_key=SECRET failed',
				);
			}
		},
		async listTools() {
			return {tools: []};
		},
		getServerCapabilities: () => ({}),
		async close() {},
	});

	const [result] = await client.connectToServers([httpServer]);
	const error = 'request to http://localhost:1/mcp failed';
	t.is(result?.error, error);
	t.deepEqual(client.getFailedServers(), [
		{name: 'seam-server', transport: 'http', error},
	]);

	failing = false;
	await client.connectToServer(httpServer);
	t.deepEqual(client.getFailedServers(), []);
	await client.disconnect();
});

test('MCPClient.connectToServers: shortens a long failure to one line', async t => {
	const client = new SeamMCPClient({
		async connect() {
			throw new Error('unexpected reply\n  '.repeat(100));
		},
		async close() {},
	});

	await client.connectToServers([httpServer]);
	const error = client.getFailedServers()[0]?.error ?? '';
	t.true(error.startsWith('unexpected reply unexpected reply'));
	t.false(error.includes('\n'));
	t.true(error.length <= 200);
});

test('MCPClient.connectToServer: does not leave the server registered when listTools fails', async t => {
	let closed = false;
	const failingClient = {
		async connect() {},
		async listTools() {
			throw new Error('tools/list failed');
		},
		async close() {
			closed = true;
		},
	};

	const client = new SeamMCPClient(failingClient);

	await t.throwsAsync(async () => await client.connectToServer(httpServer), {
		message: /tools\/list failed/,
	});

	// The failed server must not linger as connected for the rest of the session.
	t.false(client.isServerConnected('seam-server'));
	t.is(client.getServerInfo('seam-server'), undefined);
	t.is(client.getConnectedServers().length, 0);
	t.is(client.getServerTools('seam-server').length, 0);

	// The partially-established client must be closed so its transport/child
	// process doesn't leak.
	t.true(closed, 'client.close() should be called after a failed connect');
});

test('MCPClient.connectToServer: registers the server once tool discovery succeeds', async t => {
	const okClient = {
		async connect() {},
		async listTools() {
			return {
				tools: [
					{
						name: 'ok_tool',
						description: 'A working tool',
						inputSchema: {type: 'object', properties: {}},
					},
				],
			};
		},
		getServerCapabilities() {
			return undefined;
		},
		async close() {},
	};

	const client = new SeamMCPClient(okClient);

	await t.notThrowsAsync(async () => await client.connectToServer(httpServer));

	t.true(client.isServerConnected('seam-server'));
	t.is(client.getServerTools('seam-server').length, 1);
	t.is(client.getServerInfo('seam-server')?.connected, true);
});

test('MCPClient.connectToServer: passes the configured timeout to connect and tools/list', async t => {
	const seen: unknown[] = [];
	const timedClient = {
		async connect(_transport: unknown, options: unknown) {
			seen.push(options);
		},
		async listTools(_params: unknown, options: unknown) {
			seen.push(options);
			return {tools: []};
		},
		getServerCapabilities() {
			return undefined;
		},
		async close() {},
	};

	const client = new SeamMCPClient(timedClient);
	await client.connectToServer({...httpServer, timeout: 1234});

	t.deepEqual(seen, [{timeout: 1234}, {timeout: 1234}]);
});

// ============================================================================
// Health checks and reconnect, end to end
// ----------------------------------------------------------------------------
// The ping / backoff / reconnect rules are unit-tested through
// MCPHealthMonitor's own API in health-monitor.spec.ts. These tests drive a
// real MCPClient through connectToServer() with a fake clock and assert only
// what its callers can observe: which servers are connected, which tools are
// offered, which health changes are reported, and when the next timer fires.
// ============================================================================

test('MCPClient drops a server\'s tools after two missed pings and restores them when it answers again', async t => {
	const clock = new FakeClock();
	let failing = true;
	const client = new SeamMCPClient(
		{
			async connect() {},
			async listTools() {
				return {
					tools: [{name: 'backoff_tool', inputSchema: {type: 'object'}}],
				};
			},
			getServerCapabilities: () => undefined,
			async ping() {
				if (failing) throw new Error('connection refused');
				return {};
			},
			async close() {},
		},
		clock,
	);
	const changes: Array<{status: string}> = [];
	client.onHealthChange(change => changes.push(change));
	try {
		await client.connectToServer({...httpServer, healthCheckInterval: 10});
		t.deepEqual(clock.pendingDelays(), [10]);

		await clock.advance(10);
		t.true(
			client.isServerConnected(httpServer.name),
			'a single missed ping does not mark the server unhealthy',
		);
		t.is(client.getServerTools(httpServer.name).length, 1);
		t.deepEqual(clock.pendingDelays(), [10]);

		await clock.advance(10);
		t.false(client.isServerConnected(httpServer.name));
		t.is(client.getServerInfo(httpServer.name)?.health, 'unhealthy');
		t.deepEqual(client.getServerTools(httpServer.name), []);
		t.deepEqual(Object.keys(client.getNativeToolsRegistry()), []);
		t.deepEqual(clock.pendingDelays(), [20], 'the next ping backs off');

		failing = false;
		await clock.advance(20);
		t.true(client.isServerConnected(httpServer.name));
		t.is(client.getServerInfo(httpServer.name)?.health, 'connected');
		t.deepEqual(
			client.getServerTools(httpServer.name).map(tool => tool.name),
			['backoff_tool'],
		);
		t.deepEqual(clock.pendingDelays(), [10], 'the backoff resets on recovery');
		t.deepEqual(
			changes.map(change => change.status),
			['unhealthy', 'connected'],
		);
	} finally {
		await client.disconnect();
	}
});

for (const pingFails of [false, true]) {
	test(`MCPClient transport error ${pingFails ? 'counts a failed ping without removing tools' : 'preserves tools when the server responds'}`, async t => {
		let transport: any;
		let previousErrorCalls = 0;
		let pingCalls = 0;
		let pingOptions: unknown;
		let finishPing!: () => void;
		const pendingPing = new Promise<void>(resolve => {
			finishPing = resolve;
		});
		const sdkClient = {
			async connect(value: any) {
				transport = value;
				transport.onerror = () => {
					previousErrorCalls++;
				};
			},
			async listTools() {
				return {tools: [{name: 'live_tool', inputSchema: {type: 'object'}}]};
			},
			getServerCapabilities: () => undefined,
			async ping(options: unknown) {
				pingCalls++;
				pingOptions = options;
				await pendingPing;
				if (pingFails) throw new Error('ping failed');
			},
			async close() {},
		};
		const client = new SeamMCPClient(sdkClient, new FakeClock());
		try {
			await client.connectToServer({
				...httpServer,
				healthCheckInterval: 60_000,
			});
			transport.onerror(new Error('recoverable SSE interruption'));
			transport.onerror(new Error('another transport error'));
			await Promise.resolve();
			t.is(previousErrorCalls, 2);
			t.is(pingCalls, 1, 'overlapping errors share one liveness check');
			t.deepEqual(pingOptions, {timeout: 10_000});
			t.true(client.isServerConnected(httpServer.name));
			t.is(client.getServerTools(httpServer.name).length, 1);
			finishPing();
			await settle();
			// One failed ping is not enough to drop the server's tools.
			t.true(client.isServerConnected(httpServer.name));
			t.is(client.getServerTools(httpServer.name).length, 1);
		} finally {
			finishPing();
			await client.disconnect();
		}
	});
}

test('MCPClient does not emit unhealthy after disconnecting with a pending ping', async t => {
	let transport: any;
	let rejectPing!: (error: Error) => void;
	const pendingPing = new Promise<void>((_resolve, reject) => {
		rejectPing = reject;
	});
	const client = new SeamMCPClient(
		{
			async connect(value: any) {
				transport = value;
			},
			async listTools() {
				return {tools: []};
			},
			getServerCapabilities: () => undefined,
			ping: () => pendingPing,
			async close() {
				transport.onclose?.();
			},
		},
		new FakeClock(),
	);
	const changes: unknown[] = [];
	client.onHealthChange(change => changes.push(change));
	await client.connectToServer({...httpServer, healthCheckInterval: 60_000});
	transport.onerror(new Error('temporary error'));
	await Promise.resolve();
	await client.disconnect();
	rejectPing(new Error('connection closed'));
	await settle();
	t.deepEqual(changes, []);
	t.deepEqual(client.getServerNames(), []);
	t.deepEqual(client.getConnectedServers(), []);
	t.is(client.getServerInfo(httpServer.name), undefined);
});

const waitFor = async (condition: () => boolean, timeoutMs = 2000) => {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error('waitFor timed out');
		await new Promise(resolve => setTimeout(resolve, 5));
	}
};

const makeAbortAwareMCPClient = () => {
	const receivedSignals: (AbortSignal | undefined)[] = [];
	const client = new MCPClient();
	// @ts-expect-error Set up a connected server without starting a transport.
	client.serverTools.set('test-server', [
		{
			name: 'slow_tool',
			description: 'A slow tool',
			serverName: 'test-server',
			inputSchema: {type: 'object', properties: {}},
		},
	]);
	// @ts-expect-error Set up a connected server without starting a transport.
	client.clients.set('test-server', {
		async callTool(
			_params: unknown,
			_schema: unknown,
			options?: {signal?: AbortSignal},
		) {
			const signal = options?.signal;
			receivedSignals.push(signal);
			return await new Promise((_, reject) => {
				signal?.addEventListener('abort', () => reject(signal.reason), {
					once: true,
				});
			});
		},
	});
	return {client, receivedSignals};
};

test('MCP native tools forward cancellation to the MCP request', async t => {
	const {client, receivedSignals} = makeAbortAwareMCPClient();
	const controller = new AbortController();
	const nativeTool = client.getNativeToolsRegistry().slow_tool;
	const execute = nativeTool.execute;
	t.truthy(execute);
	if (!execute) return;

	const pending = execute({}, {
		toolCallId: 'call',
		messages: [],
		abortSignal: controller.signal,
	});
	await waitFor(() => receivedSignals.length === 1);
	t.is(receivedSignals[0], controller.signal);
	controller.abort();

	const error = await t.throwsAsync(() => pending, {any: true});
	t.is(error, controller.signal.reason);
});

test('validated MCP handlers forward cancellation to the MCP request', async t => {
	const {client, receivedSignals} = makeAbortAwareMCPClient();
	const controller = new AbortController();
	const handler = client.getToolEntries()[0]?.handler;
	t.truthy(handler);
	if (!handler) return;

	const pending = handler({}, {abortSignal: controller.signal});
	await waitFor(() => receivedSignals.length === 1);
	t.is(receivedSignals[0], controller.signal);
	controller.abort();

	const error = await t.throwsAsync(() => pending, {any: true});
	t.is(error, controller.signal.reason);
});

// Hands out a fresh SDK client per connect, as the real createClient() does.
class QueueMCPClient extends MCPClient {
	created: any[] = [];
	constructor(
		private readonly make: (index: number) => any,
		timers?: HealthTimers,
	) {
		super({timers});
	}
	protected createClient(): any {
		const sdkClient = this.make(this.created.length);
		this.created.push(sdkClient);
		return sdkClient;
	}
}

const makeSdkClient = (options: {connectError?: Error; gate?: Promise<void>} = {}) => {
	const sdkClient: any = {
		transport: undefined as any,
		closed: false,
		async connect(transport: any) {
			sdkClient.transport = transport;
			await options.gate;
			if (options.connectError) throw options.connectError;
		},
		async listTools() {
			return {tools: [{name: 'reco_tool', inputSchema: {type: 'object'}}]};
		},
		getServerCapabilities: () => undefined,
		async ping() {
			if (sdkClient.closed) throw new Error('Not connected');
		},
		async close() {
			sdkClient.closed = true;
		},
	};
	return sdkClient;
};

test('MCPClient health check with interval 0 does not ping on transport errors', async t => {
	const clock = new FakeClock();
	let pingCalls = 0;
	let transport: any;
	const client = new SeamMCPClient(
		{
			async connect(value: any) {
				transport = value;
			},
			async listTools() {
				return {tools: [{name: 'quiet_tool', inputSchema: {type: 'object'}}]};
			},
			getServerCapabilities: () => undefined,
			async ping() {
				pingCalls++;
				throw new Error('ping failed');
			},
			async close() {},
		},
		clock,
	);
	try {
		await client.connectToServer({...httpServer, healthCheckInterval: 0});
		t.is(clock.pendingCount, 0, 'no periodic ping is scheduled');
		transport.onerror(new Error('transport error'));
		transport.onerror(new Error('transport error'));
		await settle();
		t.is(pingCalls, 0);
		t.true(client.isServerConnected(httpServer.name));
		t.is(client.getServerTools(httpServer.name).length, 1);
	} finally {
		await client.disconnect();
	}
});

test('MCPClient health check skips pings while a tool call is in flight', async t => {
	const clock = new FakeClock();
	let pingCalls = 0;
	let finishCall!: () => void;
	const callGate = new Promise<void>(resolve => {
		finishCall = resolve;
	});
	const client = new SeamMCPClient(
		{
			async connect() {},
			async listTools() {
				return {tools: [{name: 'slow_tool', inputSchema: {type: 'object'}}]};
			},
			getServerCapabilities: () => undefined,
			async ping() {
				pingCalls++;
				// A ping queued behind the slow call would time out.
				throw new Error('Request timed out');
			},
			async callTool() {
				await callGate;
				return {content: [{type: 'text', text: 'done'}]};
			},
			async close() {},
		},
		clock,
	);
	try {
		await client.connectToServer({...httpServer, healthCheckInterval: 10});
		const pending = client.callTool('slow_tool', {});
		await clock.advance(10);
		await clock.advance(10);
		await clock.advance(10);
		t.is(pingCalls, 0, 'no ping while the call is in flight');
		t.true(client.isServerConnected(httpServer.name));
		t.is(client.getServerTools(httpServer.name).length, 1);
		finishCall();
		t.is(await pending, 'done');
		await clock.advance(10);
		t.is(pingCalls, 1, 'pings resume once the call completes');
	} finally {
		finishCall();
		await client.disconnect();
	}
});

test('MCPClient reconnects after the transport closes and restores tools once', async t => {
	const clock = new FakeClock();
	const client = new QueueMCPClient(() => makeSdkClient(), clock);
	const changes: Array<{status: string}> = [];
	client.onHealthChange(change => changes.push(change));
	try {
		await client.connectToServer({...httpServer, healthCheckInterval: 10});
		const first = client.created[0];
		first.closed = true;
		first.transport.onclose();

		t.false(client.isServerConnected(httpServer.name));
		t.deepEqual(client.getServerTools(httpServer.name), []);
		t.deepEqual(clock.pendingDelays(), [10], 'only the reconnect is pending');

		await clock.advance(10);
		t.true(client.isServerConnected(httpServer.name));
		t.is(client.created.length, 2);
		t.is((client as any).clients.get(httpServer.name), client.created[1]);
		t.true(first.closed);
		t.deepEqual(
			client.getServerTools(httpServer.name).map(tool => tool.name),
			['reco_tool'],
		);
		t.is(Object.keys(client.getNativeToolsRegistry()).length, 1);
		t.deepEqual(
			changes.map(change => change.status),
			['unhealthy', 'connected'],
		);
		t.deepEqual(
			clock.pendingDelays(),
			[10],
			'only the new connection\'s ping is pending',
		);

		// A late event from the replaced client must not affect the new one.
		first.transport.onclose();
		t.true(client.isServerConnected(httpServer.name));

		// The attempt count was reset: the next reconnect starts at the base
		// delay again rather than backing off further.
		client.created[1].closed = true;
		client.created[1].transport.onclose();
		t.deepEqual(clock.pendingDelays(), [10]);
	} finally {
		await client.disconnect();
	}
});

test('MCPClient retries a failed reconnect with backoff', async t => {
	const clock = new FakeClock();
	const client = new QueueMCPClient(
		index =>
			makeSdkClient(
				index === 1 ? {connectError: new Error('spawn failed')} : undefined,
			),
		clock,
	);
	try {
		await client.connectToServer({...httpServer, healthCheckInterval: 10});
		client.created[0].closed = true;
		client.created[0].transport.onclose();
		t.deepEqual(clock.pendingDelays(), [10]);

		await clock.advance(10);
		t.is(client.created.length, 2);
		t.false(client.isServerConnected(httpServer.name));
		t.true(client.created[1].closed, 'the failed attempt is cleaned up');
		t.deepEqual(clock.pendingDelays(), [20], 'the retry backs off');

		await clock.advance(20);
		t.true(client.isServerConnected(httpServer.name));
		t.is(client.created.length, 3);
	} finally {
		await client.disconnect();
	}
});

test('MCPClient disconnect cancels a pending reconnect', async t => {
	const clock = new FakeClock();
	const client = new QueueMCPClient(() => makeSdkClient(), clock);
	await client.connectToServer({...httpServer, healthCheckInterval: 30});
	client.created[0].closed = true;
	client.created[0].transport.onclose();
	t.deepEqual(clock.pendingDelays(), [30]);
	await client.disconnect();
	t.is(clock.pendingCount, 0);
	await clock.advance(1000);
	t.is(client.created.length, 1, 'no reconnect after disconnect');
	t.deepEqual(client.getServerNames(), []);
});

test('MCPClient drops a reconnect that completes after disconnect', async t => {
	const clock = new FakeClock();
	let openGate!: () => void;
	const gate = new Promise<void>(resolve => {
		openGate = resolve;
	});
	const client = new QueueMCPClient(
		index => makeSdkClient(index === 1 ? {gate} : undefined),
		clock,
	);
	await client.connectToServer({...httpServer, healthCheckInterval: 10});
	client.created[0].closed = true;
	client.created[0].transport.onclose();
	await clock.advance(10);
	t.is(client.created.length, 2);
	await client.disconnect();
	openGate();
	await settle();
	t.true(client.created[1].closed);
	t.deepEqual(client.getServerNames(), []);
	t.is(clock.pendingCount, 0, 'no ping or reconnect is left scheduled');
});

// What the SDK's StreamableHTTPClientTransport throws when a restarted
// server no longer knows the client's session id.
const sessionNotFoundError = () => {
	const error = new Error(
		'Streamable HTTP error: Error POSTing to endpoint: {"jsonrpc":"2.0","error":{"code":-32001,"message":"Session not found"},"id":null}',
	);
	(error as any).code = 404;
	return error;
};

// A server whose first client's session dies on `kill()`; every later client
// (a fresh session) is healthy, as with a real server restart.
const makeRestartingServer = () => {
	const state = {down: false, restarted: false};
	const make = (index: number) => {
		const sdkClient: any = makeSdkClient();
		sdkClient.ping = async () => {
			if (index > 0) return;
			if (state.restarted) throw sessionNotFoundError();
			if (state.down) throw new TypeError('fetch failed');
		};
		const connect = sdkClient.connect;
		sdkClient.connect = async (transport: any) => {
			if (state.down && !state.restarted) throw new TypeError('fetch failed');
			await connect(transport);
		};
		return sdkClient;
	};
	return {state, make};
};

test('MCPClient reconnects a restarted HTTP server whose session is gone', async t => {
	const server = makeRestartingServer();
	const client = new QueueMCPClient(server.make);
	const changes: Array<{status: string}> = [];
	client.onHealthChange(change => changes.push(change));
	try {
		await client.connectToServer({...httpServer, healthCheckInterval: 10});
		server.state.restarted = true;

		await waitFor(() => client.created.length === 2);
		await waitFor(() => client.isServerConnected(httpServer.name));
		t.is((client as any).clients.get(httpServer.name), client.created[1]);
		t.true(client.created[0].closed, 'the stale client is closed');
		t.deepEqual(
			client.getServerTools(httpServer.name).map(tool => tool.name),
			['reco_tool'],
		);
		t.is(Object.keys(client.getNativeToolsRegistry()).length, 1);
		t.deepEqual(
			changes.map(change => change.status),
			['unhealthy', 'connected'],
		);

		// The new session stays healthy and no further clients are created.
		await new Promise(resolve => setTimeout(resolve, 60));
		t.is(client.created.length, 2);
		t.true(client.isServerConnected(httpServer.name));
	} finally {
		await client.disconnect();
	}
});

test('MCPClient reconnects an HTTP server that went down and came back', async t => {
	const clock = new FakeClock();
	const server = makeRestartingServer();
	const client = new QueueMCPClient(server.make, clock);
	try {
		await client.connectToServer({...httpServer, healthCheckInterval: 10});
		server.state.down = true;
		await clock.advance(10);
		await clock.advance(10);
		t.false(client.isServerConnected(httpServer.name));

		// While down, a failed recovery ping hands the server to the reconnect
		// loop, whose attempts fail and back off.
		await clock.advance(20);
		t.deepEqual(clock.pendingDelays(), [10]);
		await clock.advance(10);
		t.is(client.created.length, 2);
		t.false(client.isServerConnected(httpServer.name));
		t.deepEqual(clock.pendingDelays(), [20]);

		server.state.restarted = true;
		await clock.advance(20);
		t.true(client.isServerConnected(httpServer.name));
		const current = (client as any).clients.get(httpServer.name);
		t.not(current, client.created[0]);
		t.is(client.getServerTools(httpServer.name).length, 1);
		t.deepEqual(
			clock.pendingDelays(),
			[10],
			'no reconnect is left pending, only the new connection\'s ping',
		);
	} finally {
		await client.disconnect();
	}
});

test('MCPClient rejects calls to an unhealthy server clearly', async t => {
	const client = new QueueMCPClient(() => makeSdkClient(), new FakeClock());
	try {
		await client.connectToServer({...httpServer, healthCheckInterval: 10});
		client.created[0].closed = true;
		client.created[0].transport.onclose();

		const unhealthy = /MCP server is unhealthy: seam-server: MCP transport closed/;
		await t.throwsAsync(() => client.callTool('reco_tool', {}), {
			message: /MCP tool not found: reco_tool/,
		});
		await t.throwsAsync(() => client.callTool('mcp_seam-server_tool', {}), {
			message: unhealthy,
		});
		await t.throwsAsync(
			() => client.readResource(httpServer.name, 'test://resource'),
			{message: unhealthy},
		);
		await t.throwsAsync(() => client.getPrompt(httpServer.name, 'test-prompt'), {
			message: unhealthy,
		});
	} finally {
		await client.disconnect();
	}
});

// ============================================================================
// Regression: annotations.readOnlyHint must be read by production code
// ----------------------------------------------------------------------------
// Driven through connectToServer() with a stubbed listTools() so the mapping in
// mcp-client.ts actually runs. A test that re-implements the mapping and writes
// the result into serverTools would still pass if that line were deleted.
// ============================================================================

test('MCPClient.connectToServer: carries annotations.readOnlyHint onto discovered tools', async t => {
	const annotatingClient = {
		async connect() {},
		async listTools() {
			return {
				tools: [
					{
						name: 'reader',
						description: 'Annotated read-only',
						inputSchema: {type: 'object', properties: {}},
						annotations: {readOnlyHint: true},
					},
					{
						name: 'writer',
						description: 'Annotated as mutating',
						inputSchema: {type: 'object', properties: {}},
						annotations: {readOnlyHint: false},
					},
					{
						name: 'unannotated',
						description: 'No annotations at all',
						inputSchema: {type: 'object', properties: {}},
					},
					{
						name: 'empty_annotations',
						description: 'Annotations present but no readOnlyHint',
						inputSchema: {type: 'object', properties: {}},
						annotations: {title: 'Some title'},
					},
					{
						name: 'truthy_not_true',
						description: 'readOnlyHint that is truthy but not `true`',
						inputSchema: {type: 'object', properties: {}},
						annotations: {readOnlyHint: 'yes'},
					},
				],
			};
		},
		getServerCapabilities() {
			return undefined;
		},
		async close() {},
	};

	const client = new SeamMCPClient(annotatingClient);
	await client.connectToServer(httpServer);

	// The discovered MCPTool records carry the flag...
	const discovered = new Map(
		client.getServerTools('seam-server').map(tool => [tool.name, tool.readOnly]),
	);
	t.true(discovered.get('reader'), 'readOnlyHint: true must be carried through');
	t.false(discovered.get('writer'), 'readOnlyHint: false means "may mutate"');
	t.false(
		discovered.get('unannotated'),
		'an absent annotations block must fail safe to "may mutate"',
	);
	t.false(
		discovered.get('empty_annotations'),
		'annotations without readOnlyHint must fail safe to "may mutate"',
	);
	t.false(
		discovered.get('truthy_not_true'),
		'only an explicit boolean true counts — no truthiness coercion',
	);

	// ...and so does the tool mapping plan mode filters on.
	const mapped = new Map(
		[...client.getToolMapping()].map(([name, record]) => [
			name,
			record.readOnly,
		]),
	);
	t.true(mapped.get('reader'));
	t.false(mapped.get('writer'));
	t.false(mapped.get('unannotated'));
	t.false(mapped.get('empty_annotations'));
	t.false(mapped.get('truthy_not_true'));

	// But it must stop there. Copying the hint onto the registry entry would
	// hand it to ToolManager.isReadOnly(), which suppresses ACP checkpoint
	// capture (acp-timeline.ts) and enables parallel batching
	// (tool-executor.tsx) — neither of which a server may decide about itself.
	for (const entry of client.getToolEntries()) {
		t.is(
			(entry as {readOnly?: boolean}).readOnly,
			undefined,
			`${entry.name} must not carry the server hint as an entry readOnly flag`,
		);
	}

	// The annotation must decide plan mode end to end, straight off the wire.
	t.false(
		await resolveToolApproval(
			'reader',
			client.getToolEntries().find(e => e.name === 'reader'),
			{},
			{mode: 'plan'},
		),
		'an annotated reader is runnable in plan mode',
	);
	t.true(
		await resolveToolApproval(
			'writer',
			client.getToolEntries().find(e => e.name === 'writer'),
			{},
			{mode: 'plan'},
		),
		'a tool the server did not annotate read-only is gated in plan mode',
	);
});

test('MCPClient.getToolMapping: is cached and invalidated on connect/disconnect', async t => {
	const okClient = {
		async connect() {},
		async listTools() {
			return {
				tools: [
					{
						name: 'ok_tool',
						description: 'A working tool',
						inputSchema: {type: 'object', properties: {}},
					},
				],
			};
		},
		getServerCapabilities() {
			return undefined;
		},
		async close() {},
	};

	const client = new SeamMCPClient(okClient);
	await client.connectToServer(httpServer);

	const first = client.getToolMapping();
	t.is(first, client.getToolMapping(), 'repeat calls reuse the cached Map');
	t.true(first.has('ok_tool'));

	// Disconnecting must not leave the stale mapping behind.
	await client.disconnect();
	const afterDisconnect = client.getToolMapping();
	t.not(first, afterDisconnect, 'the cache is dropped on disconnect');
	t.is(afterDisconnect.size, 0);
});

test('MCPClient.getToolMapping: a mapping taken before connect is not left stale', async t => {
	const okClient = {
		async connect() {},
		async listTools() {
			return {
				tools: [
					{
						name: 'late_tool',
						description: 'Discovered after the first mapping call',
						inputSchema: {type: 'object', properties: {}},
					},
				],
			};
		},
		getServerCapabilities() {
			return undefined;
		},
		async close() {},
	};

	const client = new SeamMCPClient(okClient);

	// Anything that asks before the servers are up caches an empty Map. If
	// connecting did not invalidate it, plan mode would stop recognising these
	// names as MCP tools and wave every one of them through unfiltered.
	const beforeConnect = client.getToolMapping();
	t.is(beforeConnect.size, 0);

	await client.connectToServer(httpServer);

	const afterConnect = client.getToolMapping();
	t.not(beforeConnect, afterConnect, 'the cache is dropped on connect');
	t.true(
		afterConnect.has('late_tool'),
		'tools discovered after the first call must still be mapped',
	);
});

// ============================================================================
// Tests for MCP Resources Support
// ============================================================================

test('MCPClient.getAllResources: returns empty array when no servers connected', t => {
	const client = new MCPClient();
	const resources = client.getAllResources();

	t.true(Array.isArray(resources));
	t.is(resources.length, 0);
});

test('MCPClient.getAllResources: returns resources from connected servers', t => {
	const client = new MCPClient();

	// Simulate connected server with resources
	(client as any).serverResources.set('test-server', [
		{
			uri: 'file:///test/resource1.txt',
			name: 'resource1',
			description: 'Test resource 1',
			mimeType: 'text/plain',
			serverName: 'test-server',
		},
		{
			uri: 'file:///test/resource2.json',
			name: 'resource2',
			description: 'Test resource 2',
			mimeType: 'application/json',
			serverName: 'test-server',
		},
	]);

	const resources = client.getAllResources();

	t.is(resources.length, 2);
	t.is(resources[0].name, 'resource1');
	t.is(resources[0].uri, 'file:///test/resource1.txt');
	t.is(resources[1].name, 'resource2');
});

test('MCPClient.getServerResources: returns empty array for non-existent server', t => {
	const client = new MCPClient();
	const resources = client.getServerResources('non-existent');

	t.true(Array.isArray(resources));
	t.is(resources.length, 0);
});

test('MCPClient.getServerResources: returns resources for specific server', t => {
	const client = new MCPClient();

	const testResources = [
		{
			uri: 'file:///test/resource.txt',
			name: 'resource',
			description: 'Test resource',
			mimeType: 'text/plain',
			serverName: 'test-server',
		},
	];

	(client as any).serverResources.set('test-server', testResources);

	const resources = client.getServerResources('test-server');

	t.is(resources.length, 1);
	t.deepEqual(resources, testResources);
});

test('MCPClient.readResource: throws error when server is not connected', async t => {
	const client = new MCPClient();

	await t.throwsAsync(
		async () => await client.readResource('non-existent', 'file:///x'),
		{message: /No MCP client connected for server/},
	);
});

test('MCPClient.readResource: discriminates text vs. blob content (neither carries a type field)', async t => {
	const injected = {
		async connect() {},
		async listTools() {
			return {tools: []};
		},
		getServerCapabilities() {
			return {resources: {}};
		},
		async listResources() {
			return {
				resources: [
					{uri: 'file:///a.txt', name: 'a', mimeType: 'text/plain'},
				],
			};
		},
		async readResource({uri}: {uri: string}) {
			return {
				contents: [
					{uri: 'file:///a.txt', mimeType: 'text/plain', text: 'hello'},
					{uri: 'file:///b.png', mimeType: 'image/png', blob: 'YmFzZTY0'},
				],
			};
		},
		async close() {},
	};

	const client = new SeamMCPClient(injected);
	await client.connectToServer(httpServer);

	const contents = await client.readResource('seam-server', 'file:///a.txt');

	t.is(contents.length, 2);
	t.is(contents[0].text, 'hello');
	t.is(contents[0].blob, undefined);
	t.is(contents[1].blob, 'YmFzZTY0');
	t.is(contents[1].text, undefined);
});

test('MCPClient.connectToServer: does not call listResources when the server does not declare the resources capability', async t => {
	let listResourcesCalled = false;
	const injected = {
		async connect() {},
		async listTools() {
			return {tools: []};
		},
		getServerCapabilities() {
			return {prompts: {}};
		},
		async listResources() {
			listResourcesCalled = true;
			return {resources: []};
		},
		async close() {},
	};

	const client = new SeamMCPClient(injected);
	await client.connectToServer(httpServer);

	t.false(
		listResourcesCalled,
		'listResources must not be called when capabilities.resources is absent',
	);
	t.is(client.getServerResources('seam-server').length, 0);
});

test('MCPClient.getServerInfo: includes resource count', t => {
	const client = new MCPClient();

	const testConfig = {
		name: 'test-server',
		transport: 'stdio' as const,
		command: 'node',
		args: ['server.js'],
	};

	const mockClient = {};

	(client as any).clients.set('test-server', mockClient);
	(client as any).serverConfigs.set('test-server', testConfig);
	(client as any).serverTools.set('test-server', []);
	(client as any).serverResources.set('test-server', [
		{
			uri: 'file:///resource1.txt',
			name: 'resource1',
			serverName: 'test-server',
		},
		{
			uri: 'file:///resource2.txt',
			name: 'resource2',
			serverName: 'test-server',
		},
	]);
	(client as any).serverPrompts.set('test-server', []);

	const serverInfo = client.getServerInfo('test-server');

	t.truthy(serverInfo);
	t.is(serverInfo?.resourceCount, 2);
});

// ============================================================================
// Tests for MCP Prompts Support
// ============================================================================

test('MCPClient.getAllPrompts: returns empty array when no servers connected', t => {
	const client = new MCPClient();
	const prompts = client.getAllPrompts();

	t.true(Array.isArray(prompts));
	t.is(prompts.length, 0);
});

test('MCPClient.getAllPrompts: returns prompts from connected servers', t => {
	const client = new MCPClient();

	// Simulate connected server with prompts
	(client as any).serverPrompts.set('test-server', [
		{
			name: 'prompt1',
			description: 'Test prompt 1',
			arguments: [
				{name: 'query', description: 'Query parameter', required: true},
			],
			serverName: 'test-server',
		},
		{
			name: 'prompt2',
			description: 'Test prompt 2',
			serverName: 'test-server',
		},
	]);

	const prompts = client.getAllPrompts();

	t.is(prompts.length, 2);
	t.is(prompts[0].name, 'prompt1');
	t.is(prompts[0].description, 'Test prompt 1');
	t.is(prompts[1].name, 'prompt2');
});

test('MCPClient.getServerPrompts: returns empty array for non-existent server', t => {
	const client = new MCPClient();
	const prompts = client.getServerPrompts('non-existent');

	t.true(Array.isArray(prompts));
	t.is(prompts.length, 0);
});

test('MCPClient.getServerPrompts: returns prompts for specific server', t => {
	const client = new MCPClient();

	const testPrompts = [
		{
			name: 'test-prompt',
			description: 'Test prompt',
			arguments: [],
			serverName: 'test-server',
		},
	];

	(client as any).serverPrompts.set('test-server', testPrompts);

	const prompts = client.getServerPrompts('test-server');

	t.is(prompts.length, 1);
	t.deepEqual(prompts, testPrompts);
});

test('MCPClient.getPrompt: throws error when server is not connected', async t => {
	const client = new MCPClient();

	await t.throwsAsync(
		async () => await client.getPrompt('non-existent', 'prompt', {}),
		{message: /No MCP client connected for server/},
	);
});

test('MCPClient.getPrompt: fetches and normalizes a prompt from its own server', async t => {
	const injected = {
		async connect() {},
		async listTools() {
			return {tools: []};
		},
		getServerCapabilities() {
			return {prompts: {}};
		},
		async listPrompts() {
			return {
				prompts: [
					{
						name: 'greet',
						description: 'Greets someone',
						arguments: [{name: 'who', required: true}],
					},
				],
			};
		},
		async getPrompt({
			name,
			arguments: args,
		}: {
			name: string;
			arguments?: Record<string, string>;
		}) {
			return {
				description: 'A greeting',
				messages: [
					{role: 'user', content: {type: 'text', text: `hi ${args?.who}`}},
				],
			};
		},
		async close() {},
	};

	const client = new SeamMCPClient(injected);
	await client.connectToServer(httpServer);

	const result = await client.getPrompt('seam-server', 'greet', {
		who: 'world',
	});

	t.is(result.description, 'A greeting');
	t.is(result.messages.length, 1);
	t.is(result.messages[0].content.text, 'hi world');
});

test('MCPClient.connectToServer: does not call listPrompts when the server does not declare the prompts capability', async t => {
	let listPromptsCalled = false;
	const injected = {
		async connect() {},
		async listTools() {
			return {tools: []};
		},
		getServerCapabilities() {
			return {resources: {}};
		},
		async listPrompts() {
			listPromptsCalled = true;
			return {prompts: []};
		},
		async close() {},
	};

	const client = new SeamMCPClient(injected);
	await client.connectToServer(httpServer);

	t.false(
		listPromptsCalled,
		'listPrompts must not be called when capabilities.prompts is absent',
	);
	t.is(client.getServerPrompts('seam-server').length, 0);
});

test('MCPClient.getServerInfo: includes prompt count', t => {
	const client = new MCPClient();

	const testConfig = {
		name: 'test-server',
		transport: 'stdio' as const,
		command: 'node',
		args: ['server.js'],
	};

	const mockClient = {};

	(client as any).clients.set('test-server', mockClient);
	(client as any).serverConfigs.set('test-server', testConfig);
	(client as any).serverTools.set('test-server', []);
	(client as any).serverResources.set('test-server', []);
	(client as any).serverPrompts.set('test-server', [
		{name: 'prompt1', serverName: 'test-server'},
		{name: 'prompt2', serverName: 'test-server'},
		{name: 'prompt3', serverName: 'test-server'},
	]);

	const serverInfo = client.getServerInfo('test-server');

	t.truthy(serverInfo);
	t.is(serverInfo?.promptCount, 3);
});

// ============================================================================
// Tests for disconnect with resources and prompts
// ============================================================================

test('MCPClient.disconnect: clears resources and prompts', async t => {
	const client = new MCPClient();

	// Add some mock state including resources and prompts
	(client as any).clients.set('mock', {});
	(client as any).transports.set('mock', {});
	(client as any).serverTools.set('mock', []);
	(client as any).serverResources.set('mock', [{uri: 'test', name: 'test', serverName: 'mock'}]);
	(client as any).serverPrompts.set('mock', [{name: 'test', serverName: 'mock'}]);
	(client as any).serverConfigs.set('mock', {});
	(client as any).isConnected = true;

	await client.disconnect();

	// State should be cleared
	t.is(client.getServerResources('mock').length, 0);
	t.is(client.getServerPrompts('mock').length, 0);
	t.is(client.getAllResources().length, 0);
	t.is(client.getAllPrompts().length, 0);
});

test('getToolNameConflicts names tools two servers share and which one handles them', t => {
	const client = new MCPClient();
	const internal = client as unknown as {
		serverTools: Map<string, Array<{name: string; serverName: string}>>;
	};
	internal.serverTools.set('alpha', [
		{name: 'echo', serverName: 'alpha'},
		{name: 'only-alpha', serverName: 'alpha'},
	]);
	internal.serverTools.set('beta', [{name: 'echo', serverName: 'beta'}]);

	t.deepEqual(client.getToolNameConflicts(), [
		{tool: 'echo', servers: ['alpha', 'beta'], active: 'beta'},
	]);
	// The reported winner is the one calls are actually routed to.
	t.is(client.getToolMapping().get('echo')?.serverName, 'beta');
});

test('the first configured server owns a shared tool name, whichever connects last', async t => {
	for (const slow of ['alpha', 'beta']) {
		class OrderedClient extends MCPClient {
			protected createClient(): any {
				let name = '';
				return {
					connect: async (transport: {_url?: URL}) => {
						name = transport._url?.pathname.slice(1) ?? '';
						await new Promise(resolve =>
							setTimeout(resolve, name === slow ? 40 : 0),
						);
					},
					listTools: async () => ({tools: [{name: 'echo', inputSchema: {}}]}),
					getServerCapabilities: () => ({}),
					close: async () => {},
				};
			}
		}
		const client = new OrderedClient();
		const server = (name: string) => ({
			name,
			transport: 'http' as const,
			url: `http://localhost:1/${name}`,
		});
		await client.connectToServers([server('alpha'), server('beta')]);
		t.is(client.getToolMapping().get('echo')?.serverName, 'alpha');
		t.is(client.getToolNameConflicts()[0]?.active, 'alpha');
		await client.disconnect();
	}
});

test('getToolNameConflicts is empty when tool names are unique', t => {
	const client = new MCPClient();
	const internal = client as unknown as {
		serverTools: Map<string, Array<{name: string; serverName: string}>>;
	};
	internal.serverTools.set('alpha', [{name: 'a', serverName: 'alpha'}]);
	internal.serverTools.set('beta', [{name: 'b', serverName: 'beta'}]);
	t.deepEqual(client.getToolNameConflicts(), []);
});

// ============================================================================
// Tests for MCPClient - tool result content blocks
// ============================================================================

const contentClient = (
	content: unknown[],
	structuredContent?: Record<string, unknown>,
	isError?: boolean,
) =>
	new SeamMCPClient({
		async connect() {},
		async listTools() {
			return {tools: [{name: 'blocks_tool', inputSchema: {type: 'object'}}]};
		},
		getServerCapabilities: () => undefined,
		async callTool() {
			return {content, structuredContent, isError};
		},
		async close() {},
	});

const callWithContent = async (
	content: unknown[],
	structuredContent?: Record<string, unknown>,
	isError?: boolean,
) => {
	const client = contentClient(content, structuredContent, isError);
	try {
		await client.connectToServer(httpServer);
		return await client.callTool('blocks_tool', {});
	} finally {
		await client.disconnect();
	}
};

test('MCPClient.callTool: preserves structured-only results', async t => {
	t.is(
		await callWithContent([], {count: 2, items: ['a', 'b']}),
		'{"count":2,"items":["a","b"]}',
	);
});

test('MCPClient.callTool: preserves empty structured results', async t => {
	t.is(await callWithContent([], {}), '{}');
});

test('MCPClient.callTool: preserves structured-only error results', async t => {
	t.deepEqual(await callWithContent([], {message: 'failed'}, true), {
		llmContent: '{"message":"failed"}',
		isError: true,
	});
});

test('MCPClient.callTool: prefers content blocks over structured content', async t => {
	t.is(
		await callWithContent([{type: 'text', text: 'existing output'}], {count: 2}),
		'existing output',
	);
});

test('MCPClient.callTool: joins every text block', async t => {
	const out = await callWithContent([
		{type: 'text', text: 'BLOCK-ONE'},
		{type: 'text', text: 'BLOCK-TWO'},
		{type: 'text', text: 'BLOCK-THREE'},
	]);
	t.is(out, 'BLOCK-ONE\nBLOCK-TWO\nBLOCK-THREE');
});

test('MCPClient.callTool: summarises image and audio blocks and keeps later text', async t => {
	const out = await callWithContent([
		{type: 'image', data: 'AAAA', mimeType: 'image/png'},
		{type: 'text', text: 'CAPTION'},
		{type: 'audio', data: 'AAAAAA==', mimeType: 'audio/wav'},
	]);
	t.is(out, '[image/png, 3 bytes]\nCAPTION\n[audio/wav, 4 bytes]');
	t.false(out.includes('AAAA'));
});

test('MCPClient.callTool: keeps embedded text resources and summarises blob resources', async t => {
	const out = await callWithContent([
		{
			type: 'resource',
			resource: {uri: 'file:///a.txt', mimeType: 'text/plain', text: 'hello'},
		},
		{
			type: 'resource',
			resource: {uri: 'file:///b.bin', mimeType: 'application/zip', blob: 'AAA='},
		},
		{type: 'resource_link', uri: 'file:///c.md', name: 'c.md'},
	]);
	t.is(
		out,
		'[resource file:///a.txt]\nhello\n[resource file:///b.bin, application/zip, 2 bytes]\n[resource link: file:///c.md]',
	);
});

test('MCPClient.callTool: keeps unknown blocks as JSON', async t => {
	const out = await callWithContent([{type: 'custom', value: 1}]);
	t.is(out, '{"type":"custom","value":1}');
});

test('MCPClient.callTool: keeps the no output message for empty content', async t => {
	t.is(await callWithContent([]), 'Tool executed successfully (no output)');
});

test('MCPClient.callTool: measures data URL and wrapped base64 by decoded size', async t => {
	const out = await callWithContent([
		{type: 'image', data: 'data:image/png;base64,AAA=', mimeType: 'image/png'},
		{type: 'audio', data: 'AAAA\nAAAA', mimeType: 'audio/wav'},
	]);
	t.is(out, '[image/png, 2 bytes]\n[audio/wav, 6 bytes]');
});

// ============================================================================
// Paginated list results (nextCursor)
// ============================================================================

// Serves two pages per list method, as a server with a small page size does.
const paginatedSdkClient = () => {
	const page = (key: string, params?: {cursor?: string}) =>
		params?.cursor === 'page-2'
			? {[key]: [{name: `${key}_2`, uri: `file:///${key}_2`}]}
			: {
					[key]: [{name: `${key}_1`, uri: `file:///${key}_1`}],
					nextCursor: 'page-2',
				};
	return {
		async connect() {},
		getServerCapabilities: () => ({resources: {}, prompts: {}}),
		async listTools(params?: {cursor?: string}) {
			return page('tools', params);
		},
		async listResources(params?: {cursor?: string}) {
			return page('resources', params);
		},
		async listPrompts(params?: {cursor?: string}) {
			return page('prompts', params);
		},
		async close() {},
	};
};

test('MCPClient.connectToServer: follows nextCursor for tools, resources and prompts', async t => {
	const client = new SeamMCPClient(paginatedSdkClient());

	await client.connectToServer(httpServer);

	t.deepEqual(
		client.getServerTools(httpServer.name).map(tool => tool.name),
		['tools_1', 'tools_2'],
	);
	t.deepEqual(
		client.getServerResources(httpServer.name).map(r => r.name),
		['resources_1', 'resources_2'],
	);
	t.deepEqual(
		client.getServerPrompts(httpServer.name).map(p => p.name),
		['prompts_1', 'prompts_2'],
	);

	await client.disconnect();
});

test('MCPClient.connectToServer: stops paging when a server repeats a cursor', async t => {
	let calls = 0;
	const client = new SeamMCPClient({
		async connect() {},
		getServerCapabilities: () => ({}),
		async listTools() {
			calls++;
			if (calls > 5) throw new Error('paging did not stop');
			return {tools: [{name: `tool_${calls}`}], nextCursor: 'same'};
		},
		async close() {},
	});

	await client.connectToServer(httpServer);

	t.is(calls, 2);

	await client.disconnect();
});
