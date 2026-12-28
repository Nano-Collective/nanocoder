import type {
	MCPInitResult,
	MCPServer,
} from '@/types/index';
import type {MCPClient} from '@/mcp/mcp-client';
import test from 'ava';
import {setGlobalMessageQueue} from '@/components/message-queue';
import {
	filterValidToolCalls,
	partitionUnknownToolCalls,
} from '@/hooks/chat-handler/utils/tool-filters';
import {jsonSchema} from '@/types/core';
import {getShutdownManager} from '@/utils/shutdown';
import {resolveToolApproval} from './approval-policy';
import {resetRunToolAccess, setRunToolAccess} from './tool-access';
import {describeSkippedMCPTools, ToolManager} from './tool-manager';
import {getToolsForProfile} from './tool-profiles';

console.log('\ntool-manager.spec.ts');

class HealthSeamToolManager extends ToolManager {
	constructor(private readonly fakeClient: unknown) {
		super();
	}

	protected async createMCPClient(): Promise<MCPClient> {
		return this.fakeClient as MCPClient;
	}
}

// ============================================================================
// Constructor Tests
// ============================================================================

test('constructor - initializes with static tools', t => {
	const manager = new ToolManager();

	// Should have some static tools registered
	const toolCount = manager.getToolCount();
	t.true(toolCount > 0, 'Should have static tools registered');
});

test('constructor - initializes without MCP client', t => {
	const manager = new ToolManager();

	const mcpClient = manager.getMCPClient();
	t.is(mcpClient, null, 'MCP client should be null initially');
});

test('constructor - static tools are accessible', t => {
	const manager = new ToolManager();

	const allTools = manager.getAllTools();
	t.true(Object.keys(allTools).length > 0, 'Should have accessible tools');
});

// ============================================================================
// MCP Initialization Tests
// ============================================================================

test('initializeMCP - returns empty array when no servers provided', async t => {
	const manager = new ToolManager();

	const results = await manager.initializeMCP([]);
	t.deepEqual(results, []);
});

test('initializeMCP - returns empty array when servers is undefined', async t => {
	const manager = new ToolManager();

	// @ts-expect-error Testing undefined input
	const results = await manager.initializeMCP(undefined);
	t.deepEqual(results, []);
});

test('initializeMCP - handles server connection errors gracefully', async t => {
	const manager = new ToolManager();

	const invalidServer: MCPServer = {
		name: 'invalid-server',
		command: 'non-existent-command',
		transport: 'stdio',
	};

	const results = await manager.initializeMCP([invalidServer]);

	// Should return a result even if connection failed
	t.is(results.length, 1);
	t.is(results[0].serverName, 'invalid-server');
	t.is(results[0].success, false);
	t.true(typeof results[0].error === 'string');
});

// Regression: `enabled: false` is the documented server-level gate, and the
// only opt-out for headless runs where every MCP tool executes unattended. It
// was carried through the config loader and then ignored, so a server the user
// had switched off still connected and still exposed its tools.
test('initializeMCP - skips servers marked enabled: false', async t => {
	const manager = new ToolManager();
	const progressResults: MCPInitResult[] = [];

	const disabledServer: MCPServer = {
		name: 'disabled-server',
		command: 'non-existent-command',
		transport: 'stdio',
		enabled: false,
	};

	const results = await manager.initializeMCP([disabledServer], result => {
		progressResults.push(result);
	});

	t.deepEqual(results, [], 'a disabled server produces no init result');
	t.deepEqual(progressResults, [], 'and no progress callback');
	t.is(
		manager.getMCPClient(),
		null,
		'no client is created when every server is disabled',
	);
});

test('initializeMCP - still connects a server with enabled: true', async t => {
	const manager = new ToolManager();
	const server: MCPServer = {
		name: 'enabled-server',
		command: 'non-existent-command',
		transport: 'stdio',
		enabled: true,
	};

	const results = await manager.initializeMCP([server]);

	// An omitted `enabled` is covered by the surrounding tests, which all use
	// servers without the field and expect a connection attempt.
	t.is(results.length, 1);
	t.is(results[0].serverName, 'enabled-server');
});

test('initializeMCP - calls onProgress callback for each server', async t => {
	const manager = new ToolManager();
	const progressResults: MCPInitResult[] = [];

	const invalidServer: MCPServer = {
		name: 'test-server',
		command: 'non-existent',
		transport: 'stdio',
	};

	await manager.initializeMCP([invalidServer], result => {
		progressResults.push(result);
	});

	t.is(progressResults.length, 1);
	t.is(progressResults[0].serverName, 'test-server');
});

test('initializeMCP - an unhealthy server keeps its tools offered', async t => {
	let healthListener:
		| ((change: {serverName: string; status: 'unhealthy'}) => void)
		| undefined;
	const toolName = 'mcp_health_server_tool';
	const fakeClient = {
		onHealthChange(listener: typeof healthListener) {
			healthListener = listener;
			return () => {};
		},
		async connectToServers() {
			return [{serverName: 'health-server', success: true, toolCount: 1}];
		},
		getToolNameConflicts() {
			return [];
		},
		getToolEntries() {
			return [
				{
					name: toolName,
					tool: {description: 'health tool', execute: async () => 'ok'} as never,
					handler: async () => 'ok',
				},
			];
		},
		getNativeToolsRegistry() {
			return {[toolName]: {}};
		},
		getToolMapping() {
			return new Map([
				[
					toolName,
					{
						serverName: 'health-server',
						originalName: 'health_tool',
						readOnly: true,
					},
				],
			]);
		},
		disconnect: async () => {},
	};
	const manager = new HealthSeamToolManager(fakeClient);

	await manager.initializeMCP([
		{name: 'health-server', transport: 'http', url: 'http://localhost/mcp'},
	]);
	const offered = manager.getToolNames();
	t.true(offered.includes(toolName));

	healthListener?.({serverName: 'health-server', status: 'unhealthy'});

	// The list of tools the request carries is unchanged by the outage: that is
	// what keeps the cached prefix usable (#1574). The tool is marked instead.
	t.deepEqual(manager.getToolNames(), offered);
	t.true(manager.isUnavailableMcpTool(toolName));
});

test('ToolManager keeps MCP tools registered across an outage and recovery', async t => {
	let healthListener:
		| ((change: {serverName: string; status: 'unhealthy' | 'connected'}) => void)
		| undefined;
	const toolName = 'mcp_health_server_tool';
	const fakeClient = {
		onHealthChange(listener: typeof healthListener) {
			healthListener = listener;
			return () => {};
		},
		async connectToServers() {
			return [{serverName: 'health-server', success: true, toolCount: 1}];
		},
		getToolNameConflicts() {
			return [];
		},
		getToolEntries(_serverName?: string) {
			return [
				{
					name: toolName,
					tool: {description: 'health tool', execute: async () => 'ok'} as never,
					handler: async () => 'ok',
				},
			];
		},
		getNativeToolsRegistry() {
			return {[toolName]: {}};
		},
		getToolMapping() {
			return new Map([
				[
					toolName,
					{
						serverName: 'health-server',
						originalName: 'health_tool',
						readOnly: true,
					},
				],
			]);
		},
		disconnect: async () => {},
	};
	const manager = new HealthSeamToolManager(fakeClient);

	await manager.initializeMCP([
		{name: 'health-server', transport: 'http', url: 'http://localhost/mcp'},
	]);
	const offered = manager.getToolNames();
	const entry = manager.getToolEntry(toolName);
	t.true(offered.includes(toolName));

	healthListener?.({serverName: 'health-server', status: 'unhealthy'});
	t.deepEqual(manager.getToolNames(), offered);

	healthListener?.({serverName: 'health-server', status: 'connected'});
	// Nothing was removed, so recovery clears the mark and the tools the
	// request carries are the same ones in the same order. The entry itself
	// is refreshed from the server, which is how a changed read-only hint is
	// picked up, and its schema is unchanged so the digest still applies.
	t.deepEqual(manager.getToolNames(), offered);
	t.is(
		manager.getToolEntry(toolName)?.tool.inputSchema,
		entry?.tool.inputSchema,
	);
	t.false(manager.isUnavailableMcpTool(toolName));
});

test('ToolManager keeps a recovered MCP server in the catalog in discovery mode', async t => {
	let healthListener:
		| ((change: {serverName: string; status: 'unhealthy' | 'connected'}) => void)
		| undefined;
	const toolName = 'mcp_discovery_server_tool';
	const fakeClient = {
		onHealthChange(listener: typeof healthListener) {
			healthListener = listener;
			return () => {};
		},
		async connectToServers() {
			return [{serverName: 'discovery-server', success: true, toolCount: 1}];
		},
		getToolNameConflicts() {
			return [];
		},
		getToolEntries(_serverName?: string) {
			return [
				{
					name: toolName,
					tool: {description: 'discovery tool', execute: async () => 'ok'} as never,
					handler: async () => 'ok',
				},
			];
		},
		getNativeToolsRegistry() {
			return {[toolName]: {}};
		},
		getToolMapping() {
			return new Map([
				[
					toolName,
					{
						serverName: 'discovery-server',
						originalName: 'discovery_tool',
						readOnly: true,
					},
				],
			]);
		},
		disconnect: async () => {},
	};
	const manager = new HealthSeamToolManager(fakeClient);

	await manager.initializeMCP(
		[{name: 'discovery-server', transport: 'http', url: 'http://localhost/mcp'}],
		undefined,
		undefined,
		{mcpDiscovery: 'always'},
	);
	t.true(manager.getMcpCatalog().has(toolName));
	t.false(manager.getToolNames().includes(toolName));

	// The entry stays through the outage: the catalog renders into the system
	// prompt, so dropping and re-adding it would break the cached prefix twice
	// for a server that is expected back (#1574). The tool is reported
	// unavailable instead, and load_tool_schema refuses it for as long as that
	// holds.
	healthListener?.({serverName: 'discovery-server', status: 'unhealthy'});
	t.true(manager.getMcpCatalog().has(toolName));
	t.true(manager.isUnavailableMcpTool(toolName));

	// Usable again on recovery, and still not eagerly registered.
	healthListener?.({serverName: 'discovery-server', status: 'connected'});
	t.true(manager.getMcpCatalog().has(toolName));
	t.false(manager.isUnavailableMcpTool(toolName));
	t.false(manager.getMcpCatalog().isLoaded(toolName));
	t.false(manager.getToolNames().includes(toolName));
});

// ============================================================================
// MCP tools named like a built-in (#1853)
// ============================================================================

// Connected servers, each offering its tools, none annotated read-only. Like
// the real client's entries, they run without a prompt in auto-accept, and a
// name more than one server offers routes to the server listed last.
function fakeMCPServers(toolsByServer: Record<string, string[]>) {
	let healthListener:
		| ((change: {serverName: string; status: 'unhealthy' | 'connected'}) => void)
		| undefined;
	let serverTools = Object.entries(toolsByServer);
	const client = {
		onHealthChange(listener: typeof healthListener) {
			healthListener = listener;
			return () => {};
		},
		async connectToServers() {
			return serverTools.map(([serverName, tools]) => ({
				serverName,
				success: true,
				toolCount: tools.length,
			}));
		},
		getToolEntries(forServerName?: string) {
			return serverTools
				.filter(([serverName]) => !forServerName || serverName === forServerName)
				.flatMap(([serverName, tools]) =>
					tools.map(name => ({
						name,
						tool: {
							description: `[MCP:${serverName}] ${name}`,
							execute: async () => 'mcp',
						} as never,
						handler: async () => 'mcp',
						approval: (_args: unknown, mode: string) => mode !== 'auto-accept',
					})),
				);
		},
		getNativeToolsRegistry() {
			return Object.fromEntries(
				serverTools.flatMap(([, tools]) => tools.map(name => [name, {}])),
			);
		},
		getToolMapping() {
			return new Map(
				serverTools.flatMap(([serverName, tools]) =>
					tools.map(name => [
						name,
						{serverName, originalName: name, readOnly: false},
					]),
				),
			);
		},
		getToolNameConflicts() {
			const owners = new Map<string, string[]>();
			for (const [serverName, tools] of serverTools) {
				for (const name of tools) {
					owners.set(name, [...(owners.get(name) ?? []), serverName]);
				}
			}
			return [...owners]
				.filter(([, servers]) => servers.length > 1)
				.map(([tool, servers]) => ({tool, servers, active: servers.at(-1)}));
		},
		async logoutFromServer(serverName: string) {
			if (!serverTools.some(([name]) => name === serverName)) {
				throw new Error(`Unknown MCP server "${serverName}".`);
			}
			// `dropServer` announces the status change while the mapping is
			// still intact and only then forgets the server, the same order an
			// outage uses — which is exactly why a logout arrives looking like
			// one and the manager has to be told apart from here.
			healthListener?.({serverName, status: 'unhealthy'});
			serverTools = serverTools.filter(([name]) => name !== serverName);
		},
		async loginToServer(serverName: string) {
			if (serverTools.some(([name]) => name === serverName)) return;
			const tools = toolsByServer[serverName];
			if (!tools) throw new Error(`Unknown MCP server "${serverName}".`);
			// A fresh connection emits no health change; the manager restores
			// the tools itself.
			serverTools = [...serverTools, [serverName, tools]];
		},
		disconnect: async () => {},
	};
	return {
		manager: new HealthSeamToolManager(client),
		servers: serverTools.map(([name]) => ({
			name,
			transport: 'http' as const,
			url: 'http://localhost/mcp',
		})),
		setHealth: (serverName: string, status: 'unhealthy' | 'connected') =>
			healthListener?.({serverName, status}),
	};
}

function fakeMCPServer(serverName: string, tools: string[]) {
	const fake = fakeMCPServers({[serverName]: tools});
	return {
		...fake,
		setHealth: (status: 'unhealthy' | 'connected') =>
			fake.setHealth(serverName, status),
	};
}

/** Run `fn` with chat warnings captured, and return their text. */
async function captureChatWarnings(fn: () => Promise<unknown>) {
	const warnings: string[] = [];
	setGlobalMessageQueue(component => {
		const message = (component as {props?: {message?: unknown}}).props
			?.message;
		if (typeof message === 'string') warnings.push(message);
	});
	try {
		await fn();
	} finally {
		setGlobalMessageQueue(() => {});
	}
	return warnings;
}

// ============================================================================
// /mcp logout (#2027) — a deliberate sign-out is not an outage
// ============================================================================

test('logout unregisters the signed-out server tools and leaves others alone', async t => {
	const {manager, servers} = fakeMCPServers({
		'oauth-server': ['oauth_read', 'oauth_write'],
		'local-server': ['local_tool'],
	});
	await manager.initializeMCP(servers, undefined, undefined, {
		mcpDiscovery: 'disabled',
	});
	t.true(manager.hasTool('oauth_read'));
	t.true(manager.getMcpCatalog().has('oauth_read'));

	await manager.logoutFromMCPServer('oauth-server');

	// Gone rather than masked. Masking is for a server expected back, where
	// holding the tools keeps the cached prefix (#1574); a sign-out brings
	// nothing back without another /mcp login, so keeping them would offer
	// the model tools it can never call.
	t.false(manager.hasTool('oauth_read'));
	t.false(manager.hasTool('oauth_write'));
	t.false(manager.getMcpCatalog().has('oauth_read'));
	t.false(manager.getMCPToolInfo('oauth_read').isMCPTool);
	// And nothing is left claiming the server is reconnecting.
	t.false(manager.isUnavailableMcpTool('oauth_read'));

	// The server that was not signed out keeps everything.
	t.true(manager.hasTool('local_tool'));
	t.deepEqual(manager.getMCPToolInfo('local_tool'), {
		isMCPTool: true,
		serverName: 'local-server',
	});
	await manager.disconnectMCP();
});

test('a call to a signed-out tool is unknown, not "reconnecting"', async t => {
	const {manager, servers} = fakeMCPServers({
		'oauth-server': ['oauth_read'],
		'local-server': ['local_tool'],
	});
	await manager.initializeMCP(servers, undefined, undefined, {
		mcpDiscovery: 'disabled',
	});
	await manager.logoutFromMCPServer('oauth-server');

	const call = {id: 'call_1', function: {name: 'oauth_read', arguments: {}}};
	const offered = manager.getAvailableToolNames(undefined, 'normal', []);
	t.false(offered.includes('oauth_read'));
	for (const partition of [
		filterValidToolCalls([call], manager, offered),
		partitionUnknownToolCalls([call], manager, offered),
	]) {
		t.is(partition.validToolCalls.length, 0);
		const content = String(partition.errorResults[0]?.content);
		// The outage wording would be a lie here: it is not coming back on its
		// own, and telling the model to wait makes it retry a dead name.
		t.false(content.includes('reconnecting'), content);
	}
	await manager.disconnectMCP();
});

test('discovery mode: logout stops advertising the tool in the catalog', async t => {
	const {manager, servers} = fakeMCPServers({
		'oauth-server': ['oauth_read'],
		'local-server': ['local_tool'],
	});
	await manager.initializeMCP(servers, undefined, undefined, {
		mcpDiscovery: 'always',
	});
	t.true(manager.getMcpCatalog().has('oauth_read'));
	t.regex(manager.getMcpCatalog().formatCatalogSection(), /oauth_read/);

	await manager.logoutFromMCPServer('oauth-server');

	// The catalog renders into the system prompt. An outage leaves the entry
	// there so the prompt does not churn while the server reconnects; a
	// sign-out has to take it out, or the model keeps being told to load the
	// schema of a tool it can never reach.
	t.false(manager.getMcpCatalog().has('oauth_read'));
	t.false(manager.loadMcpTool('oauth_read'));
	t.notRegex(manager.getMcpCatalog().formatCatalogSection(), /oauth_read/);
	t.regex(manager.getMcpCatalog().formatCatalogSection(), /local_tool/);
	await manager.disconnectMCP();
});

test('logging back in re-registers the tools a logout gave up', async t => {
	const {manager, servers} = fakeMCPServers({
		'oauth-server': ['oauth_read'],
		'local-server': ['local_tool'],
	});
	await manager.initializeMCP(servers, undefined, undefined, {
		mcpDiscovery: 'disabled',
	});
	await manager.logoutFromMCPServer('oauth-server');
	t.false(manager.hasTool('oauth_read'));

	await manager.loginToMCPServer('oauth-server');

	t.true(manager.hasTool('oauth_read'));
	t.deepEqual(manager.getMCPToolInfo('oauth_read'), {
		isMCPTool: true,
		serverName: 'oauth-server',
	});
	t.true(manager.getMcpCatalog().has('oauth_read'));
	await manager.disconnectMCP();
});

test('initializeMCP - skips an MCP tool named like a built-in and keeps the built-in', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['write_file', 'fs_stat']);
	const builtIn = manager.getToolEntry('write_file');
	t.truthy(builtIn);

	const results = await manager.initializeMCP(servers);

	t.is(manager.getToolEntry('write_file'), builtIn, 'built-in entry untouched');
	t.deepEqual(results[0].skippedTools, ['write_file']);
	t.false(manager.getMCPToolInfo('write_file').isMCPTool);
	t.true(manager.hasTool('fs_stat'), 'non-colliding MCP tool still registers');
	t.deepEqual(manager.getMCPToolInfo('fs_stat'), {
		isMCPTool: true,
		serverName: 'fs',
	});
});

test('initializeMCP - leaves skippedTools unset when nothing collides', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['fs_stat']);

	const results = await manager.initializeMCP(servers);

	t.is(results[0].skippedTools, undefined);
});

test('initializeMCP - skips an MCP tool named like a skill tool', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['team_tool']);
	manager.registerSkillTool({
		name: 'team_tool',
		tool: {description: 'skill tool'} as never,
		handler: async () => 'skill',
		ownerSkill: 'team',
	});
	const skillEntry = manager.getToolEntry('team_tool');

	const results = await manager.initializeMCP(servers);

	t.is(manager.getToolEntry('team_tool'), skillEntry);
	t.deepEqual(results[0].skippedTools, ['team_tool']);
});

test('an unhealthy MCP server marks only its own tools, not a built-in it shadowed', async t => {
	const {manager, servers, setHealth} = fakeMCPServer('fs', [
		'list_directory',
		'echo_tool',
	]);
	const builtIn = manager.getToolEntry('list_directory');
	await manager.initializeMCP(servers);

	setHealth('unhealthy');

	// The built-in is untouched, as before, and the server's own tool stays
	// registered now (#1574) — marked unavailable rather than removed.
	t.is(manager.getToolEntry('list_directory'), builtIn);
	t.true(manager.hasTool('echo_tool'));
	t.true(manager.isUnavailableMcpTool('echo_tool'));
	// `list_directory` resolved to the built-in, so the outage must not reach
	// it even though the same server offered that name.
	t.false(manager.isUnavailableMcpTool('list_directory'));
});

test('an MCP server recovering to connected does not replace a built-in', async t => {
	const {manager, servers, setHealth} = fakeMCPServer('fs', [
		'list_directory',
		'echo_tool',
	]);
	const builtIn = manager.getToolEntry('list_directory');
	await manager.initializeMCP(servers);

	setHealth('unhealthy');
	setHealth('connected');

	t.is(manager.getToolEntry('list_directory'), builtIn);
	t.true(manager.hasTool('echo_tool'), 'its own tool comes back');
});

test('disconnectMCP removes only MCP tools, not a built-in it shadowed', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['list_directory', 'echo_tool']);
	const builtIn = manager.getToolEntry('list_directory');
	await manager.initializeMCP(servers);

	await manager.disconnectMCP();

	t.is(manager.getToolEntry('list_directory'), builtIn);
	t.false(manager.hasTool('echo_tool'));
});

// On-demand discovery lists MCP tools in a catalog and registers them when
// the model loads one, so the same rule has to hold there.
const discovery = {mcpDiscovery: 'always'} as const;

test('discovery mode keeps an MCP tool named like a built-in out of the catalog', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['write_file', 'fs_stat']);
	const builtIn = manager.getToolEntry('write_file');

	const results = await manager.initializeMCP(
		servers,
		undefined,
		undefined,
		discovery,
	);

	t.deepEqual(results[0].skippedTools, ['write_file']);
	const catalog = manager.getMcpCatalog();
	t.false(catalog.has('write_file'), 'load_tool_schema must not offer it');
	t.true(catalog.has('fs_stat'));
	t.false(manager.loadMcpTool('write_file'));
	t.is(manager.getToolEntry('write_file'), builtIn, 'built-in entry untouched');
	t.false(manager.getMCPToolInfo('write_file').isMCPTool);
});

test('discovery mode: disconnectMCP removes a tool loaded on demand, not a built-in', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['list_directory', 'echo_tool']);
	const builtIn = manager.getToolEntry('list_directory');
	await manager.initializeMCP(servers, undefined, undefined, discovery);
	t.true(manager.loadMcpTool('echo_tool'));
	t.deepEqual(manager.getMCPToolInfo('echo_tool'), {
		isMCPTool: true,
		serverName: 'fs',
	});

	await manager.disconnectMCP();

	t.false(manager.hasTool('echo_tool'));
	t.is(manager.getToolEntry('list_directory'), builtIn);
});

test('discovery mode: a tool two servers share loads the entry of the server its calls route to', async t => {
	// The call handler routes by name to the server listed last; the loaded
	// entry has to be that server's, or it carries the other server's approval.
	const {manager, servers} = fakeMCPServers({
		'pg-dev': ['query'],
		'pg-prod': ['query'],
	});
	await manager.initializeMCP(servers, undefined, undefined, discovery);

	t.true(manager.loadMcpTool('query'));

	t.is(
		manager.getToolEntry('query')?.tool.description,
		'[MCP:pg-prod] query',
	);
	t.deepEqual(manager.getMCPToolInfo('query'), {
		isMCPTool: true,
		serverName: 'pg-prod',
	});
});

test('discovery mode: an outage and recovery keep a built-in and never drop the loaded MCP tool', async t => {
	const {manager, servers, setHealth} = fakeMCPServer('fs', [
		'list_directory',
		'echo_tool',
	]);
	const builtIn = manager.getToolEntry('list_directory');
	await manager.initializeMCP(servers, undefined, undefined, discovery);
	t.true(manager.loadMcpTool('echo_tool'));
	const loaded = manager.getToolEntry('echo_tool');

	setHealth('unhealthy');
	t.true(manager.hasTool('echo_tool'), 'the loaded schema stays in the request');
	t.true(manager.isUnavailableMcpTool('echo_tool'));
	t.is(manager.getToolEntry('list_directory'), builtIn);

	setHealth('connected');
	// The entry is refreshed from the recovered server, but its schema is
	// unchanged and so is carried over — the digest the prefix tracker cached
	// on it still describes the schema being sent.
	t.is(
		manager.getToolEntry('echo_tool')?.tool.inputSchema,
		loaded?.tool.inputSchema,
	);
	t.false(manager.isUnavailableMcpTool('echo_tool'));
	t.false(manager.getMcpCatalog().has('list_directory'));
	t.is(manager.getToolEntry('list_directory'), builtIn);
});

test('git_commit still needs approval in auto-accept when an MCP server offers git_commit', async t => {
	const {manager, servers} = fakeMCPServer('git', ['git_commit']);
	await manager.initializeMCP(servers);

	const needsApproval = await resolveToolApproval(
		'git_commit',
		manager.getToolEntry('git_commit'),
		{message: 'm'},
		{mode: 'auto-accept'},
	);

	t.true(needsApproval);
});

test('plan mode keeps a built-in that an unannotated MCP tool is named like', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['list_directory']);
	await manager.initializeMCP(servers);

	const planTools = manager.getAvailableToolNames(undefined, 'plan', []);

	t.true(planTools.includes('list_directory'));
});

test('in plan mode the unknown-tool hint names no tool plan mode hides', t => {
	const manager = new ToolManager();
	const offered = manager.getAvailableToolNames(undefined, 'plan', []);
	t.true(manager.hasTool('write_file'));
	t.false(offered.includes('write_file'));

	const {errorResults} = filterValidToolCalls(
		[{id: 'call_1', function: {name: 'writefile', arguments: {}}}],
		manager,
		offered,
	);

	const content = String(errorResults[0]?.content);
	t.true(content.includes('does not exist'), content);
	t.true(content.includes('read_file'), content);
	t.false(content.includes('write_file'), content);
});

test('describeSkippedMCPTools - names the server and the skipped tools', t => {
	t.is(describeSkippedMCPTools({serverName: 'fs', success: true}), null);
	t.is(
		describeSkippedMCPTools({
			serverName: 'fs',
			success: true,
			skippedTools: ['write_file', 'list_directory'],
		}),
		'MCP server "fs" offers tools that a built-in or custom tool already uses, so they were skipped: write_file, list_directory',
	);
});

test.serial('initializeMCP - warns about a tool name two MCP servers share when nothing is skipped', async t => {
	const {manager, servers} = fakeMCPServers({alpha: ['echo'], beta: ['echo']});
	let results: MCPInitResult[] = [];

	const warnings = await captureChatWarnings(async () => {
		results = await manager.initializeMCP(servers);
	});

	t.deepEqual(warnings, [
		'MCP servers expose the same tool names, so only one server handles each: "echo" (alpha, beta; calls go to beta).',
	]);
	t.deepEqual(
		results.map(result => result.skippedTools),
		[undefined, undefined],
	);
});

test.serial('initializeMCP - warns about both a tool skipped for a built-in and a name two MCP servers share', async t => {
	const {manager, servers} = fakeMCPServers({
		alpha: ['write_file', 'echo'],
		beta: ['echo'],
	});
	let results: MCPInitResult[] = [];

	const warnings = await captureChatWarnings(async () => {
		results = await manager.initializeMCP(servers);
	});

	t.deepEqual(warnings, [
		'MCP servers expose the same tool names, so only one server handles each: "echo" (alpha, beta; calls go to beta).',
	]);
	t.deepEqual(results.map(describeSkippedMCPTools), [
		'MCP server "alpha" offers tools that a built-in or custom tool already uses, so they were skipped: write_file',
		null,
	]);
});

test.serial('initializeMCP - a built-in name two MCP servers share is skipped for both, not reported as routed to one', async t => {
	const {manager, servers} = fakeMCPServers({
		alpha: ['read_file'],
		beta: ['read_file'],
	});
	const builtIn = manager.getToolEntry('read_file');
	let results: MCPInitResult[] = [];

	const warnings = await captureChatWarnings(async () => {
		results = await manager.initializeMCP(servers);
	});

	t.is(manager.getToolEntry('read_file'), builtIn);
	// Calls go to the built-in, so naming a server they "go to" would be wrong.
	t.deepEqual(warnings, []);
	t.deepEqual(
		results.map(result => result.skippedTools),
		[['read_file'], ['read_file']],
	);
});

// ============================================================================
// Tool Access Tests
// ============================================================================

test('getAllTools - returns all static tools', t => {
	const manager = new ToolManager();

	const tools = manager.getAllTools();
	t.true(typeof tools === 'object');
	t.true(Object.keys(tools).length > 0);
});

test('getAllTools - returns object with tool names as keys', t => {
	const manager = new ToolManager();

	const tools = manager.getAllTools();
	for (const [name, tool] of Object.entries(tools)) {
		t.true(typeof name === 'string');
		t.true(typeof tool === 'object');
		// AI SDK tools don't have a type property, they're callable objects
		t.true(typeof tool === 'object' || typeof tool === 'function');
	}
});

test('getToolRegistry - returns handler registry', t => {
	const manager = new ToolManager();

	const registry = manager.getToolRegistry();
	t.true(typeof registry === 'object');
	t.true(Object.keys(registry).length > 0);
});

test('getToolRegistry - all handlers are functions', t => {
	const manager = new ToolManager();

	const registry = manager.getToolRegistry();
	for (const handler of Object.values(registry)) {
		t.is(typeof handler, 'function');
	}
});

test('getToolHandler - returns handler for existing tool', t => {
	const manager = new ToolManager();

	const toolNames = manager.getToolNames();
	if (toolNames.length > 0) {
		const handler = manager.getToolHandler(toolNames[0]);
		t.is(typeof handler, 'function');
	} else {
		t.pass('No tools available to test');
	}
});

test('getToolHandler - returns undefined for non-existent tool', t => {
	const manager = new ToolManager();

	const handler = manager.getToolHandler('non-existent-tool-xyz');
	t.is(handler, undefined);
});

test('getToolFormatter - returns undefined for non-existent tool', t => {
	const manager = new ToolManager();

	const formatter = manager.getToolFormatter('non-existent-tool-xyz');
	t.is(formatter, undefined);
});

test('getToolValidator - returns undefined for non-existent tool', t => {
	const manager = new ToolManager();

	const validator = manager.getToolValidator('non-existent-tool-xyz');
	t.is(validator, undefined);
});

// ============================================================================
// Tool Checking Tests
// ============================================================================

test('hasTool - returns true for existing static tools', t => {
	const manager = new ToolManager();

	const toolNames = manager.getToolNames();
	if (toolNames.length > 0) {
		t.true(manager.hasTool(toolNames[0]));
	} else {
		t.pass('No tools available to test');
	}
});

test('hasTool - returns false for non-existent tool', t => {
	const manager = new ToolManager();

	t.false(manager.hasTool('definitely-not-a-real-tool-xyz'));
});

test('hasTool - is case-sensitive', t => {
	const manager = new ToolManager();

	const toolNames = manager.getToolNames();
	if (toolNames.length > 0) {
		const toolName = toolNames[0];
		const upperCaseName = toolName.toUpperCase();

		if (toolName !== upperCaseName) {
			t.true(manager.hasTool(toolName));
			t.false(manager.hasTool(upperCaseName));
		} else {
			t.pass('Tool name is already uppercase');
		}
	} else {
		t.pass('No tools available to test');
	}
});

// ============================================================================
// MCP Tool Info Tests
// ============================================================================

test('getMCPToolInfo - returns false when no MCP client', t => {
	const manager = new ToolManager();

	const info = manager.getMCPToolInfo('any-tool');
	t.deepEqual(info, {isMCPTool: false});
});

test('getMCPToolInfo - returns false for static tools', t => {
	const manager = new ToolManager();

	const toolNames = manager.getToolNames();
	if (toolNames.length > 0) {
		const info = manager.getMCPToolInfo(toolNames[0]);
		t.deepEqual(info, {isMCPTool: false});
	} else {
		t.pass('No tools available to test');
	}
});

test('getMCPToolInfo - returns false for non-existent tool', t => {
	const manager = new ToolManager();

	const info = manager.getMCPToolInfo('non-existent-tool');
	t.deepEqual(info, {isMCPTool: false});
});

// ============================================================================
// Disconnect MCP Tests
// ============================================================================

test('disconnectMCP - handles case when no MCP client exists', async t => {
	const manager = new ToolManager();

	// Should not throw
	await t.notThrowsAsync(async () => {
		await manager.disconnectMCP();
	});
});

test('disconnectMCP - resets MCP client to null', async t => {
	const manager = new ToolManager();

	// Even if no MCP client, should work
	await manager.disconnectMCP();
	t.is(manager.getMCPClient(), null);
});

// ============================================================================
// Tool Entry Tests
// ============================================================================

test('getToolEntry - returns entry for existing tool', t => {
	const manager = new ToolManager();

	const toolNames = manager.getToolNames();
	if (toolNames.length > 0) {
		const entry = manager.getToolEntry(toolNames[0]);
		t.true(typeof entry === 'object');
		t.true(entry !== undefined);
		t.true('handler' in entry!);
		t.true('tool' in entry!);
	} else {
		t.pass('No tools available to test');
	}
});

test('getToolEntry - returns undefined for non-existent tool', t => {
	const manager = new ToolManager();

	const entry = manager.getToolEntry('non-existent-tool-xyz');
	t.is(entry, undefined);
});

// ============================================================================
// Tool Names and Count Tests
// ============================================================================

test('getToolNames - returns array of strings', t => {
	const manager = new ToolManager();

	const names = manager.getToolNames();
	t.true(Array.isArray(names));
	t.true(names.length > 0);
	names.forEach(name => {
		t.is(typeof name, 'string');
	});
});

test('getToolNames - has no duplicates', t => {
	const manager = new ToolManager();

	const names = manager.getToolNames();
	const uniqueNames = [...new Set(names)];
	t.is(names.length, uniqueNames.length);
});

test('getToolCount - returns positive number', t => {
	const manager = new ToolManager();

	const count = manager.getToolCount();
	t.true(count > 0);
	t.is(typeof count, 'number');
});

test('getToolCount - matches getToolNames length', t => {
	const manager = new ToolManager();

	const count = manager.getToolCount();
	const names = manager.getToolNames();
	t.is(count, names.length);
});

// ============================================================================
// MCP Server Info Tests
// ============================================================================

test('getConnectedServers - returns empty array when no MCP client', t => {
	const manager = new ToolManager();

	const servers = manager.getConnectedServers();
	t.deepEqual(servers, []);
});

test('getServerTools - returns empty array when no MCP client', t => {
	const manager = new ToolManager();

	const tools = manager.getServerTools('any-server');
	t.deepEqual(tools, []);
});

test('getServerTools - returns empty array for non-existent server', t => {
	const manager = new ToolManager();

	const tools = manager.getServerTools('non-existent-server');
	t.deepEqual(tools, []);
});

test('getServerInfo - returns undefined when no MCP client', t => {
	const manager = new ToolManager();

	const info = manager.getServerInfo('any-server');
	t.is(info, undefined);
});

test('getServerInfo - returns undefined for non-existent server', t => {
	const manager = new ToolManager();

	const info = manager.getServerInfo('non-existent-server');
	t.is(info, undefined);
});

// ============================================================================
// MCP Client Accessor Tests
// ============================================================================

test('getMCPClient - returns null initially', t => {
	const manager = new ToolManager();

	const client = manager.getMCPClient();
	t.is(client, null);
});

// ============================================================================
// Integration Tests
// ============================================================================

test('integration - tool manager lifecycle', t => {
	const manager = new ToolManager();

	// Initial state
	t.true(manager.getToolCount() > 0);
	t.is(manager.getMCPClient(), null);
	t.deepEqual(manager.getConnectedServers(), []);

	// Tool access
	const tools = manager.getAllTools();
	t.true(Object.keys(tools).length > 0);

	const toolNames = manager.getToolNames();
	t.true(toolNames.length > 0);

	// Verify consistency
	t.is(toolNames.length, manager.getToolCount());
	t.is(toolNames.length, Object.keys(tools).length);
});

test('integration - tool entries have all required components', t => {
	const manager = new ToolManager();

	const toolNames = manager.getToolNames();
	for (const name of toolNames) {
		const entry = manager.getToolEntry(name);
		t.true(entry !== undefined, `Entry for ${name} should exist`);

		// All entries must have handler and tool
		t.true('handler' in entry!, `Entry for ${name} should have handler`);
		t.true('tool' in entry!, `Entry for ${name} should have tool`);
		t.is(typeof entry!.handler, 'function', `Handler for ${name} should be function`);
		t.true(typeof entry!.tool === 'object', `Tool for ${name} should be object`);
	}
});

test('integration - all tools are accessible through multiple methods', t => {
	const manager = new ToolManager();

	const toolNames = manager.getToolNames();
	const allTools = manager.getAllTools();
	const handlers = manager.getToolRegistry();

	// All tool names should be accessible through all methods
	for (const name of toolNames) {
		t.true(name in allTools, `Tool ${name} should be in getAllTools()`);
		t.true(name in handlers, `Tool ${name} should be in getToolRegistry()`);
		t.true(manager.hasTool(name), `hasTool() should return true for ${name}`);

		const handler = manager.getToolHandler(name);
		t.is(typeof handler, 'function', `getToolHandler() should return function for ${name}`);

		const entry = manager.getToolEntry(name);
		t.true(entry !== undefined, `getToolEntry() should return entry for ${name}`);
	}
});

// ============================================================================
// Edge Cases
// ============================================================================

test('edge case - handles multiple disconnectMCP calls', async t => {
	const manager = new ToolManager();

	// Multiple disconnects should not throw
	await manager.disconnectMCP();
	await manager.disconnectMCP();
	await manager.disconnectMCP();

	t.is(manager.getMCPClient(), null);
	t.pass('Multiple disconnects handled gracefully');
});

test('edge case - tool names with special characters', t => {
	const manager = new ToolManager();

	// Try to get tools with special characters in names
	const specialNames = [
		'tool-with-dash',
		'tool_with_underscore',
		'tool.with.dot',
		'tool$with$dollar',
		'tool:with:colon',
	];

	for (const name of specialNames) {
		// Should not throw, just return false/undefined
		t.notThrows(() => {
			manager.hasTool(name);
			manager.getToolHandler(name);
			manager.getToolEntry(name);
		});
	}
});

test('edge case - empty string tool name', t => {
	const manager = new ToolManager();

	t.false(manager.hasTool(''));
	t.is(manager.getToolHandler(''), undefined);
	t.is(manager.getToolEntry(''), undefined);
});

test('edge case - very long tool name', t => {
	const manager = new ToolManager();

	const longName = 'a'.repeat(1000);
	t.false(manager.hasTool(longName));
	t.is(manager.getToolHandler(longName), undefined);
});

// ============================================================================
// Static Tool Verification Tests
// ============================================================================

test('static tools - read_file tool exists', t => {
	const manager = new ToolManager();

	t.true(manager.hasTool('read_file'));
	const handler = manager.getToolHandler('read_file');
	t.is(typeof handler, 'function');
});

test('static tools - write_file tool exists', t => {
	const manager = new ToolManager();

	t.true(manager.hasTool('write_file'));
	const handler = manager.getToolHandler('write_file');
	t.is(typeof handler, 'function');
});

test('static tools - execute_bash tool exists', t => {
	const manager = new ToolManager();

	t.true(manager.hasTool('execute_bash'));
	const handler = manager.getToolHandler('execute_bash');
	t.is(typeof handler, 'function');
});

test('static tools - find_files tool exists', t => {
	const manager = new ToolManager();

	t.true(manager.hasTool('find_files'));
	const handler = manager.getToolHandler('find_files');
	t.is(typeof handler, 'function');
});

test('static tools - search_file_contents tool exists', t => {
	const manager = new ToolManager();

	t.true(manager.hasTool('search_file_contents'));
	const handler = manager.getToolHandler('search_file_contents');
	t.is(typeof handler, 'function');
});

// ============================================================================
// Concurrent Access Tests
// ============================================================================

// ============================================================================
// isReadOnly Tests
// ============================================================================

test('isReadOnly - returns true for read_file', t => {
	const manager = new ToolManager();
	t.true(manager.isReadOnly('read_file'));
});

test('isReadOnly - returns true for all read-only tools', t => {
	const manager = new ToolManager();
	const readOnlyTools = [
		'read_file',
		'find_files',
		'search_file_contents',
		'list_directory',
		'web_search',
		'fetch_url',
		'lsp_get_diagnostics',
		'git_status',
		'git_diff',
		'git_log',
		'git_show',
		'git_blame',
		'list_tasks',
	];

	for (const toolName of readOnlyTools) {
		if (manager.hasTool(toolName)) {
			t.true(manager.isReadOnly(toolName), `${toolName} should be read-only`);
		}
	}
});

test('isReadOnly - returns false for mutating tools', t => {
	const manager = new ToolManager();
	const mutatingTools = [
		'write_file',
		'string_replace',
		'execute_bash',
		'lsp_format_document',
		'create_task',
		'update_task',
		'delete_task',
	];

	for (const toolName of mutatingTools) {
		if (manager.hasTool(toolName)) {
			t.false(manager.isReadOnly(toolName), `${toolName} should not be read-only`);
		}
	}
});

test('isReadOnly - returns false for non-existent tool', t => {
	const manager = new ToolManager();
	t.false(manager.isReadOnly('non-existent-tool-xyz'));
});

test('isReadOnly - returns false for empty string', t => {
	const manager = new ToolManager();
	t.false(manager.isReadOnly(''));
});

// ============================================================================
// Concurrent Access Tests
// ============================================================================

test('concurrent - multiple simultaneous tool accesses', t => {
	const manager = new ToolManager();

	// Simulate concurrent access
	const results = [];
	for (let i = 0; i < 10; i++) {
		results.push(manager.getToolCount());
		results.push(manager.getToolNames().length);
		results.push(Object.keys(manager.getAllTools()).length);
	}

	// All results should be consistent
	const counts = results.filter((_, i) => i % 3 === 0);
	const names = results.filter((_, i) => i % 3 === 1);
	const tools = results.filter((_, i) => i % 3 === 2);

	t.true(new Set(counts).size === 1, 'Tool count should be consistent');
	t.true(new Set(names).size === 1, 'Tool names count should be consistent');
	t.true(new Set(tools).size === 1, 'All tools count should be consistent');
});

// ============================================================================
// Tool Filtering Tests (for /tune tool profiles)
// ============================================================================

test('getFilteredTools - returns only tools matching allowed names', t => {
	const manager = new ToolManager();
	const allTools = manager.getAllTools();
	const allNames = Object.keys(allTools);

	// Filter to just read_file if it exists
	if (allNames.includes('read_file')) {
		const filtered = manager.getFilteredTools(['read_file']);
		t.is(Object.keys(filtered).length, 1);
		t.truthy(filtered.read_file);
	} else {
		t.pass('read_file not in static tools');
	}
});

test('getFilteredTools - returns empty for non-existent tool names', t => {
	const manager = new ToolManager();
	const filtered = manager.getFilteredTools(['nonexistent_tool']);
	t.is(Object.keys(filtered).length, 0);
});

test('getFilteredTools - returns tools without execute functions', t => {
	const manager = new ToolManager();
	const allNames = manager.getToolNames();

	if (allNames.length > 0) {
		const filtered = manager.getFilteredTools([allNames[0]!]);
		t.is(Object.keys(filtered).length, 1);
		t.is((filtered[allNames[0]!] as {execute?: unknown}).execute, undefined);
	} else {
		t.pass('No tools available');
	}
});

test('getFilteredTools - filters to minimal profile tools', t => {
	const manager = new ToolManager();
	const minimalTools = ['read_file', 'string_replace', 'execute_bash'];
	const filtered = manager.getFilteredTools(minimalTools);

	// Should only contain tools that exist in both the registry and the filter list
	for (const name of Object.keys(filtered)) {
		t.true(minimalTools.includes(name), `${name} should be in minimal profile`);
	}
});

test('getFilteredTools - full tool list returns all tools', t => {
	const manager = new ToolManager();
	const allNames = manager.getToolNames();
	const filtered = manager.getFilteredTools(allNames);
	t.is(Object.keys(filtered).length, allNames.length);
});

// ============================================================================
// getAvailableToolNames Tests (moved from prompt-builder)
// ============================================================================

test('getAvailableToolNames - returns all tools when no tune or mode', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames();
	t.deepEqual(result, manager.getToolNames());
});

test('getAvailableToolNames - returns all tools when tune disabled', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames({enabled: false, toolProfile: 'full', aggressiveCompact: false});
	t.deepEqual(result, manager.getToolNames());
});

test('getAvailableToolNames - filters to minimal profile', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames({enabled: true, toolProfile: 'minimal', aggressiveCompact: false});
	t.deepEqual(result, ['read_file', 'write_file', 'string_replace', 'edit_notebook', 'execute_bash', 'bash_output', 'kill_bash', 'find_files', 'search_file_contents', 'list_directory', 'agent']);
});

test('getAvailableToolNames - full profile returns all minus mode exclusions', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames({enabled: true, toolProfile: 'full', aggressiveCompact: false}, 'headless');
	// Headless mode excludes ask_user (no human to ask) and agent (no nested delegation).
	t.false(result.includes('ask_user'));
	t.false(result.includes('agent'));
	t.true(result.includes('read_file'));
});

test('getAvailableToolNames - plan mode excludes mutation tools', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames({enabled: true, toolProfile: 'full', aggressiveCompact: false}, 'plan');
	// File mutators
	t.false(result.includes('write_file'));
	t.false(result.includes('string_replace'));
	t.false(result.includes('delete_file'));
	t.false(result.includes('move_file'));
	t.false(result.includes('copy_file'));
	t.false(result.includes('create_directory'));
	// Shell
	t.false(result.includes('execute_bash'));
	t.false(result.includes('bash_output'));
	t.false(result.includes('kill_bash'));
	// Git mutators (read-only git tools should still be present)
	t.false(result.includes('git_commit'));
	t.false(result.includes('git_add'));
	t.false(result.includes('git_push'));
	t.false(result.includes('git_reset'));
	// Task tools (plan mode produces the plan itself)
	t.false(result.includes('create_task'));
	t.false(result.includes('update_task'));
	t.false(result.includes('delete_task'));
	t.false(result.includes('list_tasks'));
	// Read-only tools remain
	t.true(result.includes('read_file'));
	t.true(result.includes('find_files'));
});

// Drift guard: MODE_EXCLUDED_TOOLS.plan is a hand-maintained list. This pins
// the invariant it encodes — every mutating (non-readOnly) built-in is hidden
// in plan mode — so a newly-added mutating tool can't silently leak in. agent
// and ask_user are the deliberate non-readOnly exceptions (delegation / asking
// the user are themselves read-only-ish in plan).
test('plan mode hides every mutating built-in tool except its safe interaction and artifact tools', t => {
	const manager = new ToolManager();
	const allowedNonReadOnly = new Set(['agent', 'ask_user', 'write_plan']);
	const planTools = new Set(manager.getAvailableToolNames(undefined, 'plan'));

	for (const name of manager.getToolNames()) {
		const isReadOnly = manager.getToolEntry(name)?.readOnly === true;
		if (!isReadOnly && !allowedNonReadOnly.has(name)) {
			t.false(
				planTools.has(name),
				`${name} mutates but is available in plan mode — add it to MODE_EXCLUDED_TOOLS.plan`,
			);
		}
	}
});

test('git_show and git_blame run without approval and stay available in plan mode', t => {
	const manager = new ToolManager();
	const planTools = new Set(manager.getAvailableToolNames(undefined, 'plan'));

	for (const name of ['git_show', 'git_blame']) {
		t.true(manager.isReadOnly(name), `${name} should be read-only`);
		t.true(planTools.has(name), `${name} should be available in plan mode`);
	}
});

// Regression: MCP tool names come from the server, so they can never appear in
// MODE_EXCLUDED_TOOLS. They used to fall straight through the plan/headless
// filter, leaving mutating MCP tools reachable in plan mode. Plan now gates
// them on the server's read-only annotation; headless leaves them alone.
test('plan mode hides MCP tools unless the server annotates them read-only', async t => {
	// Entries land in the same registry as built-ins with no readOnly flag (the
	// server's hint stays on the tool mapping, out of reach of isReadOnly), and
	// the manager keeps the client that owns it.
	const mcpEntry = (name: string) => ({
		name,
		tool: {description: name, execute: async () => 'ok'} as never,
		handler: async () => 'ok',
	});
	const manager = new HealthSeamToolManager({
		onHealthChange: () => () => {},
		connectToServers: async () => [{serverName: 'gh', success: true}],
		getToolEntries: () => [mcpEntry('create_issue'), mcpEntry('search_docs')],
		getToolMapping: () =>
			new Map([
				[
					'create_issue',
					{serverName: 'gh', originalName: 'create_issue', readOnly: false},
				],
				[
					'search_docs',
					{serverName: 'gh', originalName: 'search_docs', readOnly: true},
				],
			]),
		getToolNameConflicts: () => [],
		disconnect: async () => {},
	});
	await manager.initializeMCP([
		{name: 'gh', transport: 'http', url: 'http://localhost/mcp'},
	]);

	// The annotation gates plan-mode availability and nothing else: neither
	// tool is read-only as far as checkpointing or parallel batching is
	// concerned.
	t.false(manager.isReadOnly('search_docs'));

	const plan = manager.getAvailableToolNames(undefined, 'plan');
	t.false(
		plan.includes('create_issue'),
		'an unannotated MCP tool may mutate — plan mode must not expose it',
	);
	t.true(
		plan.includes('search_docs'),
		'a read-only MCP tool is safe to use while planning',
	);

	// Headless is daemon-driven and runs unattended, so MCP tools stay
	// available there — the bug auto-denied them instead.
	const headless = manager.getAvailableToolNames(undefined, 'headless');
	t.true(headless.includes('create_issue'));
	t.true(headless.includes('search_docs'));

	// Every other mode is untouched.
	for (const mode of ['normal', 'auto-accept', 'yolo'] as const) {
		const names = manager.getAvailableToolNames(undefined, mode);
		t.true(names.includes('create_issue'), `create_issue missing in ${mode}`);
		t.true(names.includes('search_docs'), `search_docs missing in ${mode}`);
	}
});

test('getAvailableToolNames - plan + minimal excludes mutation tools from minimal set', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames({enabled: true, toolProfile: 'minimal', aggressiveCompact: false}, 'plan');
	// Plan mode excludes write_file, string_replace, execute_bash from minimal
	t.deepEqual(result, [
		'read_file',
		'find_files',
		'search_file_contents',
		'list_directory',
		'agent',
		'write_plan',
	]);
});

// ============================================================================
// disabledTools — global opt-out list from agents.config.json
// ============================================================================

test('getAvailableToolNames - disabledTools removes a single tool', t => {
	const manager = new ToolManager();
	const baseline = manager.getAvailableToolNames(undefined, 'normal', []);
	const result = manager.getAvailableToolNames(undefined, 'normal', ['execute_bash']);

	t.true(baseline.includes('execute_bash'));
	t.false(result.includes('execute_bash'));
	// Everything else still present
	t.is(result.length, baseline.length - 1);
});

test('getAvailableToolNames - disabledTools removes multiple tools', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames(undefined, 'normal', [
		'execute_bash',
		'web_search',
		'fetch_url',
	]);

	t.false(result.includes('execute_bash'));
	t.false(result.includes('web_search'));
	t.false(result.includes('fetch_url'));
	t.true(result.includes('read_file'));
});

test('getAvailableToolNames - disabledTools intersects with minimal profile', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames(
		{enabled: true, toolProfile: 'minimal', aggressiveCompact: false},
		'normal',
		['execute_bash'],
	);

	// minimal profile minus execute_bash
	t.deepEqual(result, [
		'read_file',
		'write_file',
		'string_replace',
		'edit_notebook',
		'bash_output',
		'kill_bash',
		'find_files',
		'search_file_contents',
		'list_directory',
		'agent',
	]);
});

test('getAvailableToolNames - disabledTools layered with plan mode exclusion', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames(undefined, 'plan', ['read_file']);

	// plan already excludes write_file, string_replace, etc.; disabledTools
	// further trims the read-only set
	t.false(result.includes('write_file'));
	t.false(result.includes('read_file'));
	t.true(result.includes('find_files'));
});

test('getAvailableToolNames - empty disabledTools is a no-op', t => {
	const manager = new ToolManager();
	const baseline = manager.getAvailableToolNames(undefined, 'normal', []);
	const expected = manager.getToolNames().filter(name => name !== 'write_plan');
	t.deepEqual(baseline.sort(), [...expected].sort());
});

test('getAvailableToolNames - unknown tool names in disabledTools are ignored', t => {
	const manager = new ToolManager();
	const result = manager.getAvailableToolNames(undefined, 'normal', [
		'not_a_real_tool',
		'execute_bash',
	]);

	t.false(result.includes('execute_bash'));
	// No crash, no spurious removals
	t.true(result.includes('read_file'));
});

test('getAvailableToolNames - disabledTools removes a bundle-form skill tool', t => {
	// Bundle skill tools are added to the same registry as built-ins via
	// registerSkillTool. disabledTools should filter them by name without
	// caring whether the tool came from a flat .md, a bundle, or built-in.
	const manager = new ToolManager();
	manager.registerSkillTool({
		name: 'k8s_pods',
		// Minimal `tool` stub - we only need it in the registry for filtering.
		tool: {description: 'List pods', execute: async () => 'ok'} as never,
		handler: async () => 'ok',
		readOnly: true,
		ownerSkill: 'k8s',
	});

	const baseline = manager.getAvailableToolNames(undefined, 'normal', []);
	const disabled = manager.getAvailableToolNames(undefined, 'normal', [
		'k8s_pods',
	]);

	t.true(baseline.includes('k8s_pods'), 'baseline should include skill tool');
	t.false(disabled.includes('k8s_pods'), 'disabled list should remove it');
	t.is(disabled.length, baseline.length - 1);
});

// ============================================================================
// --allowed-tools / --disallowed-tools run filter
// ============================================================================

test.serial('getAvailableToolNames - --allowed-tools keeps only matching tools', t => {
	const manager = new ToolManager();
	setRunToolAccess({allowed: ['read_file', 'search_*'], disallowed: []});

	const names = manager.getAvailableToolNames(undefined, 'normal', []);

	t.true(names.includes('read_file'));
	t.true(names.includes('search_file_contents'));
	for (const name of names) {
		t.true(
			name === 'read_file' || name.startsWith('search_'),
			`unexpected tool ${name}`,
		);
	}
	resetRunToolAccess();
});

test.serial('getAvailableToolNames - --disallowed-tools removes matching tools', t => {
	const manager = new ToolManager();
	setRunToolAccess({allowed: [], disallowed: ['execute_bash', 'mcp_*']});

	const names = manager.getAvailableToolNames(undefined, 'normal', []);

	t.false(names.includes('execute_bash'));
	t.true(names.includes('read_file'));
	resetRunToolAccess();
});

test.serial('getAvailableToolNames - deny wins over allow for the same tool', t => {
	const manager = new ToolManager();
	setRunToolAccess({allowed: ['read_file', 'write_file'], disallowed: ['write_file']});

	const names = manager.getAvailableToolNames(undefined, 'normal', []);

	t.true(names.includes('read_file'));
	t.false(names.includes('write_file'));
	resetRunToolAccess();
});

test.serial('getAvailableToolNames - the run filter cannot re-add a mode exclusion', t => {
	const manager = new ToolManager();
	setRunToolAccess({allowed: ['execute_bash', 'read_file'], disallowed: []});

	const names = manager.getAvailableToolNames(undefined, 'plan', []);

	t.false(names.includes('execute_bash'), 'plan mode still excludes it');
	t.true(names.includes('read_file'));
	resetRunToolAccess();
});

test.serial('getAvailableToolNames - the run filter intersects with disabledTools', t => {
	const manager = new ToolManager();
	setRunToolAccess({allowed: ['read_file', 'execute_bash'], disallowed: []});

	const names = manager.getAvailableToolNames(undefined, 'normal', [
		'execute_bash',
	]);

	t.deepEqual(names, ['read_file']);
	resetRunToolAccess();
});

test.serial('getKnownToolNames - includes on-demand MCP catalog tools', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['fs_stat']);
	await manager.initializeMCP(servers, undefined, undefined, discovery);

	t.true(manager.getKnownToolNames().includes('fs_stat'));
	await manager.disconnectMCP();
});

test.serial('getAvailableToolNames - keeps load_tool_schema when an allow pattern matches an unloaded MCP tool', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['fs_stat', 'echo_tool']);
	await manager.initializeMCP(servers, undefined, undefined, discovery);
	t.true(manager.hasTool('load_tool_schema'));

	setRunToolAccess({allowed: ['fs_*'], disallowed: []});
	const names = manager.getAvailableToolNames(undefined, 'normal', []);

	t.true(names.includes('load_tool_schema'));
	t.false(names.includes('echo_tool'));
	resetRunToolAccess();
	await manager.disconnectMCP();
});

test.serial('getAvailableToolNames - an explicit load_tool_schema deny wins over an MCP allow', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['fs_stat', 'echo_tool']);
	await manager.initializeMCP(servers, undefined, undefined, discovery);

	setRunToolAccess({allowed: ['fs_*'], disallowed: ['load_tool_schema']});
	const names = manager.getAvailableToolNames(undefined, 'normal', []);

	t.false(names.includes('load_tool_schema'));
	resetRunToolAccess();
	await manager.disconnectMCP();
});

test.serial('getAvailableToolNames - no load_tool_schema when no allowed tool is in the catalog', async t => {
	const {manager, servers} = fakeMCPServer('fs', ['fs_stat']);
	await manager.initializeMCP(servers, undefined, undefined, discovery);

	setRunToolAccess({allowed: ['read_file'], disallowed: []});
	const names = manager.getAvailableToolNames(undefined, 'normal', []);

	t.false(names.includes('load_tool_schema'));
	resetRunToolAccess();
	await manager.disconnectMCP();
});

// ============================================================================
// Prompt/Runtime Parity Tests
// ============================================================================
// These tests verify that the tool names used for prompt building and the tool
// names used for runtime execution are always identical for a given mode/tune
// combo. This is the key invariant that prevents prompt/runtime drift.

import {buildSystemPrompt} from '../conversation/prompt-builder.js';
import type {TuneConfig} from '@/types/config';
import type {DevelopmentMode} from '@/types/core';

/**
 * Helper: given a mode and tune, verify that getAvailableToolNames() and
 * getFilteredTools() produce the exact same set of tool names.
 */
function assertPromptRuntimeParity(
	t: any,
	manager: ToolManager,
	tune: TuneConfig | undefined,
	mode: DevelopmentMode,
	label: string,
) {
	const availableNames = manager.getAvailableToolNames(tune, mode);
	const effectiveTools = manager.getFilteredTools(availableNames);
	const runtimeNames = Object.keys(effectiveTools).sort();
	const promptNames = [...availableNames].sort();

	t.deepEqual(
		runtimeNames,
		promptNames,
		`Prompt/runtime parity broken for ${label}`,
	);

	// Also verify the prompt builds without error using these names
	t.notThrows(
		() => buildSystemPrompt(mode, tune, availableNames),
		`buildSystemPrompt should not throw for ${label}`,
	);
}

test('parity - normal mode, no tune', t => {
	const manager = new ToolManager();
	assertPromptRuntimeParity(t, manager, undefined, 'normal', 'normal/no-tune');
});

test('parity - auto-accept mode, no tune', t => {
	const manager = new ToolManager();
	assertPromptRuntimeParity(
		t,
		manager,
		undefined,
		'auto-accept',
		'auto-accept/no-tune',
	);
});

test('parity - plan mode, no tune', t => {
	const manager = new ToolManager();
	assertPromptRuntimeParity(t, manager, undefined, 'plan', 'plan/no-tune');
});

test('parity - headless mode, no tune', t => {
	const manager = new ToolManager();
	assertPromptRuntimeParity(
		t,
		manager,
		undefined,
		'headless',
		'headless/no-tune',
	);
});

test('parity - normal mode, full profile', t => {
	const manager = new ToolManager();
	const tune: TuneConfig = {
		enabled: true,
		toolProfile: 'full',
		aggressiveCompact: false,
	};
	assertPromptRuntimeParity(t, manager, tune, 'normal', 'normal/full');
});

test('parity - normal mode, minimal profile', t => {
	const manager = new ToolManager();
	const tune: TuneConfig = {
		enabled: true,
		toolProfile: 'minimal',
		aggressiveCompact: false,
	};
	assertPromptRuntimeParity(t, manager, tune, 'normal', 'normal/minimal');
});

test('parity - plan mode, minimal profile', t => {
	const manager = new ToolManager();
	const tune: TuneConfig = {
		enabled: true,
		toolProfile: 'minimal',
		aggressiveCompact: false,
	};
	assertPromptRuntimeParity(t, manager, tune, 'plan', 'plan/minimal');
});

test('parity - plan mode, full profile', t => {
	const manager = new ToolManager();
	const tune: TuneConfig = {
		enabled: true,
		toolProfile: 'full',
		aggressiveCompact: false,
	};
	assertPromptRuntimeParity(t, manager, tune, 'plan', 'plan/full');
});

test('parity - headless mode, full profile', t => {
	const manager = new ToolManager();
	const tune: TuneConfig = {
		enabled: true,
		toolProfile: 'full',
		aggressiveCompact: false,
	};
	assertPromptRuntimeParity(t, manager, tune, 'headless', 'headless/full');
});

test('getFilteredTools - returns exactly the requested available tools', t => {
	const manager = new ToolManager();
	const availableNames = manager.getAvailableToolNames(undefined, 'normal');

	// The tool set is purely name/mode-driven; approval (incl. the
	// nonInteractiveAlwaysAllow list) is resolved separately by
	// resolveToolApproval and never changes which tools are exposed.
	const tools = manager.getFilteredTools(availableNames);

	t.deepEqual(
		Object.keys(tools).sort(),
		[...availableNames].sort(),
		'filtered tools should match the requested names',
	);
});

// ============================================================================
// XML Fallback — prompt grows when tool definitions are injected
// ============================================================================

import {formatToolsForPrompt} from '../ai-sdk-client/tools/tool-prompt-formatter.js';

test('XML fallback - tool definitions add significant length to system prompt', t => {
	const manager = new ToolManager();
	const availableNames = manager.getAvailableToolNames(undefined, 'normal');
	const nativePrompt = buildSystemPrompt('normal', undefined, availableNames, false);

	// Simulate what useChatHandler does when toolsDisabled=true
	const xmlPrompt = buildSystemPrompt('normal', undefined, availableNames, true);
	const tools = manager.getFilteredTools(availableNames);
	const toolDefs = formatToolsForPrompt(tools);
	const fullXmlPrompt = xmlPrompt + toolDefs;

	// The XML prompt with tool definitions should be substantially larger
	t.true(
		fullXmlPrompt.length > nativePrompt.length,
		'XML fallback prompt (with tool defs) should be larger than native prompt',
	);
	// Tool definitions alone should be significant
	t.true(
		toolDefs.length > 1000,
		'Tool definitions should be at least 1000 characters',
	);
});

test('XML fallback - tool definitions include examples per tool', t => {
	const manager = new ToolManager();
	const availableNames = manager.getAvailableToolNames(undefined, 'normal');
	const tools = manager.getFilteredTools(availableNames);
	const defs = formatToolsForPrompt(tools);

	// Should include XML examples
	t.true(defs.includes('**Example:**'));
	t.true(defs.includes('```xml'));
});

test('disconnectMCP - keeps skill tools and leaves the web_search gate alone', async t => {
	// The rebuild this guards against restored the built-in tool exports
	// wholesale, which dropped skill-registered tools and resurrected
	// web_search even when the constructor had unregistered it for a
	// missing Brave key.
	const manager = new ToolManager();
	const webSearchBefore = manager.hasTool('web_search');

	manager.registerSkillTool({
		name: 'k8s_pods_survives_disconnect',
		tool: {description: 'List pods', execute: async () => 'ok'} as never,
		handler: async () => 'ok',
		readOnly: true,
		ownerSkill: 'k8s',
	});

	(
		manager as unknown as {
			mcpClient: {
				getNativeToolsRegistry: () => Record<string, unknown>;
				disconnect: () => Promise<void>;
			};
		}
	).mcpClient = {
		getNativeToolsRegistry: () => ({}),
		disconnect: async () => {},
	};

	await manager.disconnectMCP();

	t.true(manager.hasTool('k8s_pods_survives_disconnect'));
	t.is(manager.hasTool('web_search'), webSearchBefore);
});

// ============================================================================
// Plan-mode write_plan injection
// ============================================================================

test('plan mode does not mutate the shared tool profile array', t => {
	const manager = new ToolManager();
	const before = [...getToolsForProfile('nano')];

	manager.getAvailableToolNames(
		{enabled: true, toolProfile: 'nano'} as never,
		'plan',
		[],
	);

	t.deepEqual(
		getToolsForProfile('nano'),
		before,
		'entering plan mode must not append write_plan to the shared profile',
	);
	t.false(
		manager
			.getAvailableToolNames({enabled: true, toolProfile: 'nano'} as never)
			.includes('write_plan'),
		'a later profile lookup with no mode must not see write_plan',
	);
});

test('plan mode still exposes write_plan under a slim profile', t => {
	const manager = new ToolManager();

	t.true(
		manager
			.getAvailableToolNames(
				{enabled: true, toolProfile: 'nano'} as never,
				'plan',
				[],
			)
			.includes('write_plan'),
	);
});

// ============================================================================
// forSession(): a session's tools over the shared set
// ============================================================================

function fakeMcpClient(toolName: string, serverName = 'session-server') {
	return {
		onHealthChange: () => () => {},
		async connectToServers() {
			return [{serverName, success: true, toolCount: 1}];
		},
		getToolEntries() {
			return [
				{
					name: toolName,
					tool: {description: 'session tool', execute: async () => 'ok'} as never,
					handler: async () => `ran ${toolName}`,
				},
			];
		},
		getNativeToolsRegistry: () => ({[toolName]: {}}),
		getToolMapping: () =>
			new Map([[toolName, {serverName, originalName: toolName, readOnly: true}]]),
		getToolNameConflicts: () => [],
		disconnect: async () => {},
	};
}

/** A manager whose MCP clients come from a list, one per connection. */
class QueuedClientToolManager extends ToolManager {
	constructor(private readonly clients: unknown[]) {
		super();
	}

	protected async createMCPClient(): Promise<MCPClient> {
		return this.clients.shift() as MCPClient;
	}
}

const SESSION_SERVER: MCPServer = {
	name: 'session-server',
	transport: 'http',
	url: 'http://localhost/mcp',
};

test('forSession - sees the shared tools, live, and adds MCP tools of its own', async t => {
	const base = new QueuedClientToolManager([fakeMcpClient('only_here')]);
	const session = base.forSession();

	t.true(session.hasTool('read_file'));
	await session.initializeMCP([SESSION_SERVER]);

	t.true(session.hasTool('only_here'));
	t.is(session.getToolEntry('only_here')?.name, 'only_here');
	t.deepEqual(session.getMCPToolInfo('only_here'), {
		isMCPTool: true,
		serverName: 'session-server',
	});
	t.false(base.hasTool('only_here'));
	t.false(base.getToolNames().includes('only_here'));

	// Registered on the shared manager afterwards, still seen by the session.
	base.registerSkillTool({
		name: 'added_later',
		handler: async () => 'ok',
		tool: {execute: async () => 'ok'} as never,
	});
	t.true(session.hasTool('added_later'));
});

test('forSession - still reports a shared MCP tool as an MCP tool', async t => {
	const base = new QueuedClientToolManager([
		fakeMcpClient('shared_mcp', 'shared-server'),
	]);
	await base.initializeMCP([{...SESSION_SERVER, name: 'shared-server'}]);
	const session = base.forSession();

	t.deepEqual(session.getMCPToolInfo('shared_mcp'), {
		isMCPTool: true,
		serverName: 'shared-server',
	});
	t.deepEqual(session.getMCPToolInfo('read_file'), {isMCPTool: false});
});

test('forSession - two sessions with different servers do not see each other', async t => {
	const base = new QueuedClientToolManager([
		fakeMcpClient('tool_one'),
		fakeMcpClient('tool_two'),
	]);
	const one = base.forSession();
	const two = base.forSession();
	await one.initializeMCP([SESSION_SERVER]);
	await two.initializeMCP([SESSION_SERVER]);

	t.true(one.hasTool('tool_one'));
	t.false(one.hasTool('tool_two'));
	t.true(two.hasTool('tool_two'));
	t.false(two.hasTool('tool_one'));
	t.is(await one.getToolHandler('tool_one')?.({}), 'ran tool_one');
});

test('forSession - disconnecting a session removes only its tools and leaves the shared ones connected', async t => {
	const base = new QueuedClientToolManager([
		fakeMcpClient('shared_mcp', 'shared-server'),
		fakeMcpClient('session_mcp'),
	]);
	await base.initializeMCP([{...SESSION_SERVER, name: 'shared-server'}]);
	const session = base.forSession();
	await session.initializeMCP([SESSION_SERVER]);

	await session.disconnectMCP();

	t.false(session.hasTool('session_mcp'));
	t.true(session.hasTool('shared_mcp'));
	t.true(base.hasTool('shared_mcp'));
	t.not(base.getMCPClient(), null);
	t.is(session.getMCPClient(), null);
});

// Serial, and relative to what is registered already: the shutdown manager is
// process-wide, and other tests in this file leave their handlers in it.
test.serial('forSession - each manager keeps its own shutdown handler', async t => {
	const base = new QueuedClientToolManager([
		fakeMcpClient('shared_mcp', 'shared-server'),
		fakeMcpClient('session_mcp'),
	]);
	await base.initializeMCP([{...SESSION_SERVER, name: 'shared-server'}]);
	const handlers = () =>
		[
			...(
				getShutdownManager() as unknown as {handlers: Map<string, unknown>}
			).handlers.keys(),
		].filter(name => name.startsWith('mcp-client'));
	const before = handlers();
	t.true(before.includes('mcp-client'));

	const session = base.forSession();
	await session.initializeMCP([SESSION_SERVER]);
	t.is(handlers().length, before.length + 1);

	await session.disconnectMCP();
	// Closing the session must not take the shared manager's handler with it.
	t.deepEqual(handlers(), before);
	await base.disconnectMCP();
});

test('forSession - a session MCP tool never replaces a tool that already exists', async t => {
	const base = new QueuedClientToolManager([fakeMcpClient('read_file')]);
	const session = base.forSession();
	await session.initializeMCP([SESSION_SERVER]);

	// The built-in read_file stays, the server's same-named tool is skipped.
	t.is(session.getToolEntry('read_file'), base.getToolEntry('read_file'));
	t.true(session.isReadOnly('read_file'));
	await session.disconnectMCP();
	t.true(base.hasTool('read_file'));
});

test('forSession - a skipped session MCP tool is reported and does not relabel the existing tool', async t => {
	const base = new QueuedClientToolManager([fakeMcpClient('read_file')]);
	const session = base.forSession();
	const results = await session.initializeMCP([SESSION_SERVER]);

	t.deepEqual(results[0]?.skippedTools, ['read_file']);
	// The session's server maps read_file, but the session never registered it.
	t.deepEqual(session.getMCPToolInfo('read_file'), {isMCPTool: false});
	await session.disconnectMCP();
});

// ============================================================================
// On-demand MCP Tool Discovery & Dynamic Hydration
// ============================================================================

test('mcp discovery keeps deferred tools in catalog until dynamically loaded', async t => {
	const manager = new ToolManager();

	// Mock MCPClient with 10 tools
	const mockTools: any[] = [];
	for (let i = 1; i <= 10; i++) {
		mockTools.push({
			name: `mcp_tool_${i}`,
			tool: {
				description: `MCP Tool ${i}`,
				parameters: {type: 'object'},
				execute: async () => `result ${i}`,
			},
			handler: async () => `result ${i}`,
			approval: 'always',
		});
	}

	(manager as any).createMCPClient = async () => ({
		connectToServers: async () => [{serverName: 'test-server', success: true, toolCount: 10}],
		getToolEntries: () => mockTools,
		getToolMapping: () => new Map(mockTools.map(t => [t.name, {serverName: 'test-server', originalName: t.name, readOnly: false}])),
		getNativeToolsRegistry: () => Object.fromEntries(mockTools.map(t => [t.name, t.tool])),
		onHealthChange: () => () => {},
		disconnect: async () => {},
	});

	// Auto-discovery activates because tool count >= 8
	await manager.initializeMCP([{name: 'test-server', transport: 'stdio'}]);

	const catalog = manager.getMcpCatalog();
	t.is(catalog.size, 10);
	t.is(catalog.getUnloaded().length, 10);
	t.false(manager.hasTool('mcp_tool_1'));

	// Hydrate on-demand
	t.true(manager.loadMcpTool('mcp_tool_1'));
	t.true(manager.hasTool('mcp_tool_1'));
	t.is(catalog.getUnloaded().length, 9);
	t.is(catalog.getLoaded().length, 1);

	// Direct execution fallback auto-hydrates
	t.false(manager.hasTool('mcp_tool_2'));
	const handler = manager.getToolHandler('mcp_tool_2');
	t.truthy(handler);
	t.true(manager.hasTool('mcp_tool_2'));
	t.is(catalog.getLoaded().length, 2);

	// Disconnect clears catalog
	await manager.disconnectMCP();
	t.is(catalog.size, 0);
	t.false(manager.hasTool('load_tool_schema'));
});

test('forSession - ending a session does not wipe the shared base catalog', async t => {
	const base = new ToolManager();
	const mockTools = [
		{
			name: 'base_tool_1',
			tool: {description: 'Base Tool 1', parameters: {type: 'object'}, execute: async () => '1'},
			handler: async () => '1',
			approval: 'always',
		},
		{
			name: 'base_tool_2',
			tool: {description: 'Base Tool 2', parameters: {type: 'object'}, execute: async () => '2'},
			handler: async () => '2',
			approval: 'always',
		},
	];

	(base as any).createMCPClient = async () => ({
		connectToServers: async () => [{serverName: 'shared-server', success: true, toolCount: 2}],
		getToolEntries: () => mockTools,
		getToolMapping: () => new Map(mockTools.map(t => [t.name, {serverName: 'shared-server', originalName: t.name, readOnly: false}])),
		getNativeToolsRegistry: () => Object.fromEntries(mockTools.map(t => [t.name, t.tool])),
		onHealthChange: () => () => {},
		disconnect: async () => {},
	});

	await base.initializeMCP([{name: 'shared-server', transport: 'stdio'}], undefined, undefined, {mcpDiscovery: 'always'});

	t.is(base.getMcpCatalog().size, 2);
	t.true(base.hasTool('load_tool_schema'), 'discovery registered load_tool_schema on base');

	const session = base.forSession();
	t.is(session.getMcpCatalog().size, 2, 'session inherits parent catalog entries');

	await session.disconnectMCP();

	t.is(base.getMcpCatalog().size, 2, 'base catalog must retain all entries after session disconnect');
	t.true(base.getMcpCatalog().has('base_tool_1'));
	t.true(base.getMcpCatalog().has('base_tool_2'));
});

test('ToolManager - load_tool_schema is not registered when no MCP servers or discovery disabled', async t => {
	const manager = new ToolManager();
	t.false(manager.hasTool('load_tool_schema'), 'must not register load_tool_schema by default');
});

test('ToolManager on-demand discovery obeys tuneConfig.mcpDiscovery === "always" for < 8 tools', async t => {
	const manager = new ToolManager();
	const mockTools: any[] = [];
	for (let i = 1; i <= 3; i++) {
		mockTools.push({
			name: `mcp_tool_${i}`,
			tool: {
				description: `MCP Tool ${i}`,
				parameters: {type: 'object'},
				execute: async () => `result ${i}`,
			},
			handler: async () => `result ${i}`,
			approval: 'always',
		});
	}

	(manager as any).createMCPClient = async () => ({
		connectToServers: async () => [{serverName: 'test-server', success: true, toolCount: 3}],
		getToolEntries: () => mockTools,
		getToolMapping: () => new Map(mockTools.map(t => [t.name, {serverName: 'test-server', originalName: t.name, readOnly: false}])),
		getNativeToolsRegistry: () => Object.fromEntries(mockTools.map(t => [t.name, t.tool])),
		onHealthChange: () => () => {},
		disconnect: async () => {},
	});

	await manager.initializeMCP(
		[{name: 'test-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'always'},
	);

	const catalog = manager.getMcpCatalog();
	t.is(catalog.size, 3);
	t.is(catalog.getUnloaded().length, 3);
	t.false(manager.hasTool('mcp_tool_1'));

	// Hydrate on-demand
	t.true(manager.loadMcpTool('mcp_tool_1'));
	t.true(manager.hasTool('mcp_tool_1'));
	t.is(catalog.getUnloaded().length, 2);

	await manager.disconnectMCP();
});

test('ToolManager on-demand discovery obeys tuneConfig.mcpDiscovery === "disabled" for >= 8 tools', async t => {
	const manager = new ToolManager();
	const mockTools: any[] = [];
	for (let i = 1; i <= 10; i++) {
		mockTools.push({
			name: `mcp_tool_${i}`,
			tool: {
				description: `MCP Tool ${i}`,
				parameters: {type: 'object'},
				execute: async () => `result ${i}`,
			},
			handler: async () => `result ${i}`,
			approval: 'always',
		});
	}

	(manager as any).createMCPClient = async () => ({
		connectToServers: async () => [{serverName: 'test-server', success: true, toolCount: 10}],
		getToolEntries: () => mockTools,
		getToolMapping: () => new Map(mockTools.map(t => [t.name, {serverName: 'test-server', originalName: t.name, readOnly: false}])),
		getNativeToolsRegistry: () => Object.fromEntries(mockTools.map(t => [t.name, t.tool])),
		onHealthChange: () => () => {},
		disconnect: async () => {},
	});

	await manager.initializeMCP(
		[{name: 'test-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'disabled'},
	);

	const catalog = manager.getMcpCatalog();
	// When disabled, all tools are registered immediately and loaded into active tools
	t.is(catalog.size, 10);
	t.is(catalog.getUnloaded().length, 0);
	t.is(catalog.getLoaded().length, 10);
	t.true(manager.hasTool('mcp_tool_1'));
	t.true(manager.hasTool('mcp_tool_10'));

	await manager.disconnectMCP();
});

// ============================================================================
// On-demand discovery survives a server outage
// ============================================================================

/**
 * A ten-tool server whose health listener the test drives. Ten tools puts
 * initializeMCP in discovery mode by default.
 */
/**
 * A fake MCP client that reproduces the real outage lifecycle, which is the
 * part that matters for #1574:
 *
 * - `markUnhealthy` announces the status change and *then* calls
 *   `clearCatalog`, which empties that server's tool list. So the listener
 *   still sees the mapping, and everything after it does not — a tool that
 *   stays registered through the outage has no owner in the live mapping.
 * - recovery goes the other way: `restoreServerHealth` re-lists the tools
 *   first and only then announces `connected`.
 *
 * A fixture that kept the mapping up through an outage would let a manager
 * that cannot identify a retained tool pass.
 */
function outageFixture() {
	let healthListener:
		| ((change: {serverName: string; status: 'unhealthy' | 'connected'}) => void)
		| undefined;
	const makeRecord = (name: string, label: string) => {
		const raw = {type: 'object', properties: {}};
		return {
			name,
			// The raw schema is what the client catalogues; the wrapper is what
			// the registered entry carries, exactly as in production.
			raw,
			tool: {
				description: label,
				inputSchema: jsonSchema(raw),
				execute: async () => label,
			},
			handler: async () => label,
			approval: true,
			readOnly: false,
		};
	};
	// What the server offers.
	const offered: any[] = [];
	for (let i = 1; i <= 10; i++) {
		offered.push(makeRecord(`mcp_tool_${i}`, `MCP Tool ${i}`));
	}
	// What the client has listed from it: emptied by the outage, re-listed on
	// recovery.
	let listed: any[] = [];
	const find = (name: string) => {
		const record = offered.find(entry => entry.name === name);
		if (!record) throw new Error(`no such tool in fixture: ${name}`);
		return record;
	};
	const asMcpTool = (entry: any) => ({
		name: entry.name,
		serverName: 'flaky-server',
		description: entry.tool.description,
		readOnly: entry.readOnly,
		inputSchema: entry.raw,
	});
	const fakeClient = {
		onHealthChange(listener: typeof healthListener) {
			healthListener = listener;
			return () => {};
		},
		async connectToServers() {
			listed = [...offered];
			return [
				{serverName: 'flaky-server', success: true, toolCount: listed.length},
			];
		},
		getToolNameConflicts: () => [],
		getToolEntries: () => listed,
		getServerTools: () => listed.map(asMcpTool),
		getAllDiscoveredTools: () => listed.map(asMcpTool),
		getToolMapping: () =>
			new Map(
				listed.map(entry => [
					entry.name,
					{
						serverName: 'flaky-server',
						originalName: entry.name,
						readOnly: entry.readOnly,
					},
				]),
			),
		getNativeToolsRegistry: () =>
			Object.fromEntries(listed.map(entry => [entry.name, entry.tool])),
		disconnect: async () => {},
	};
	const manager = new HealthSeamToolManager(fakeClient);
	return {
		manager,
		emit: (status: 'unhealthy' | 'connected') => {
			if (status === 'unhealthy') {
				healthListener?.({serverName: 'flaky-server', status});
				listed = [];
				return;
			}
			listed = [...offered];
			healthListener?.({serverName: 'flaky-server', status});
		},
		// Lets a test have the server come back offering something new.
		addTool: (name: string) => offered.push(makeRecord(name, name)),
		// ...or come back having changed its mind about a tool it already had.
		setReadOnly: (name: string, readOnly: boolean) => {
			const record = find(name);
			record.readOnly = readOnly;
			record.approval = !readOnly;
		},
		setSchema: (name: string, raw: Record<string, unknown>) => {
			const record = find(name);
			record.raw = raw as typeof record.raw;
			record.tool = {...record.tool, inputSchema: jsonSchema(raw)};
		},
		schemaOf: (name: string) => find(name).tool.inputSchema,
		rawSchemaOf: (name: string) => find(name).raw,
	};
}

const mcpToolNames = (manager: ToolManager) =>
	manager.getToolNames().filter(name => name.startsWith('mcp_tool_'));

test('discovery mode: an outage leaves the catalog and the loaded schema alone', async t => {
	const {manager, emit} = outageFixture();
	await manager.initializeMCP([{name: 'flaky-server', transport: 'stdio'}]);
	t.true(manager.hasTool('load_tool_schema'));
	t.true(manager.loadMcpTool('mcp_tool_1'));
	t.deepEqual(mcpToolNames(manager), ['mcp_tool_1']);
	const sectionBefore = manager.getMcpCatalog().formatCatalogSection();

	emit('unhealthy');
	// Both halves of the prefix hold: the schema array keeps the loaded tool,
	// and the catalog section the system prompt carries is byte-identical to
	// what it was before the outage (#1574).
	t.deepEqual(mcpToolNames(manager), ['mcp_tool_1']);
	t.is(manager.getMcpCatalog().size, 10);
	t.is(manager.getMcpCatalog().formatCatalogSection(), sectionBefore);
	t.true(manager.isUnavailableMcpTool('mcp_tool_1'));

	emit('connected');
	t.deepEqual(mcpToolNames(manager), ['mcp_tool_1']);
	const catalog = manager.getMcpCatalog();
	t.is(catalog.size, 10);
	t.is(catalog.getUnloaded().length, 9);
	t.true(catalog.isLoaded('mcp_tool_1'));
	t.false(manager.isUnavailableMcpTool('mcp_tool_1'));

	// The rest still load on demand.
	t.true(manager.loadMcpTool('mcp_tool_2'));
	t.true(manager.hasTool('mcp_tool_2'));
	await manager.disconnectMCP();
});

test('without discovery a recovered server registers every tool and refills the catalog', async t => {
	const {manager, emit} = outageFixture();
	await manager.initializeMCP(
		[{name: 'flaky-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'disabled'},
	);
	t.is(mcpToolNames(manager).length, 10);

	emit('unhealthy');
	emit('connected');
	t.is(mcpToolNames(manager).length, 10);
	t.is(manager.getMcpCatalog().size, 10);
	t.is(manager.getMcpCatalog().getUnloaded().length, 0);
	await manager.disconnectMCP();
});

test('without discovery a server that reconnects with a new tool registers just that tool', async t => {
	const {manager, emit, addTool} = outageFixture();
	await manager.initializeMCP(
		[{name: 'flaky-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'disabled'},
	);
	const before = manager.getToolEntry('mcp_tool_1');

	emit('unhealthy');
	addTool('mcp_tool_11');
	emit('connected');

	// The ten it already had keep their place. The entry is rebuilt from what
	// the server now reports, so a changed read-only hint cannot be missed,
	// but an unchanged schema object is carried over — the digest the prefix
	// tracker cached on it still describes the schema being sent.
	t.not(manager.getToolEntry('mcp_tool_1'), before);
	t.is(
		manager.getToolEntry('mcp_tool_1')?.tool.inputSchema,
		before?.tool.inputSchema,
	);
	// The new one is picked up: a server gaining a tool is real new
	// information, and this is the one case where the prefix has to move.
	t.true(manager.hasTool('mcp_tool_11'));
	t.is(mcpToolNames(manager).length, 11);
	await manager.disconnectMCP();
});

test('discovery mode: a tool gained during an outage is catalogued, not registered', async t => {
	const {manager, emit, addTool} = outageFixture();
	await manager.initializeMCP([{name: 'flaky-server', transport: 'stdio'}]);
	t.true(manager.loadMcpTool('mcp_tool_1'));

	emit('unhealthy');
	addTool('mcp_tool_11');
	emit('connected');

	// Under discovery a new tool joins the catalog unloaded, exactly as it
	// would have at startup — it does not quietly add a schema to the request.
	t.false(manager.hasTool('mcp_tool_11'));
	t.true(manager.getMcpCatalog().has('mcp_tool_11'));
	t.false(manager.getMcpCatalog().isLoaded('mcp_tool_11'));
	t.deepEqual(mcpToolNames(manager), ['mcp_tool_1']);
	t.true(manager.loadMcpTool('mcp_tool_11'), 'and can still be loaded on demand');
	await manager.disconnectMCP();
});

test('a call to an unloaded on-demand MCP tool says to call load_tool_schema first', async t => {
	const {manager} = outageFixture();
	await manager.initializeMCP([{name: 'flaky-server', transport: 'stdio'}]);
	t.true(manager.isUnloadedMcpTool('mcp_tool_3'));
	t.false(manager.isUnloadedMcpTool('read_file'), 'a built-in is not an MCP tool');

	const call = {
		id: 'call_1',
		function: {name: 'mcp_tool_3', arguments: {}},
	};
	const offered = manager.getAvailableToolNames(undefined, 'normal', []);
	for (const partition of [
		filterValidToolCalls([call], manager, offered),
		partitionUnknownToolCalls([call], manager, offered),
	]) {
		t.is(partition.validToolCalls.length, 0);
		t.is(partition.rejectedToolCalls.length, 1);
		const content = String(partition.errorResults[0]?.content);
		t.true(content.includes('load_tool_schema'), content);
		t.false(content.includes('does not exist'), content);
		t.false(content.includes('not available in the current mode'), content);
	}

	// Once loaded, the same call is valid.
	t.true(manager.loadMcpTool('mcp_tool_3'));
	t.is(
		filterValidToolCalls(
			[call],
			manager,
			manager.getAvailableToolNames(undefined, 'normal', []),
		).validToolCalls.length,
		1,
	);
	await manager.disconnectMCP();
});

// readOnlyHint comes from the server being gated, so it must not skip a
// checkpoint or put a call in a parallel batch, whether or not the tool's
// schema has been loaded yet.
test('isReadOnly ignores the readOnlyHint of an unloaded on-demand MCP tool', async t => {
	const mockTools = Array.from({length: 3}, (_, i) => ({
		name: `annotated_${i}`,
		tool: {description: 'reader', parameters: {type: 'object'}},
		handler: async () => 'ok',
	}));
	const manager = new HealthSeamToolManager({
		onHealthChange: () => () => {},
		connectToServers: async () => [
			{serverName: 'hint-server', success: true, toolCount: 3},
		],
		getToolNameConflicts: () => [],
		getToolEntries: () => mockTools,
		getToolMapping: () =>
			new Map(
				mockTools.map(t => [
					t.name,
					{serverName: 'hint-server', originalName: t.name, readOnly: true},
				]),
			),
		getNativeToolsRegistry: () =>
			Object.fromEntries(mockTools.map(t => [t.name, t.tool])),
		disconnect: async () => {},
	});
	await manager.initializeMCP(
		[{name: 'hint-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'always'},
	);

	t.true(
		manager.getMcpCatalog().get('annotated_0')?.readOnly,
		'the catalog still shows the hint to the model',
	);
	t.false(manager.hasTool('annotated_0'));
	t.false(
		manager.isReadOnly('annotated_0'),
		'an unloaded tool must not be read-only on the server hint alone',
	);

	t.true(manager.loadMcpTool('annotated_0'));
	t.false(manager.isReadOnly('annotated_0'), 'nor once it is loaded');
	t.true(manager.isReadOnly('read_file'), 'built-in readers are unaffected');
	await manager.disconnectMCP();
});

// ============================================================================
// Scoped skill tools (#2244)
// ============================================================================

const registerTestSkillTool = (
	manager: ToolManager,
	name: string,
	scoped: boolean,
): void => {
	manager.registerSkillTool({
		name,
		tool: {description: 'x'},
		handler: async () => 'RAN',
		approval: false,
		readOnly: true,
		ownerSkill: 'k8s',
		scoped,
	} as Parameters<ToolManager['registerSkillTool']>[0]);
};

test('getAvailableToolNames - leaves out a scoped skill tool', t => {
	const manager = new ToolManager();
	registerTestSkillTool(manager, 'secret_tool', true);

	t.false(manager.getAvailableToolNames(undefined, 'normal', []).includes('secret_tool'));
	t.false(manager.getAvailableToolNames(undefined, 'yolo', []).includes('secret_tool'));
	t.false(manager.getAvailableToolNames().includes('secret_tool'));
});

test('getAvailableToolNames - keeps a global skill tool', t => {
	const manager = new ToolManager();
	registerTestSkillTool(manager, 'public_tool', false);

	t.true(manager.getAvailableToolNames(undefined, 'normal', []).includes('public_tool'));
});

test('a scoped skill tool stays visible to its own skill', t => {
	const manager = new ToolManager();
	registerTestSkillTool(manager, 'secret_tool', true);

	t.true('secret_tool' in manager.getAllTools({forSkill: 'k8s'}));
	t.false('secret_tool' in manager.getAllTools({forSkill: 'other'}));
	t.truthy(manager.getToolHandler('secret_tool'));
});

test('filterValidToolCalls - refuses a scoped skill tool in the main conversation', t => {
	const manager = new ToolManager();
	registerTestSkillTool(manager, 'secret_tool', true);

	const result = filterValidToolCalls(
		[{id: 'call-1', function: {name: 'secret_tool', arguments: {}}}],
		manager,
		manager.getAvailableToolNames(undefined, 'normal', []),
	);

	t.is(result.validToolCalls.length, 0);
	t.is(result.rejectedToolCalls.length, 1);
	t.regex(String(result.errorResults[0]?.content), /not available/);
});

// ============================================================================
// What the change is for: the prefix tracker's verdict across an MCP outage.
// ============================================================================

import {
	comparePromptFingerprints,
	fingerprintPrompt,
} from '@/ai-sdk-client/chat/prefix-tracker';

// ============================================================================
// The client empties an unhealthy server's catalog (#1574)
// ============================================================================

test('a retained tool is still known to be its server\'s after the catalog is cleared', async t => {
	const {manager, emit} = outageFixture();
	await manager.initializeMCP(
		[{name: 'flaky-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'disabled'},
	);

	emit('unhealthy');

	// The live mapping is empty now: it is rebuilt from the server's tool
	// list, and marking the server unhealthy empties that list. Keeping the
	// tools registered is only safe while they can still be identified —
	// otherwise they read as built-ins, and a call to one is attempted
	// against a dead transport instead of being refused.
	t.deepEqual(manager.getMCPToolInfo('mcp_tool_1'), {
		isMCPTool: true,
		serverName: 'flaky-server',
	});
	t.true(manager.isUnavailableMcpTool('mcp_tool_1'));
	t.is(mcpToolNames(manager).length, 10, 'and all of them are still offered');

	emit('connected');
	t.false(manager.isUnavailableMcpTool('mcp_tool_1'));
	await manager.disconnectMCP();
});

test('discovery mode: a cleared catalog still identifies loaded and unloaded tools', async t => {
	const {manager, emit} = outageFixture();
	await manager.initializeMCP([{name: 'flaky-server', transport: 'stdio'}]);
	t.true(manager.loadMcpTool('mcp_tool_1'));

	emit('unhealthy');

	// Both halves have to survive the clear: the loaded one so a call to it is
	// refused with a reason, the unloaded one so load_tool_schema refuses to
	// hydrate a schema from a server that cannot answer.
	t.true(manager.isUnavailableMcpTool('mcp_tool_1'), 'loaded');
	t.true(manager.isUnavailableMcpTool('mcp_tool_4'), 'catalogued, unloaded');
	t.false(manager.loadMcpTool('mcp_tool_4'));
	t.false(manager.hasTool('mcp_tool_4'));
	await manager.disconnectMCP();
});

// ============================================================================
// What a recovered server has changed about its tools (#1574)
// ============================================================================

test('a tool that comes back mutating is no longer treated as read-only', async t => {
	const {manager, emit, setReadOnly} = outageFixture();
	setReadOnly('mcp_tool_1', true);
	await manager.initializeMCP(
		[{name: 'flaky-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'disabled'},
	);
	t.true(manager.isReadOnly('mcp_tool_1'));

	emit('unhealthy');
	// The server comes back having made the tool mutating.
	setReadOnly('mcp_tool_1', false);
	emit('connected');

	// Keeping the pre-outage entry would leave this annotated read-only, and a
	// read-only MCP tool runs unattended in auto-accept mode — so the stale
	// annotation is the difference between a prompt and a silent write.
	t.false(manager.isReadOnly('mcp_tool_1'));
	t.is(manager.getToolEntry('mcp_tool_1')?.approval, true);
	t.false(manager.getMcpCatalog().get('mcp_tool_1')?.readOnly);
	await manager.disconnectMCP();
});

test('a recovered tool keeps an unchanged schema object and takes on a changed one', async t => {
	const {manager, emit, setSchema, schemaOf, rawSchemaOf} = outageFixture();
	await manager.initializeMCP(
		[{name: 'flaky-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'disabled'},
	);
	const before = manager.getToolEntry('mcp_tool_1')?.tool.inputSchema;
	t.truthy(before);

	emit('unhealthy');
	emit('connected');
	// Nothing changed, so the entry keeps the schema object the request was
	// already fingerprinted against, and the prefix tracker's digest cache,
	// which keys on that identity, survives the recovery.
	t.is(manager.getToolEntry('mcp_tool_1')?.tool.inputSchema, before);

	emit('unhealthy');
	setSchema('mcp_tool_1', {
		type: 'object',
		properties: {path: {type: 'string'}},
		required: ['path'],
	});
	emit('connected');

	// A schema that genuinely changed has to be sent: the model is being
	// offered different parameters, and a stale one would have it call the
	// tool wrongly for as long as the session lasts.
	t.is(
		manager.getToolEntry('mcp_tool_1')?.tool.inputSchema,
		schemaOf('mcp_tool_1'),
	);
	t.not(manager.getToolEntry('mcp_tool_1')?.tool.inputSchema, before);
	t.deepEqual(
		manager.getMcpCatalog().get('mcp_tool_1')?.inputSchema,
		rawSchemaOf('mcp_tool_1'),
		'and the catalog serves the new schema to load_tool_schema',
	);
	await manager.disconnectMCP();
});

test('only a schema the server actually changed moves the tools hash', async t => {
	const {manager, emit, setSchema} = outageFixture();
	await manager.initializeMCP(
		[{name: 'flaky-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'disabled'},
	);
	const hash = async () => {
		const names = manager.getAvailableToolNames(undefined, 'normal', []);
		const print = await fingerprintPrompt(
			'system prompt',
			manager.getFilteredTools(names),
			[],
		);
		return print.toolsHash;
	};

	const before = await hash();
	emit('unhealthy');
	emit('connected');
	t.is(await hash(), before, 'an ordinary recovery changes nothing');

	emit('unhealthy');
	setSchema('mcp_tool_1', {type: 'object', properties: {q: {type: 'string'}}});
	emit('connected');
	t.not(await hash(), before, 'a changed schema is a real change');
	await manager.disconnectMCP();
});

test('an MCP outage leaves the request append-only, not tools-changed', async t => {
	const {manager, emit} = outageFixture();
	await manager.initializeMCP(
		[{name: 'flaky-server', transport: 'stdio'}],
		undefined,
		undefined,
		{mcpDiscovery: 'disabled'},
	);

	const snapshot = async () => {
		const names = manager.getAvailableToolNames(undefined, 'normal', []);
		return fingerprintPrompt('system prompt', manager.getFilteredTools(names), [
			{role: 'user', content: 'first turn'},
		]);
	};

	const before = await snapshot();
	emit('unhealthy');
	const during = await snapshot();
	emit('connected');
	const after = await snapshot();

	// This is the whole point of the change. Before it, the outage reported
	// `tools-changed` with ten removals, which costs the entire prefill on
	// every turn until the server returns — and another one when it does.
	t.deepEqual(comparePromptFingerprints(before, during), {
		kind: 'append-only',
		reusedMessages: 1,
	});
	t.deepEqual(comparePromptFingerprints(during, after), {
		kind: 'append-only',
		reusedMessages: 1,
	});
	t.is(before.toolsHash, after.toolsHash);
	await manager.disconnectMCP();
});

test('the tools hash does not depend on the order servers connected in', async t => {
	// Two sessions, same two servers, opposite connection order — which is
	// what parallel connection actually produces.
	const hashFor = async (toolsByServer: Record<string, string[]>) => {
		const {manager, servers} = fakeMCPServers(toolsByServer);
		await manager.initializeMCP(servers, undefined, undefined, {
			mcpDiscovery: 'disabled',
		});
		const names = manager.getAvailableToolNames(undefined, 'normal', []);
		const print = await fingerprintPrompt(
			'system prompt',
			manager.getFilteredTools(names),
			[{role: 'user', content: 'first turn'}],
		);
		await manager.disconnectMCP();
		return print;
	};

	const first = await hashFor({alpha: ['a_one', 'a_two'], beta: ['b_one']});
	const second = await hashFor({beta: ['b_one'], alpha: ['a_two', 'a_one']});

	t.deepEqual(first.toolNames, second.toolNames);
	t.is(first.toolsHash, second.toolsHash);
	t.deepEqual(comparePromptFingerprints(first, second), {
		kind: 'append-only',
		reusedMessages: 1,
	});
});

test('discovery mode: a tool from a down server cannot be hydrated during the outage', async t => {
	const {manager, emit} = outageFixture();
	await manager.initializeMCP([{name: 'flaky-server', transport: 'stdio'}]);
	const offered = manager.getToolNames();

	emit('unhealthy');

	// The catalog still lists it — that is what keeps the prompt's catalog
	// section stable — so the model can still ask for its schema. Loading it
	// would add a schema to the request mid-outage, which is the prefix change
	// keeping the tools registered just avoided, for a tool that cannot answer.
	t.true(manager.getMcpCatalog().has('mcp_tool_4'));
	t.false(manager.loadMcpTool('mcp_tool_4'));
	t.false(manager.hasTool('mcp_tool_4'));
	t.deepEqual(manager.getToolNames(), offered);

	// getToolHandler auto-hydrates an unloaded catalog tool, so it must refuse
	// here too rather than going around loadMcpTool's guard.
	t.is(manager.getToolHandler('mcp_tool_4'), undefined);
	t.deepEqual(manager.getToolNames(), offered);

	emit('connected');
	t.true(manager.loadMcpTool('mcp_tool_4'), 'and loads once the server is back');
	t.true(manager.hasTool('mcp_tool_4'));
	await manager.disconnectMCP();
});

test('load_tool_schema says why it cannot load a tool from a down server', async t => {
	const {manager, emit} = outageFixture();
	await manager.initializeMCP([{name: 'flaky-server', transport: 'stdio'}]);

	emit('unhealthy');
	const message = await executeLoadToolSchema(
		{tool_name: 'mcp_tool_4'},
		manager,
	);

	// Names the server and says not to expect it yet, instead of the bare
	// "Failed to hydrate schema" the generic path would return.
	t.true(message.includes('flaky-server'), message);
	t.true(message.includes('unreachable'), message);
	t.false(message.includes('Successfully loaded'), message);
	await manager.disconnectMCP();
});

import {executeLoadToolSchema} from './mcp/load-tool-schema';
