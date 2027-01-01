import test from 'ava';
import {groupTools} from './tools.js';
import {resetSkillRegistry, setLoadedSkills} from '@/skills/skill-registry';
import type {ToolManager} from '@/tools/tool-manager';

console.log('\ntools.spec.ts');

interface MockConfig {
	toolNames: string[];
	customTools?: Record<string, {source: 'personal' | 'project'}>;
	ownerSkills?: Record<string, string>;
	mcpTools?: Record<string, string>;
	unavailableMcpTools?: string[];
	catalogUnloaded?: Array<{name: string; serverName: string}>;
}

function createMockToolManager(config: MockConfig): ToolManager {
	return {
		getToolNames: () => config.toolNames,
		isCustomTool: (name: string) =>
			!!config.customTools && name in config.customTools,
		getCustomToolInfo: (name: string) =>
			config.customTools?.[name]
				? {source: config.customTools[name].source}
				: undefined,
		getOwnerSkill: (name: string) => config.ownerSkills?.[name],
		getMCPToolInfo: (name: string) =>
			config.mcpTools && name in config.mcpTools
				? {isMCPTool: true, serverName: config.mcpTools[name]}
				: {isMCPTool: false},
		isUnavailableMcpTool: (name: string) =>
			config.unavailableMcpTools?.includes(name) ?? false,
		getMcpCatalog: () => ({
			getVisibleUnloaded: () => config.catalogUnloaded ?? [],
		}),
	} as unknown as ToolManager;
}

test.beforeEach(() => {
	resetSkillRegistry();
});

test.serial('groupTools - built-in tools land in builtin group', t => {
	const tm = createMockToolManager({
		toolNames: ['read_file', 'execute_bash'],
	});
	const r = groupTools(tm);

	t.deepEqual(r.builtin, ['execute_bash', 'read_file']);
	t.is(r.custom.length, 0);
	t.is(r.mcp.length, 0);
});

test.serial('groupTools - flat custom tools land in custom with source', t => {
	const tm = createMockToolManager({
		toolNames: ['list_pwd'],
		customTools: {list_pwd: {source: 'project'}},
	});
	const r = groupTools(tm);

	t.is(r.custom.length, 1);
	t.deepEqual(r.custom[0], {name: 'list_pwd', source: 'project'});
	t.is(r.builtin.length, 0);
});

test.serial(
	'groupTools - bundle skill tools (ownerSkill tag) land in custom with skill source + tag',
	t => {
		setLoadedSkills({
			skills: [
				{
					name: 'k8s',
					description: '',
					source: {shape: 'bundle', priority: 'project'},
				} as never,
			],
			loadErrors: [],
			collisions: [],
		});

		const tm = createMockToolManager({
			toolNames: ['k8s_pods'],
			ownerSkills: {k8s_pods: 'k8s'},
		});
		const r = groupTools(tm);

		t.is(r.custom.length, 1);
		t.is(r.custom[0].name, 'k8s_pods');
		t.is(r.custom[0].source, 'project');
		t.is(r.custom[0].ownerSkill, 'k8s');
		t.is(r.builtin.length, 0);
	},
);

test.serial('groupTools - MCP tools land in mcp group with server name', t => {
	const tm = createMockToolManager({
		toolNames: ['my_mcp_tool'],
		mcpTools: {my_mcp_tool: 'my-server'},
	});
	const r = groupTools(tm);

	t.is(r.mcp.length, 1);
	t.deepEqual(r.mcp[0], {
		name: 'my_mcp_tool',
		server: 'my-server',
		unavailable: false,
	});
});

test.serial(
	'groupTools - a tool whose MCP server is unhealthy is still listed, marked unavailable',
	t => {
		// Tools stay registered through an outage so the request's tool schemas
		// are not rewritten (#1574). /tools therefore has to say the tool cannot
		// be used, rather than listing it as though the server were fine.
		const tm = createMockToolManager({
			toolNames: ['reachable_tool', 'dead_tool'],
			mcpTools: {
				reachable_tool: 'up-server',
				dead_tool: 'down-server',
			},
			unavailableMcpTools: ['dead_tool'],
		});
		const r = groupTools(tm);

		t.is(r.mcp.length, 2);
		t.true(r.mcp.some(x => x.name === 'dead_tool' && x.unavailable === true));
		t.true(
			r.mcp.some(x => x.name === 'reachable_tool' && x.unavailable === false),
		);
	},
);

test.serial(
	'groupTools - bundle tool whose owner skill is missing falls back to project source',
	t => {
		setLoadedSkills({
			skills: [],
			loadErrors: [],
			collisions: [],
		});

		const tm = createMockToolManager({
			toolNames: ['orphan_tool'],
			ownerSkills: {orphan_tool: 'gone'},
		});
		const r = groupTools(tm);

		t.is(r.custom.length, 1);
		t.is(r.custom[0].source, 'project');
		t.is(r.custom[0].ownerSkill, 'gone');
	},
);

test.serial(
	'groupTools - mixed: built-in, flat custom, bundle, and MCP coexist correctly',
	t => {
		setLoadedSkills({
			skills: [
				{
					name: 'k8s',
					description: '',
					source: {shape: 'bundle', priority: 'project'},
				} as never,
			],
			loadErrors: [],
			collisions: [],
		});

		const tm = createMockToolManager({
			toolNames: [
				'read_file',
				'list_pwd',
				'k8s_pods',
				'mcp_search',
				'execute_bash',
			],
			customTools: {list_pwd: {source: 'project'}},
			ownerSkills: {k8s_pods: 'k8s'},
			mcpTools: {mcp_search: 'docs'},
		});
		const r = groupTools(tm);

		t.deepEqual(r.builtin, ['execute_bash', 'read_file']);
		t.is(r.custom.length, 2);
		t.true(r.custom.some(x => x.name === 'list_pwd' && !x.ownerSkill));
		t.true(r.custom.some(x => x.name === 'k8s_pods' && x.ownerSkill === 'k8s'));
		t.is(r.mcp.length, 1);
		t.is(r.mcp[0].server, 'docs');
	},
);

test.serial(
	'groupTools - MCP tools waiting in the on-demand catalog are listed',
	t => {
		const tm = createMockToolManager({
			toolNames: ['read_file', 'loaded_tool'],
			mcpTools: {loaded_tool: 'srv'},
			catalogUnloaded: [
				{name: 'lazy_tool', serverName: 'srv'},
				{name: 'loaded_tool', serverName: 'srv'},
			],
			unavailableMcpTools: ['lazy_tool'],
		});
		const r = groupTools(tm);

		t.deepEqual(r.builtin, ['read_file']);
		t.deepEqual(r.mcp, [
			{
				name: 'lazy_tool',
				server: 'srv',
				unavailable: true,
				onDemand: true,
			},
			{name: 'loaded_tool', server: 'srv', unavailable: false},
		]);
	},
);

test.serial('groupTools - search matches built-in tool names', t => {
	const tm = createMockToolManager({
		toolNames: ['read_file', 'write_file', 'execute_bash'],
	});

	const result = groupTools(tm, 'read');

	t.deepEqual(result.builtin, ['read_file']);
	t.deepEqual(result.mcp, []);
	t.deepEqual(result.custom, []);
});

test.serial('groupTools - search ignores case and surrounding spaces', t => {
	const tm = createMockToolManager({
		toolNames: ['read_file', 'write_file'],
	});

	t.deepEqual(groupTools(tm, '  READ  ').builtin, ['read_file']);
	t.deepEqual(groupTools(tm, 'WrItE').builtin, ['write_file']);
});

test.serial('groupTools - search matches MCP names and servers', t => {
	const tm = createMockToolManager({
		toolNames: ['list_issues', 'create_issue', 'query_database'],
		mcpTools: {
			list_issues: 'GitHub',
			create_issue: 'GitHub',
			query_database: 'Postgres',
		},
	});

	const result = groupTools(tm, 'github');

	t.deepEqual(
		result.mcp.map(tool => tool.name),
		['create_issue', 'list_issues'],
	);

	t.deepEqual(
		groupTools(tm, 'DATABASE').mcp.map(tool => tool.name),
		['query_database'],
	);
});

test.serial('groupTools - search matches custom names and owning skills', t => {
	const tm = createMockToolManager({
		toolNames: ['deploy', 'read_file', 'publish_package'],
		ownerSkills: {deploy: 'release-kit'},
		customTools: {publish_package: {source: 'personal'}},
	});

	const result = groupTools(tm, 'RELEASE');

	t.deepEqual(
		result.custom.map(tool => tool.name),
		['deploy'],
	);

	t.deepEqual(result.builtin, []);

	t.deepEqual(groupTools(tm, 'publish').custom, [
		{name: 'publish_package', source: 'personal'},
	]);
});

test.serial('groupTools - search preserves on-demand tool status', t => {
	const tm = createMockToolManager({
		toolNames: ['read_file'],
		catalogUnloaded: [
			{name: 'lookup', serverName: 'Docs Server'},
			{name: 'other_tool', serverName: 'Other Server'},
		],
		unavailableMcpTools: ['lookup'],
	});

	const result = groupTools(tm, 'docs server');

	t.deepEqual(result.mcp, [
		{
			name: 'lookup',
			server: 'Docs Server',
			unavailable: true,
			onDemand: true,
		},
	]);

	t.deepEqual(result.builtin, []);
});

test.serial('groupTools - unknown search returns empty groups', t => {
	const tm = createMockToolManager({
		toolNames: ['read_file', 'write_file', 'list_issues', 'deploy'],
		mcpTools: {list_issues: 'GitHub'},
		ownerSkills: {deploy: 'release-kit'},
	});

	t.deepEqual(groupTools(tm, 'unknown-tool-xyz'), {
		builtin: [],
		mcp: [],
		custom: [],
	});
});

test.serial('groupTools - empty search preserves normal listing', t => {
	const tm = createMockToolManager({
		toolNames: ['read_file', 'write_file', 'list_issues', 'deploy'],
		mcpTools: {list_issues: 'GitHub'},
		ownerSkills: {deploy: 'release-kit'},
	});

	t.deepEqual(groupTools(tm, ''), groupTools(tm));
	t.deepEqual(groupTools(tm, '   '), groupTools(tm));
});