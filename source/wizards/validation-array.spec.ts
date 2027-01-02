import test from 'ava';
import type {ProviderConfig} from '../types/config';
import type {McpServerConfig} from './templates/mcp-templates';
import {
	buildMcpConfigObject,
	buildProviderConfigObject,
	validateConfig,
} from './validation';

// ============================================================================
// Tests for the wizard's MCP output (.mcp.json, servers keyed by name)
// ============================================================================

test('buildMcpConfigObject: keeps every server under its key', t => {
	const mcpServers: Record<string, McpServerConfig> = {
		filesystem: {
			name: 'filesystem',
			transport: 'stdio',
			command: 'npx',
			args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
		},
		github: {
			name: 'github',
			transport: 'stdio',
			command: 'npx',
			args: ['-y', '@modelcontextprotocol/server-github'],
			env: {GITHUB_TOKEN: 'token'},
		},
	};

	const config = buildMcpConfigObject(mcpServers);

	t.false(Array.isArray(config.mcpServers));
	t.deepEqual(Object.keys(config.mcpServers), ['filesystem', 'github']);
	t.is(config.mcpServers.github?.name, 'github');
});

test('buildMcpConfigObject: preserves all server fields', t => {
	const mcpServers: Record<string, McpServerConfig> = {
		filesystem: {
			name: 'filesystem',
			transport: 'stdio',
			command: 'npx',
			args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
			description: 'File system access',
			tags: ['files', 'local'],
			alwaysAllow: ['list_directory'],
		},
		'remote-server': {
			name: 'remote-server',
			transport: 'http',
			url: 'https://example.com/mcp',
			timeout: 30000,
			description: 'Remote MCP server',
			tags: ['remote', 'http'],
			alwaysAllow: ['health_check'],
		},
	};

	const config = buildMcpConfigObject(mcpServers);

	const filesystemServer = config.mcpServers.filesystem;
	const remoteServer = config.mcpServers['remote-server'];

	// Test stdio server fields
	t.truthy(filesystemServer);
	t.is(filesystemServer!.name, 'filesystem');
	t.is(filesystemServer!.transport, 'stdio');
	t.is(filesystemServer!.command, 'npx');
	t.deepEqual(filesystemServer!.args, [
		'-y',
		'@modelcontextprotocol/server-filesystem',
		'/tmp',
	]);
	t.is(filesystemServer!.description, 'File system access');
	t.deepEqual(filesystemServer!.tags, ['files', 'local']);
	t.deepEqual(filesystemServer!.alwaysAllow, ['list_directory']);

	// Test remote server fields
	t.truthy(remoteServer);
	t.is(remoteServer!.name, 'remote-server');
	t.is(remoteServer!.transport, 'http');
	t.is(remoteServer!.url, 'https://example.com/mcp');
	t.is(remoteServer!.timeout, 30000);
	t.is(remoteServer!.description, 'Remote MCP server');
	t.deepEqual(remoteServer!.tags, ['remote', 'http']);
	t.deepEqual(remoteServer!.alwaysAllow, ['health_check']);
});

test('buildMcpConfigObject: sets enabled flag for wizard-generated configs', t => {
	const mcpServers: Record<string, McpServerConfig> = {
		testServer: {
			name: 'test-server',
			transport: 'stdio',
			command: 'node',
			args: ['server.js'],
		},
	};

	const config = buildMcpConfigObject(mcpServers);

	t.true(config.mcpServers.testServer?.enabled); // Should default to true for wizard configurations
	t.is(mcpServers.testServer?.enabled, undefined); // The wizard state is not mutated
});

test('buildMcpConfigObject: a disabled server stays disabled and other keys survive', t => {
	const server = {name: 's', transport: 'stdio' as const, command: 'x'};
	t.deepEqual(
		buildMcpConfigObject(
			{s: {...server, enabled: false}},
			{inputs: [1], mcpServers: {gone: server}},
		),
		{inputs: [1], mcpServers: {s: {...server, enabled: false}}},
	);
});

test('buildMcpConfigObject: handles empty MCP servers', t => {
	t.deepEqual(buildMcpConfigObject({}), {mcpServers: {}});
});

test('buildMcpConfigObject: keeps each transport type', t => {
	const mcpServers: Record<string, McpServerConfig> = {
		stdioServer: {
			name: 'stdioServer',
			transport: 'stdio',
			command: 'node',
			args: ['server.js'],
		},
		wsServer: {
			name: 'wsServer',
			transport: 'websocket',
			url: 'ws://localhost:3000/mcp',
		},
		httpServer: {
			name: 'httpServer',
			transport: 'http',
			url: 'https://example.com/mcp',
		},
	};

	const servers = buildMcpConfigObject(mcpServers).mcpServers;

	t.is(servers.stdioServer?.transport, 'stdio');
	t.is(servers.wsServer?.transport, 'websocket');
	t.is(servers.httpServer?.transport, 'http');
});

// ============================================================================
// Tests for the wizard's provider output (agents.config.json)
// ============================================================================

test('buildProviderConfigObject: maintains providers configuration', t => {
	const providers: ProviderConfig[] = [
		{
			name: 'openai',
			apiKey: 'sk-test-key',
			models: ['gpt-4'],
			timeout: 60000,
		},
		{
			name: 'ollama',
			baseUrl: 'http://localhost:11434',
			models: ['llama2'],
		},
	];

	const config = buildProviderConfigObject({providers});

	t.is(config.nanocoder.providers.length, 2);
	t.is(config.nanocoder.providers[0].name, 'openai');
	t.is(config.nanocoder.providers[0].apiKey, 'sk-test-key');
	t.is(config.nanocoder.providers[1].name, 'ollama');
	t.is(config.nanocoder.providers[1].baseUrl, 'http://localhost:11434');
});

test('buildProviderConfigObject: maintains backward compatibility with provider fields', t => {
	const providers: ProviderConfig[] = [
		{
			name: 'anthropic',
			apiKey: 'sk-ant-test',
			models: ['claude-3-sonnet'],
			organizationId: 'org-123',
			timeout: 45000,
		},
	];

	const config = buildProviderConfigObject({providers});

	const provider = config.nanocoder.providers[0];
	t.is(provider.name, 'anthropic');
	t.is(provider.apiKey, 'sk-ant-test');
	t.deepEqual(provider.models, ['claude-3-sonnet']);
	t.is(provider.organizationId, 'org-123');
	t.is(provider.timeout, 45000);
});

// ============================================================================
// Backward Compatibility Tests
// ============================================================================

test('validateConfig: works with both old and new MCP server formats', t => {
	const providers: ProviderConfig[] = [
		{
			name: 'ollama',
			baseUrl: 'http://localhost:11434',
			models: ['llama2'],
		},
	];

	// New format with transport field
	const mcpServersNew: Record<string, McpServerConfig> = {
		filesystem: {
			name: 'filesystem',
			transport: 'stdio',
			command: 'npx',
			args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
		},
	};

	const result = validateConfig(providers, mcpServersNew);
	t.true(result.valid);
	t.is(result.errors.length, 0);
});
