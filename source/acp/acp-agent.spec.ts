import {randomUUID} from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import type {McpServer} from '@agentclientprotocol/sdk';
import {RequestError} from '@agentclientprotocol/sdk';
import {ACP_TRUST_REQUIRED_ERROR_CODE} from '@/acp/acp-capabilities';
import {runInSessionContext} from '@/services/session-context';
import {getWorkingRoots, setCliDirectories} from '@/services/working-directories';
import {artifactManager} from '@/artifacts/artifact-manager';
import {AcpAgent} from '@/acp/acp-agent';
import type {AcpInitContext} from '@/acp/acp-types';
import {clearAppConfig, getAppConfig} from '@/config';
import {loadPreferences, savePreferences} from '@/config/preferences';
import {grantDirectoryTrust} from '@/config/trust/directory-trust';
import {describeProjectTrust} from '@/config/trust/project-trust';
import {
	setToolRegistryGetter,
	setToolManagerGetter,
} from '@/message-handler';
import {convertToModelMessages} from '@/ai-sdk-client/converters/message-converter';
import {SessionManager, sessionManager} from '@/session/session-manager';
import {registerSubagentRun} from '@/services/subagent-events';
import {resolveAutoCompactSettings} from '@/conversation/compaction/auto-compact';
import {getLogger} from '@/utils/logging';
import {SemanticMemoryManager} from '@/memory/semantic-memory-manager';
import {PlanStore} from '@/plans/storage';
import {readFileTool} from '@/tools/read-file';
import {ToolManager} from '@/tools/tool-manager';
import type {Message} from '@/types/core';
import {appendTurnContext, stripTurnContext} from '@/utils/turn-context';
import {
	clearReadTracker,
	matchReadContent,
	rememberReadContent,
	runWithReadContentScope,
} from '@/tools/runtime/read-tracker';

console.log('\nacp-agent.spec.ts');

// Isolate preferences writes (setSessionConfigOption persists last-used model).
const testConfigDir = join(tmpdir(), `nanocoder-acp-test-${Date.now()}`);
process.env.NANOCODER_CONFIG_DIR = testConfigDir;

// Provider config is read from cwd, so chdir to keep a local agents.config.json from leaking in.
mkdirSync(testConfigDir, {recursive: true});
process.chdir(testConfigDir);

// extMethod's renameSession touches the sessionManager singleton, which
// otherwise defaults to the real app-data directory (~/.local/share/nanocoder
// or platform equivalent) — isolate it the same way NANOCODER_CONFIG_DIR is above.
process.env.NANOCODER_DATA_DIR = join(
	tmpdir(),
	`nanocoder-acp-test-data-${Date.now()}`,
);

// ============================================================================
// Test helpers
// ============================================================================

let mockCurrentModel = 'test-model';

const createMockInitContext = (): AcpInitContext => ({
	client: {
		chat: async () => ({
			choices: [{message: {content: 'Test response'}}],
		}),
		getAvailableModels: async () => ['test-model', 'other-model'],
		getCurrentModel: () => mockCurrentModel,
		getProviderConfig: () => ({name: 'test-provider'}),
		setModel: (model: string) => {
			mockCurrentModel = model;
		},
		// saveAcpSessionToDisk() reads this, and its failures are swallowed by a
		// bare catch — without it every persist silently no-ops and the on-disk
		// half of the ACP path goes untested.
		getProviderConfig: () => ({name: 'test-provider'}),
	} as any,
	toolManager: {
		getAvailableToolNames: () => [],
		getOfferedToolNames: () => [],
		getFilteredTools: () => ({}),
		hasTool: () => false,
		getToolEntry: () => undefined,
		isReadOnly: () => true,
	} as any,
	customCommandLoader: null as any,
	provider: 'test-provider',
	model: 'test-model',
});

const createMockConn = () =>
	({
		sessionUpdate: async () => {},
		requestPermission: async () => ({
			outcome: {outcome: 'cancelled'},
		}),
	}) as any;

const createAgent = (): {agent: AcpAgent; conn: any} => {
	const conn = createMockConn();
	const agent = new AcpAgent(createMockInitContext(), conn);
	return {agent, conn};
};

test.beforeEach(() => {
	mockCurrentModel = 'test-model';
	setToolRegistryGetter(() => ({}));
	setToolManagerGetter(() => null);
});

// ============================================================================
// initialize()
// ============================================================================

test('AcpAgent.initialize - echoes a supported protocol version', async t => {
	const {agent} = createAgent();
	const result = await agent.initialize({protocolVersion: 1});
	t.is(result.protocolVersion, 1);
});

test('AcpAgent.initialize - clamps a newer protocol version down to ours', async t => {
	const {agent} = createAgent();
	const result = await agent.initialize({protocolVersion: 999} as any);
	// Never claim support for a version newer than the SDK implements.
	t.true((result.protocolVersion as number) < 999);
});

test('AcpAgent.initialize - returns agent capabilities', async t => {
	const {agent} = createAgent();
	const result = await agent.initialize({protocolVersion: 1});
	t.truthy(result.agentCapabilities);
	t.truthy(result.agentCapabilities?.sessionCapabilities?.close);
});

test('AcpAgent.initialize - returns agent info with provided version', async t => {
	const conn = createMockConn();
	const agent = new AcpAgent(createMockInitContext(), conn, '9.9.9');
	const result = await agent.initialize({protocolVersion: 1});
	t.is(result.agentInfo?.name, 'nanocoder');
	t.is(result.agentInfo?.title, 'Nanocoder');
	t.is(result.agentInfo?.version, '9.9.9');
});

test('AcpAgent.initialize - returns empty auth methods', async t => {
	const {agent} = createAgent();
	const result = await agent.initialize({protocolVersion: 1});
	t.deepEqual(result.authMethods, []);
});

test.serial('AcpAgent.unstable_listProviders - returns ACP provider identifiers', async t => {
	const previousProviders = process.env.NANOCODER_PROVIDERS;
	process.env.NANOCODER_PROVIDERS = JSON.stringify([
		{
			name: 'Atlas Cloud',
			baseUrl: 'https://api.atlascloud.ai/v1',
			models: ['openai/gpt-5.6-sol'],
		},
	]);
	clearAppConfig();
	try {
		const {agent} = createAgent();
		const result = await agent.unstable_listProviders({});

		t.deepEqual(result.providers, [
			{
				id: 'Atlas Cloud',
				providerId: 'Atlas Cloud',
				required: false,
				supported: ['openai'],
			},
		]);
	} finally {
		if (previousProviders === undefined) {
			delete process.env.NANOCODER_PROVIDERS;
		} else {
			process.env.NANOCODER_PROVIDERS = previousProviders;
		}
		clearAppConfig();
	}
});

// ============================================================================
// newSession()
// ============================================================================

test('AcpAgent.newSession - returns unique session IDs', async t => {
	const {agent} = createAgent();
	const s1 = await agent.newSession({cwd: '/tmp'});
	const s2 = await agent.newSession({cwd: '/tmp'});
	t.not(s1.sessionId, s2.sessionId);
});

test('AcpAgent.newSession - returns auto-accept as current mode', async t => {
	const {agent} = createAgent();
	const result = await agent.newSession({cwd: '/tmp'});
	t.is(result.modes.currentModeId, 'auto-accept');
});

test('AcpAgent.newSession - returns all available modes', async t => {
	const {agent} = createAgent();
	const result = await agent.newSession({cwd: '/tmp'});
	t.is(result.modes.availableModes.length, 5);
	const modeIds = result.modes.availableModes.map((m: any) => m.id);
	t.true(modeIds.includes('normal'));
	t.true(modeIds.includes('auto-accept'));
	t.true(modeIds.includes('yolo'));
	t.true(modeIds.includes('plan'));
	t.true(modeIds.includes('architect'));
});

test('AcpAgent.newSession - exposes available models and current model', async t => {
	const {agent} = createAgent();
	const result = await agent.newSession({cwd: '/tmp'});
	const modelOption = result.configOptions?.find(
		(o: any) => o.id === 'model',
	) as any;
	t.is(modelOption?.currentValue, 'test-model');
	const ids = modelOption?.options.map((o: any) => o.value);
	t.true(ids?.includes('test-model'));
	t.true(ids?.includes('other-model'));
});

// ============================================================================
// loadSession()
// ============================================================================

test('AcpAgent.initialize - advertises loadSession capability', async t => {
	const {agent} = createAgent();
	const result = await agent.initialize({protocolVersion: 1});
	t.true(result.agentCapabilities?.loadSession);
});

test('AcpAgent.loadSession - rejects an unknown id without creating a session', async t => {
	const {agent} = createAgent();
	const sessionId = randomUUID();
	await t.throwsAsync(
		agent.loadSession({sessionId, cwd: '/tmp', mcpServers: []}),
		{message: `Session not found on disk: ${sessionId}`},
	);
	t.false((agent as any).sessions.has(sessionId));
	// Nothing was registered, so a following prompt fails and nothing is saved.
	await t.throwsAsync(
		agent.prompt({sessionId, prompt: [{type: 'text', text: 'hi'}]}),
		{message: `Session not found: ${sessionId}`},
	);
	t.is(await sessionManager.loadSession(sessionId), null);
});

test('AcpAgent - loadSession and resumeSession reject an unknown id with the same error', async t => {
	const {agent} = createAgent();
	const sessionId = randomUUID();
	const loadError = await t.throwsAsync(
		agent.loadSession({sessionId, cwd: '/tmp', mcpServers: []}),
	);
	const resumeError = await t.throwsAsync(
		agent.resumeSession({sessionId, cwd: '/tmp'}),
	);
	t.is(loadError?.message, resumeError?.message);
});

test('AcpAgent.loadSession - replays in-memory history for a known session', async t => {
	const conn = createMockConn();
	const updates: any[] = [];
	conn.sessionUpdate = async (u: any) => {
		updates.push(u);
	};
	const agent = new AcpAgent(createMockInitContext(), conn);
	const session = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'remember this'}],
	});

	updates.length = 0;
	await agent.loadSession({
		sessionId: session.sessionId,
		cwd: '/tmp',
		mcpServers: [],
	});
	const replayed = updates.filter(
		u => u.update?.sessionUpdate === 'user_message_chunk',
	);
	t.true(replayed.some(u => u.update.content.text === 'remember this'));
});

test('AcpAgent.loadSession - restores persisted response usage metadata', async t => {
	const conn = createMockConn();
	const updates: any[] = [];
	conn.sessionUpdate = async (update: any) => {
		updates.push(update);
	};
	const agent = new AcpAgent(createMockInitContext(), conn);
	const session = await agent.newSession({cwd: '/tmp'});

	try {
		await sessionManager.initialize();
		const timestamp = new Date().toISOString();
		await sessionManager.saveSession({
			id: session.sessionId,
			title: 'Usage replay',
			createdAt: timestamp,
			lastAccessedAt: timestamp,
			messageCount: 2,
			provider: 'test-provider',
			model: 'test-model',
			workingDirectory: '/tmp',
			messages: [
				{role: 'user', content: 'count this'},
				{
					role: 'assistant',
					content: 'Counted.',
					responseUsage: {
						inputTokens: 6500,
						outputTokens: 500,
						totalTokens: 7000,
						cost: 0.004,
					},
				},
			],
		});

		const reloadedAgent = new AcpAgent(createMockInitContext(), conn);
		updates.length = 0;
		await reloadedAgent.loadSession({
			sessionId: session.sessionId,
			cwd: '/tmp',
			mcpServers: [],
		});

		const usageUpdate = updates.find(
			update =>
				update.update?._meta?.['nanocoder/response-usage'] !== undefined,
		);
		t.deepEqual(usageUpdate?.update._meta['nanocoder/response-usage'], {
			inputTokens: 6500,
			outputTokens: 500,
			totalTokens: 7000,
			cost: 0.004,
		});
	} finally {
		await agent.deleteSession({sessionId: session.sessionId});
	}
});

test('AcpAgent - attaches provider-reported usage to the response message', async t => {
	const agent = new AcpAgent(createMockInitContext(), createMockConn());
	const session = await agent.newSession({cwd: '/tmp'});

	try {
		const activeSession = (agent as any).sessions.get(session.sessionId);
		activeSession.messages = [
			{role: 'user', content: 'measure this'},
			{role: 'assistant', content: 'Measured.'},
		];
		(agent as any).attachResponseUsage(activeSession, {
			stopReason: 'end_turn',
			usage: {inputTokens: 12, outputTokens: 3, totalTokens: 15},
			_meta: {'nanocoder/usage': {cost: 0.0002}},
		});

		const assistant = [...activeSession.messages]
			.reverse()
			.find(message => message.role === 'assistant');
		t.deepEqual(assistant?.responseUsage, {
			inputTokens: 12,
			outputTokens: 3,
			totalTokens: 15,
			cost: 0.0002,
		});
	} finally {
		await agent.deleteSession({sessionId: session.sessionId});
	}
});

test('AcpAgent - does not attach new usage to a previous response', async t => {
	const agent = new AcpAgent(createMockInitContext(), createMockConn());
	const session = await agent.newSession({cwd: '/tmp'});

	try {
		const activeSession = (agent as any).sessions.get(session.sessionId);
		const previousAssistant: any = {role: 'assistant', content: 'Previous'};
		activeSession.messages = [previousAssistant, {role: 'user', content: 'next'}];
		(agent as any).attachResponseUsage(
			activeSession,
			{
				stopReason: 'end_turn',
				usage: {inputTokens: 12, outputTokens: 3, totalTokens: 15},
			},
			previousAssistant,
		);

		t.is(previousAssistant.responseUsage, undefined);
	} finally {
		await agent.deleteSession({sessionId: session.sessionId});
	}
});

test('AcpAgent.loadSession - hides internal walkthrough fallback messages', async t => {
	const conn = createMockConn();
	const updates: any[] = [];
	conn.sessionUpdate = async (update: any) => {
		updates.push(update);
	};
	const initContext = createMockInitContext();
	initContext.toolManager = {
		getAvailableToolNames: () => ['write_walkthrough'],
		getOfferedToolNames: () => ['write_walkthrough'],
		getFilteredTools: () => ({}),
		hasTool: () => false,
		getToolEntry: () => undefined,
	} as any;
	const agent = new AcpAgent(initContext, conn);
	const session = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [
			{
				type: 'text',
				text: '<approved_plan>Implement artifacts.</approved_plan>',
			},
		],
	});

	updates.length = 0;
	await agent.loadSession({
		sessionId: session.sessionId,
		cwd: '/tmp',
		mcpServers: [],
	});
	const replayedUserText = updates
		.filter(update => update.update?.sessionUpdate === 'user_message_chunk')
		.map(update => update.update.content.text);

	t.true(replayedUserText.some(text => text.includes('<approved_plan>')));
	t.false(
		replayedUserText.some(text => text.includes('nanocoder-internal-walkthrough')),
	);
});

test('AcpAgent.loadSession - returns the session artifact inventory', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});

	try {
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'Persist this session.'}],
		});
		await artifactManager.writeArtifact(
			session.sessionId,
			'implementation_plan',
			'# Plan\n',
		);
		await artifactManager.writeArtifact(
			session.sessionId,
			'walkthrough',
			'# Walkthrough\n',
		);

		const result = await agent.loadSession({
			sessionId: session.sessionId,
			cwd: '/tmp',
			mcpServers: [],
		});

		const artifacts = result._meta?.['nanocoder/artifacts'];
		t.true(Array.isArray(artifacts));
		t.deepEqual(
			(artifacts as Array<{kind: string}>).map(artifact => artifact.kind),
			['implementation_plan', 'walkthrough'],
		);
	} finally {
		await agent.deleteSession({sessionId: session.sessionId});
	}
});

test('AcpAgent.resumeSession - returns the session artifact inventory', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});

	try {
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'Persist this session.'}],
		});
		await artifactManager.writeArtifact(
			session.sessionId,
			'task',
			'# Tasks\n',
		);
		const result = await agent.resumeSession({
			sessionId: session.sessionId,
			cwd: '/tmp',
		});
		const artifacts = result._meta?.['nanocoder/artifacts'] as Array<{
			kind: string;
		}>;
		t.deepEqual(artifacts.map(artifact => artifact.kind), ['task']);
	} finally {
		await agent.deleteSession({sessionId: session.sessionId});
	}
});

test('AcpAgent.loadSession - replays reasoning but skips whitespace-only reasoning', async t => {
	const conn = createMockConn();
	const updates: any[] = [];
	conn.sessionUpdate = async (u: any) => {
		updates.push(u);
	};
	const agent = new AcpAgent(createMockInitContext(), conn);
	const session = await agent.newSession({cwd: '/tmp'});
	const loaded = (agent as any).sessions.get(session.sessionId);
	loaded.messages = [
		{role: 'assistant', content: 'first', reasoning: '\n\n'},
		{role: 'assistant', content: 'second', reasoning: 'weighing options'},
	];

	updates.length = 0;
	await agent.loadSession({
		sessionId: session.sessionId,
		cwd: '/tmp',
		mcpServers: [],
	});

	const thoughts = updates.filter(
		u => u.update?.sessionUpdate === 'agent_thought_chunk',
	);
	t.deepEqual(
		thoughts.map(u => u.update.content.text),
		['weighing options'],
	);
});

// ============================================================================
// setSessionConfigOption()
// ============================================================================

test('AcpAgent.setSessionConfigOption - throws on unknown session', async t => {
	const {agent} = createAgent();
	await t.throwsAsync(
		agent.setSessionConfigOption({
			sessionId: 'nonexistent',
			configId: 'model',
			value: 'test-model',
		}),
		{message: 'Session not found: nonexistent'},
	);
});

test('AcpAgent.setSessionConfigOption - throws on unknown config option', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});
	await t.throwsAsync(
		agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: 'does-not-exist',
			value: 'test-model',
		}),
		{message: 'Unknown config option: does-not-exist'},
	);
});

test.serial(
	'AcpAgent.setSessionConfigOption - does not fall back when provider fails',
	async t => {
		const configPath = join(testConfigDir, 'agents.config.json');
		const originalConfig = existsSync(configPath)
			? readFileSync(configPath, 'utf8')
			: undefined;
		writeFileSync(
			configPath,
			JSON.stringify({
				nanocoder: {
					providers: [
						{
							name: 'Fallback Provider',
							baseUrl: 'http://localhost:8000/v1',
							models: ['fallback-model'],
						},
						{
							name: 'Failing Copilot Provider',
							baseUrl: 'https://api.example.com/v1',
							sdkProvider: 'github-copilot',
							models: ['copilot-model'],
						},
					],
				},
			}),
		);
		clearAppConfig();

		try {
			const {agent} = createAgent();
			const session = await agent.newSession({cwd: testConfigDir});
			const originalClient = agent['initContext'].client;

			await t.throwsAsync(
				agent.setSessionConfigOption({
					sessionId: session.sessionId,
					configId: 'provider',
					value: 'Failing Copilot Provider',
				}),
				{
					message: /Explicitly requested provider 'Failing Copilot Provider' failed/,
				},
			);
			t.is(agent['initContext'].provider, 'test-provider');
			t.is(agent['initContext'].client, originalClient);
		} finally {
			if (originalConfig === undefined) {
				rmSync(configPath, {force: true});
			} else {
				writeFileSync(configPath, originalConfig);
			}
			clearAppConfig();
		}
	},
);

test('AcpAgent.setSessionConfigOption - throws on unknown model', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});
	await t.throwsAsync(
		agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: 'model',
			value: 'does-not-exist',
		}),
		{message: 'Unknown model: does-not-exist'},
	);
});

/** Runs `fn` with two configured providers, so a session can get a client of its own. */
const withProviders = async (
	fn: () => Promise<void>,
	extraProviders: object[] = [],
): Promise<void> => {
	const configPath = join(testConfigDir, 'agents.config.json');
	const original = existsSync(configPath)
		? readFileSync(configPath, 'utf8')
		: undefined;
	writeFileSync(
		configPath,
		JSON.stringify({
			nanocoder: {
				providers: [
					{
						name: 'test-provider',
						baseUrl: 'http://localhost:1/v1',
						models: ['test-model', 'other-model'],
					},
					{
						name: 'second-provider',
						baseUrl: 'http://localhost:1/v1',
						models: ['second-model', 'other-model'],
					},
					...extraProviders,
				],
			},
		}),
	);
	clearAppConfig();
	try {
		await fn();
	} finally {
		if (original === undefined) {
			rmSync(configPath, {force: true});
		} else {
			writeFileSync(configPath, original);
		}
		clearAppConfig();
	}
};

const optionValue = (options: any[] | null | undefined, id: string) =>
	options?.find(o => o.id === id)?.currentValue;

/** The session's own config options, as `session/load` reports them. */
const configOptionsOf = async (agent: AcpAgent, sessionId: string) =>
	(await agent.loadSession({sessionId, cwd: '/tmp', mcpServers: []}))
		.configOptions;

test.serial('AcpAgent.setSessionConfigOption - switches the client model', async t => {
	await withProviders(async () => {
		const {agent} = createAgent();
		const session = await agent.newSession({cwd: testConfigDir});
		const result = await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: 'model',
			value: 'other-model',
		});
		t.is(optionValue(result.configOptions, 'model'), 'other-model');
		const after = await agent.newSession({cwd: testConfigDir});
		t.is(optionValue(after.configOptions, 'model'), 'other-model');
	});
});

test.serial('AcpAgent.setSessionConfigOption - one session changing model or provider leaves the other alone', async t => {
	await withProviders(async () => {
		const {agent} = createAgent();
		const a = await agent.newSession({cwd: testConfigDir});
		const b = await agent.newSession({cwd: testConfigDir});
		const shared = agent['initContext'].client;
		const sessionA = agent['sessions'].get(a.sessionId)!;
		const sessionB = agent['sessions'].get(b.sessionId)!;

		await agent.setSessionConfigOption({
			sessionId: a.sessionId,
			configId: 'model',
			value: 'other-model',
		});
		t.is(sessionA.client?.getCurrentModel(), 'other-model');
		// The client B was created with is not touched or replaced.
		t.is(sessionB.client, shared);
		t.is(shared.getCurrentModel(), 'test-model');
		t.is(optionValue(await configOptionsOf(agent, b.sessionId), 'model'), 'test-model');

		const switched = await agent.setSessionConfigOption({
			sessionId: b.sessionId,
			configId: 'provider',
			value: 'second-provider',
		});
		// The model B had is not on the new provider, so it takes that provider's first.
		t.is(optionValue(switched.configOptions, 'provider'), 'second-provider');
		t.is(optionValue(switched.configOptions, 'model'), 'second-model');
		const optionsA = await configOptionsOf(agent, a.sessionId);
		t.is(optionValue(optionsA, 'provider'), 'test-provider');
		t.is(optionValue(optionsA, 'model'), 'other-model');
	});
});

test.serial('AcpAgent.setSessionConfigOption - a model chosen during a turn applies from the next turn', async t => {
	await withProviders(async () => {
		const {agent} = createAgent();
		const created = await agent.newSession({cwd: testConfigDir});
		const session = agent['sessions'].get(created.sessionId)!;
		const turnClient = agent['initContext'].client;
		const promptBefore = session.baseSystemMessage;
		// Which model each rebuild of the prompt was for. The text of the prompt
		// does not depend on the model for these test models, so the rebuild is
		// observed directly rather than through a difference in its content.
		const rebuiltFor: string[] = [];
		const buildPrompt = agent['buildSystemPromptForSession'].bind(agent);
		(agent as any).buildSystemPromptForSession = (target: {model: string}) => {
			rebuiltFor.push(target.model);
			buildPrompt(target as any);
		};
		const turnText =
			'Please refactor the authentication middleware to use the new session API and add tests.';
		let turnRequests = 0;
		let seen: {stale: boolean; prompt: unknown} | undefined;
		turnClient.chat = (async () => {
			turnRequests++;
			await agent.setSessionConfigOption({
				sessionId: created.sessionId,
				configId: 'model',
				value: 'other-model',
			});
			seen = {stale: session.promptStale, prompt: session.baseSystemMessage};
			return {choices: [{message: {content: 'done'}}]};
		}) as any;

		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{type: 'text', text: turnText}],
		});
		await agent['pendingTitleGeneration'];

		// The running turn kept its client and its prompt; the change waits.
		t.is(turnRequests, 1);
		t.true(seen?.stale);
		t.is(seen?.prompt, promptBefore);
		t.not(session.client, turnClient);
		// Nothing rebuilt the prompt while the turn was running.
		t.deepEqual(rebuiltFor, []);

		let nextRequests = 0;
		session.client = {
			...turnClient,
			getCurrentModel: () => 'other-model',
			chat: async () => {
				nextRequests++;
				return {choices: [{message: {content: 'next'}}]};
			},
		} as any;
		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{type: 'text', text: 'And now update the changelog as well, please.'}],
		});
		await agent['pendingTitleGeneration'];

		t.false(session.promptStale);
		// Rebuilt once, for the model chosen during the first turn, before the next.
		t.deepEqual(rebuiltFor, ['other-model']);
		t.not(session.baseSystemMessage, promptBefore);
		t.true(nextRequests >= 1);
		t.is(turnRequests, 1);
	});
});

test.serial('AcpAgent.setSessionConfigOption - one session\'s tune does not change when another compacts', async t => {
	await withProviders(
		async () => {
			const {agent} = createAgent();
			const a = await agent.newSession({cwd: testConfigDir});
			const b = await agent.newSession({cwd: testConfigDir});
			const sessionA = agent['sessions'].get(a.sessionId)!;
			const sessionB = agent['sessions'].get(b.sessionId)!;
			const compact = {
				enabled: true,
				threshold: 70,
				mode: 'conservative' as const,
			};
			const before = resolveAutoCompactSettings(compact);

			await agent.setSessionConfigOption({
				sessionId: b.sessionId,
				configId: 'provider',
				value: 'aggressive-provider',
			});

			// B's provider asks for aggressive compaction; A's does not.
			t.true(sessionB.aggressiveCompact);
			t.false(sessionA.aggressiveCompact);
			// And nothing process-wide moved, so A's running turn is unaffected.
			t.deepEqual(resolveAutoCompactSettings(compact), before);

			// Moving B back clears it again, still without touching A.
			await agent.setSessionConfigOption({
				sessionId: b.sessionId,
				configId: 'provider',
				value: 'test-provider',
			});
			t.false(sessionB.aggressiveCompact);
		},
		[
			{
				name: 'aggressive-provider',
				baseUrl: 'http://localhost:1/v1',
				models: ['aggressive-model'],
				tune: {enabled: true, aggressiveCompact: true},
			},
		],
	);
});

test.serial("AcpAgent - a provider whose tune picks XML tool mode keeps native tools off that session's requests", async t => {
	await withProviders(
		async () => {
			const {agent} = createAgent();
			const created = await agent.newSession({cwd: testConfigDir});
			const session = agent['sessions'].get(created.sessionId)!;
			t.false(session.nativeToolsDisabled);

			await agent.setSessionConfigOption({
				sessionId: created.sessionId,
				configId: 'provider',
				value: 'xml-provider',
			});
			// The prompt now carries the tool definitions as text, so the
			// request must not send native tools alongside them.
			t.true(session.nativeToolsDisabled);
		},
		[
			{
				name: 'xml-provider',
				baseUrl: 'http://localhost:1/v1',
				models: ['xml-model'],
				tune: {enabled: true, toolMode: 'xml'},
			},
		],
	);
});

test.serial('AcpAgent.setSessionConfigOption - a provider that lists no models leaves the session with no model, not the old one', async t => {
	await withProviders(
		async () => {
			const {agent} = createAgent();
			await sessionManager.initialize();
			const created = await agent.newSession({cwd: testConfigDir});
			const session = agent['sessions'].get(created.sessionId)!;
			t.is(session.model, 'test-model');

			const switched = await agent.setSessionConfigOption({
				sessionId: created.sessionId,
				configId: 'provider',
				value: 'no-models-provider',
			});

			// The old provider's model is not carried over to a provider it was never on.
			t.is(session.provider, 'no-models-provider');
			t.is(session.model, session.client?.getCurrentModel());
			t.not(session.model, 'test-model');
			t.is(optionValue(switched.configOptions, 'provider'), 'no-models-provider');
			t.not(optionValue(switched.configOptions, 'model'), 'test-model');
			const modelOptions = switched.configOptions?.find(o => o.id === 'model');
			t.false(
				(modelOptions as any).options.some((o: {value: string}) => o.value === 'test-model'),
			);

			// So what is saved never pairs the new provider with the old one's model.
			// (A session with no messages is not written, so give it one.)
			session.messages = [{role: 'user', content: 'Hello there.'}];
			await agent['saveAcpSessionToDisk'](session);
			const saved = await sessionManager.loadSession(created.sessionId);
			t.is(saved?.provider, 'no-models-provider');
			t.not(saved?.model, 'test-model');
			await agent.deleteSession({sessionId: created.sessionId});
		},
		[
			{
				name: 'no-models-provider',
				baseUrl: 'http://localhost:1/v1',
				models: [],
			},
		],
	);
});

test.serial('AcpAgent.prompt - each session saves its own provider and model', async t => {
	await withProviders(async () => {
		const {agent} = createAgent();
		await sessionManager.initialize();
		const a = await agent.newSession({cwd: testConfigDir});
		const b = await agent.newSession({cwd: testConfigDir});
		await agent.setSessionConfigOption({
			sessionId: a.sessionId,
			configId: 'provider',
			value: 'second-provider',
		});
		// A now has a real client for a provider that is not running.
		agent['sessions'].get(a.sessionId)!.client!.chat = (async () => ({
			choices: [{message: {content: 'ok'}}],
		})) as any;
		for (const id of [a.sessionId, b.sessionId]) {
			await agent.prompt({
				sessionId: id,
				prompt: [{type: 'text', text: 'Hello there!'}],
			}).catch(() => {});
		}

		const savedA = await sessionManager.readSession(a.sessionId);
		const savedB = await sessionManager.readSession(b.sessionId);
		t.is(savedA?.provider, 'second-provider');
		t.is(savedA?.model, 'second-model');
		t.is(savedB?.provider, 'test-provider');
		t.is(savedB?.model, 'test-model');
	});
});

test.serial('AcpAgent - resume and load restore the model a session was saved with', async t => {
	await withProviders(async () => {
		await sessionManager.initialize();
		const saved = await sessionManager.createSession({
			title: 'Saved',
			messageCount: 1,
			provider: 'second-provider',
			model: 'other-model',
			workingDirectory: testConfigDir,
			messages: [{role: 'user', content: 'hi'}],
		});

		const resumeAgent = createAgent().agent;
		const resumed = await resumeAgent.resumeSession({
			sessionId: saved.id,
			cwd: testConfigDir,
		});
		t.is(optionValue(resumed.configOptions, 'provider'), 'second-provider');
		t.is(optionValue(resumed.configOptions, 'model'), 'other-model');
		t.is(resumed._meta?.['nanocoder/modelFallback'], undefined);
		// The process default for new sessions is not moved by a restore.
		t.is(resumeAgent['initContext'].model, 'test-model');

		const loadAgent = createAgent().agent;
		const loaded = await loadAgent.loadSession({
			sessionId: saved.id,
			cwd: testConfigDir,
			mcpServers: [],
		});
		t.is(optionValue(loaded.configOptions, 'provider'), 'second-provider');
		t.is(optionValue(loaded.configOptions, 'model'), 'other-model');
		t.is(
			loadAgent['sessions'].get(saved.id)?.client?.getCurrentModel(),
			'other-model',
		);
	});
});

test.serial('AcpAgent.resumeSession - falls back to the default when the saved model or provider is gone, and says so', async t => {
	await withProviders(async () => {
		await sessionManager.initialize();
		for (const [provider, model] of [
			['test-provider', 'gone-model'],
			['removed-provider', 'test-model'],
		]) {
			const saved = await sessionManager.createSession({
				title: 'Saved',
				messageCount: 1,
				provider,
				model,
				workingDirectory: '/tmp',
				messages: [{role: 'user', content: 'hi'}],
			});
			const {agent} = createAgent();
			const resumed = await agent.resumeSession({
				sessionId: saved.id,
				cwd: testConfigDir,
			});

			t.is(optionValue(resumed.configOptions, 'provider'), 'test-provider');
			t.is(optionValue(resumed.configOptions, 'model'), 'test-model');
			t.deepEqual(resumed._meta?.['nanocoder/modelFallback'], {provider, model});
		}
	});
});

test.serial('AcpAgent - a session with no provider or model of its own saves its client\'s, never a made-up default', async t => {
	const context = createMockInitContext();
	context.provider = '';
	context.model = '';
	const agent = new AcpAgent(context, createMockConn());
	const {sessionId} = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({sessionId, prompt: [{type: 'text', text: 'hi'}]});

	const saved = await sessionManager.loadSession(sessionId);
	t.is(saved?.provider, 'test-provider');
	t.is(saved?.model, 'test-model');
	await agent.deleteSession({sessionId});
});

test.serial('AcpAgent.resumeSession - a session saved with no model restores nothing and reports no fallback', async t => {
	const {agent} = createAgent();
	await sessionManager.initialize();
	const saved = await sessionManager.createSession({
		title: 'Saved',
		messageCount: 1,
		provider: '',
		model: '',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	const resumed = await agent.resumeSession({sessionId: saved.id, cwd: '/tmp'});
	t.is(resumed._meta?.['nanocoder/modelFallback'], undefined);
	t.is(optionValue(resumed.configOptions, 'provider'), 'test-provider');
	await agent.deleteSession({sessionId: saved.id});
});

test.serial('AcpAgent.resumeSession - a session saved on the default model needs no client of its own', async t => {
	const {agent} = createAgent();
	await sessionManager.initialize();
	const saved = await sessionManager.createSession({
		title: 'Saved',
		messageCount: 1,
		provider: 'test-provider',
		model: 'test-model',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	const resumed = await agent.resumeSession({sessionId: saved.id, cwd: '/tmp'});

	t.is(agent['sessions'].get(saved.id)?.client, agent['initContext'].client);
	t.is(resumed._meta?.['nanocoder/modelFallback'], undefined);
});

// ============================================================================
// prompt()
// ============================================================================

test('AcpAgent.prompt - throws on unknown session', async t => {
	const {agent} = createAgent();
	await t.throwsAsync(
		agent.prompt({sessionId: 'nonexistent', prompt: [{type: 'text', text: 'hello'}]}),
		{message: 'Session not found: nonexistent'},
	);
});

test('AcpAgent.prompt - propagates API errors cleanly', async t => {
	const {agent} = createAgent();
	
	// Mock the client to throw an API error
	agent['initContext'].client.chat = async () => {
		throw new Error('RequestError: Internal error (500)');
	};
	
	const created = await agent.newSession({cwd: '/tmp'});
	const session = agent['sessions'].get(created.sessionId);
	
	await t.throwsAsync(
		() => agent.prompt({sessionId: created.sessionId, prompt: [{type: 'text', text: 'crash please'}]}),
		{message: /RequestError/}
	);
	
	// Ensure turnActive is reset even on error
	t.false(session.turnActive);

	const notice = session.messages[session.messages.length - 1];
	t.is(notice.role, 'assistant');
	t.true(notice.displayOnly, 'the error notice must never reach the model');
});

test('AcpAgent.prompt - an error on a later round-trip keeps the earlier ones, on disk too', async t => {
	const {agent} = createAgent();
	let calls = 0;
	agent['initContext'].client.chat = async () => {
		calls++;
		if (calls === 1) {
			return {
				choices: [
					{
						message: {
							content: 'looking',
							tool_calls: [
								{id: 'call-1', function: {name: 'lookup', arguments: {}}},
							],
						},
					},
				],
			};
		}
		throw new Error('RequestError: Internal error (500)');
	};

	const created = await agent.newSession({cwd: '/tmp'});
	await t.throwsAsync(
		() =>
			agent.prompt({
				sessionId: created.sessionId,
				prompt: [{type: 'text', text: 'go'}],
			}),
		{message: /RequestError/},
	);

	const expected = ['user', 'assistant', 'tool', 'assistant'];
	const live = agent['sessions'].get(created.sessionId)!.messages;
	t.deepEqual(
		live.map((m: Message) => m.role),
		expected,
	);
	t.is(live[1].tool_calls?.[0]?.id, 'call-1');
	t.true(live[3].displayOnly);
	const saved = await sessionManager.loadSession(created.sessionId);
	t.deepEqual(
		saved?.messages.map(m => m.role),
		expected,
	);
});

test('AcpAgent.prompt - resolves cleanly on user cancellation instead of throwing', async t => {
	const {agent, conn} = createAgent();

	const updates: any[] = [];
	conn.sessionUpdate = async (u: any) => {
		updates.push(u);
	};

	const session = await agent.newSession({cwd: '/tmp'});
	// Cancelled while the tool card is being sent, and the write fails with
	// an error that says nothing about cancelling.
	agent['initContext'].client.chat = async () => ({
		choices: [
			{
				message: {
					content: '',
					tool_calls: [
						{id: 'call-1', function: {name: 'lookup', arguments: {}}},
					],
				},
			},
		],
	});
	agent['initContext'].toolManager.hasTool = () => true;
	agent['initContext'].toolManager.getAvailableToolNames = () => ['lookup'];
	agent['initContext'].toolManager.getOfferedToolNames = () => ['lookup'];
	conn.sessionUpdate = async (u: any) => {
		if (u.update?.sessionUpdate === 'tool_call') {
			await agent.cancel({sessionId: session.sessionId});
			throw new Error('write EPIPE');
		}
		updates.push(u);
	};

	const result = await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'stop please'}],
	});

	t.is(result.stopReason, 'cancelled');
	// The early return still has to run the finally block, same as the throwing path.
	t.false(agent['sessions'].get(session.sessionId)!.turnActive);
	t.true(
		updates.some(
			u =>
				u.update?.sessionUpdate === 'agent_message_chunk' &&
				u.update?.content?.text?.includes('Cancelled by user'),
		),
	);

	const persisted = agent['sessions'].get(session.sessionId)!.messages;
	const notice = persisted[persisted.length - 1];
	t.is(notice.role, 'assistant');
	t.true(notice.displayOnly, 'the cancel notice must never reach the model');
});

const promptCustomCommandWithFile = async (
	content: string,
	parameters?: string[],
): Promise<string> => {
	const {agent} = createAgent();
	agent['initContext'].customCommandLoader = {
		getAllCommands: () => [],
		getCommand: (name: string) =>
			name === 'review'
				? {
						name: 'review',
						fullName: 'review',
						path: '/tmp/review.md',
						content,
						metadata: parameters ? {parameters} : {},
					}
				: undefined,
	} as any;
	let sent = '';
	agent['initContext'].client.chat = async (messages: any[]) => {
		sent = String(messages.findLast(m => m.role === 'user')?.content ?? '');
		return {choices: [{message: {content: 'ok'}}]};
	};
	const session = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [
			{type: 'text', text: '/review'},
			{
				type: 'resource',
				resource: {uri: 'src/auth.ts', text: 'export const auth = 1;'},
			},
		],
	});
	return sent;
};

test('AcpAgent.prompt - custom command keeps an attached file after the body', async t => {
	const sent = await promptCustomCommandWithFile('Review the code.');
	t.true(sent.includes('Review the code.'));
	t.true(sent.includes('export const auth = 1;'));
	t.true(sent.indexOf('Review the code.') < sent.indexOf('Contents of'));
});

test('AcpAgent.prompt - an attached file does not fill a custom command parameter', async t => {
	const sent = await promptCustomCommandWithFile('Review {{target}}.', [
		'target=HEAD',
	]);
	t.true(sent.includes('Review HEAD.'));
	t.true(sent.includes('export const auth = 1;'));
});

test('AcpAgent.prompt - serializes overlapping prompts instead of throwing', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});

	let releaseFirst!: () => void;
	const firstGate = new Promise<void>(resolve => {
		releaseFirst = resolve;
	});
	let firstEntered!: () => void;
	const firstEnteredAtChat = new Promise<void>(resolve => {
		firstEntered = resolve;
	});
	let started = 0;

	agent['initContext'].client.chat = async () => {
		started += 1;
		if (started === 1) {
			firstEntered();
			await firstGate;
		}
		return {choices: [{message: {content: `response-${started}`}}]};
	};

	const first = agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'first'}],
	});
	const second = agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'second'}],
	});

	await firstEnteredAtChat;
	// Drain multiple microtask cycles. A regression where the second waiter
	// wakes up before the first turn's `releaseTurn()` would start the second
	// chat call here; we want started to stay at 1 until release First().
	for (let i = 0; i < 5; i++) {
		await Promise.resolve();
	}
	t.is(
		started,
		1,
		'A follow-up submitted mid-turn must wait, not throw RequestError: Internal error',
	);

	releaseFirst();
	await Promise.all([first, second]);
	t.is(started, 2);
	t.false(agent['sessions'].get(session.sessionId)!.turnActive);
});

test('AcpAgent.prompt - returns response for valid session', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});
	const result = await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'Hello!'}],
	});
	t.truthy(result.stopReason);
});

test('AcpAgent.prompt - routes text and images through to the conversation', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [
			{type: 'text', text: 'Analyze this image'},
			{type: 'image', data: 'base64data', mimeType: 'image/png'} as any,
		],
	});
	const internalSession = (agent as any)['sessions'].get(session.sessionId);
	const userMessage = internalSession.messages.find((m: any) => m.role === 'user');
	t.truthy(userMessage);
	t.is(stripTurnContext(userMessage?.content), 'Analyze this image');
	t.deepEqual(userMessage?.images, [
		{data: 'base64data', mediaType: 'image/png', source: 'acp'},
	]);
	t.false(Array.isArray(userMessage?.content));
});

// ============================================================================
// prompt() - built-in slash commands
// ============================================================================

const VSCODE_CLIENT = {name: 'Nanocoder VS Code Extension', version: '1.0.0'};

/** The reply to `text`, from an agent whose client identified as `clientInfo`. */
const promptForBuiltinReply = async (
	text: string,
	clientInfo?: {name: string; version: string} | null,
): Promise<string> => {
	const conn = createMockConn();
	const replies: string[] = [];
	conn.sessionUpdate = async (u: any) => {
		if (u.update?.sessionUpdate === 'agent_message_chunk') {
			replies.push(u.update.content.text);
		}
	};
	const agent = new AcpAgent(createMockInitContext(), conn);
	await agent.initialize({protocolVersion: 1, clientInfo});
	const session = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text}],
	});
	return replies.join('\n');
};

// The wording the VS Code extension is sent, word for word.
const VSCODE_REPLIES: Record<string, string> = {
	'/help': [
		'**Available slash commands in VS Code GUI:**',
		'- `/clear` — Clear the current conversation',
		'- `/copy` — Copy the last assistant response',
		'- `/copy code` — Copy the last code block from the last response',
		'- `/help` — Show this help message',
		'**Not available in VS Code GUI** (CLI-only):',
		'- `/init`, `/theme`, `/context-max`, `/compact`, `/usage`, and other interactive commands',
	].join('\n'),
	'/copy':
		'`/copy` is handled by the chat view. Type it in the Nanocoder chat input (or press Ctrl+Alt+Shift+C / Cmd+Alt+Shift+C for the last code block).',
	'/model':
		"Use the model picker on the chat input's bottom row to switch models.",
	'/provider':
		'Use the Provider selector in the Configuration popover (the sliders button next to the model picker) to switch providers.',
	'/settings':
		'Use the Settings tab in the Nanocoder sidebar (the gear icon in the view title bar, or `Nanocoder: Settings` in the Command Palette).',
	'/init':
		'The `/init` command is only available in the interactive CLI (`nanocoder` in a terminal). It is not supported in the VS Code GUI.',
	'/usage':
		'The `/usage` command is only available in the interactive CLI (`nanocoder` in a terminal). It is not supported in the VS Code GUI.',
};

test('AcpAgent.prompt - the VS Code extension gets the built-in replies unchanged', async t => {
	for (const [command, expected] of Object.entries(VSCODE_REPLIES)) {
		t.is(await promptForBuiltinReply(command, VSCODE_CLIENT), expected, command);
	}
});

test('AcpAgent.prompt - /copy code is not treated as unrecognized', async t => {
	for (const clientInfo of [VSCODE_CLIENT, undefined]) {
		const reply = await promptForBuiltinReply('/copy code', clientInfo);
		t.false(reply.includes('Unrecognized slash command'));
	}
});

test('AcpAgent.prompt - any other client, or none, gets neutral built-in replies', async t => {
	const neutral: Record<string, string> = {
		'/copy': "`/copy` isn't available in this client.",
		'/model': "Use your client's model selector.",
		'/provider': "Use your client's provider selector.",
		'/settings': "Use your client's settings.",
		'/init':
			'The `/init` command is only available in the interactive Nanocoder CLI (`nanocoder` in a terminal).',
		'/theme':
			'The `/theme` command is only available in the interactive Nanocoder CLI (`nanocoder` in a terminal).',
		'/compact':
			'The `/compact` command is only available in the interactive Nanocoder CLI (`nanocoder` in a terminal).',
		'/context-max':
			'The `/context-max` command is only available in the interactive Nanocoder CLI (`nanocoder` in a terminal).',
		'/usage':
			'The `/usage` command is only available in the interactive Nanocoder CLI (`nanocoder` in a terminal).',
	};
	const clients = [
		{name: 'zed', version: '1.0.0'},
		{name: 'Nanocoder Desktop', version: '0.1.0'},
		undefined,
		null,
	];

	for (const clientInfo of clients) {
		const label = JSON.stringify(clientInfo);
		for (const [command, expected] of Object.entries(neutral)) {
			t.is(await promptForBuiltinReply(command, clientInfo), expected, `${command} ${label}`);
		}
		const help = await promptForBuiltinReply('/help', clientInfo);
		t.true(help.startsWith('**Available slash commands:**'), label);
		t.true(help.includes('`/clear`') && help.includes('`/help`'), label);
		t.true(help.includes('`/init`, `/theme`, `/context-max`, `/compact`, `/usage`'), label);
		// `/copy` is listed only where something handles it.
		t.false(help.includes('/copy'), label);
	}
});

test('AcpAgent.prompt - no neutral reply mentions VS Code, the sidebar or the chat header', async t => {
	for (const command of [...Object.keys(VSCODE_REPLIES), '/theme', '/compact', '/context-max']) {
		const reply = await promptForBuiltinReply(command, {name: 'zed', version: '1'});
		t.notRegex(reply, /VS Code|sidebar|chat header|chat view|Ctrl\+Alt/i, command);
	}
});

test('AcpAgent.prompt - /clear and an unknown command read the same for every client', async t => {
	for (const command of ['/clear', '/definitelynotacommand']) {
		const vsCode = await promptForBuiltinReply(command, VSCODE_CLIENT);
		t.is(await promptForBuiltinReply(command, {name: 'zed', version: '1'}), vsCode);
		t.is(await promptForBuiltinReply(command), vsCode);
	}
});

test('AcpAgent.prompt - custom commands are listed in /help for every client', async t => {
	const context = createMockInitContext();
	context.customCommandLoader = {
		getCommand: () => undefined,
		getAllCommands: () => [
			{fullName: 'review', metadata: {description: 'Review the diff'}},
		],
	} as any;
	for (const clientInfo of [VSCODE_CLIENT, undefined]) {
		const conn = createMockConn();
		const replies: string[] = [];
		conn.sessionUpdate = async (u: any) => {
			if (u.update?.sessionUpdate === 'agent_message_chunk') {
				replies.push(u.update.content.text);
			}
		};
		const agent = new AcpAgent(context, conn);
		await agent.initialize({protocolVersion: 1, clientInfo});
		const session = await agent.newSession({cwd: '/tmp'});
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: '/help'}],
		});
		t.true(
			replies.join('\n').endsWith('**Your custom commands:**\n- `/review` — Review the diff'),
		);
	}
});

test('AcpAgent.prompt - a built-in command exchange stays out of model context', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: '/help'}],
	});

	const messages = agent['sessions'].get(session.sessionId)!.messages;
	t.is(messages.length, 2);
	t.true(messages.every(m => m.displayOnly));
	t.deepEqual(convertToModelMessages(messages), []);
});

test.serial(
	'AcpAgent.prompt - built-in replies persist with sessions but do not create one alone',
	async t => {
		const {agent} = createAgent();
		await sessionManager.initialize();
		const commandOnlySession = await agent.newSession({cwd: '/tmp'});

		await agent.prompt({
			sessionId: commandOnlySession.sessionId,
			prompt: [{type: 'text', text: '/help'}],
		});
		t.falsy(await sessionManager.readSession(commandOnlySession.sessionId));

		const session = await agent.newSession({cwd: '/tmp'});
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'real prompt'}],
		});
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: '/help'}],
		});

		const persisted = await sessionManager.readSession(session.sessionId);
		t.truthy(persisted);
		t.true(
			persisted!.messages.some(m => m.displayOnly),
			'display-only built-in replies must remain in session history',
		);
	},
);

test('AcpAgent.prompt - a genuinely unknown command still reports unrecognized', async t => {
	const reply = await promptForBuiltinReply('/definitelynotacommand');
	t.true(reply.includes('Unrecognized slash command'));
});

// ============================================================================
// cancel()
// ============================================================================

test('AcpAgent.cancel - does not throw on unknown session', async t => {
	const {agent} = createAgent();
	await t.notThrowsAsync(agent.cancel({sessionId: 'nonexistent'}));
});

test('AcpAgent.cancel - aborts session for known session', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});

	// Session should not be aborted initially
	await agent.cancel({sessionId: session.sessionId});
	// After cancel, the agent should have called session.cancel()
	// We can't directly check the session's abortController since it's internal,
	// but we verify no error was thrown
	t.pass();
});

test('AcpAgent.cancel - stops a turn cancelled before the loop reads the signal', async t => {
	const context = createMockInitContext();
	let chatCalls = 0;
	(context.client as any).chat = async () => {
		chatCalls++;
		return {choices: [{message: {content: 'Test response'}}]};
	};
	const agent = new AcpAgent(context, createMockConn());
	const session = await agent.newSession({cwd: '/tmp'});

	const turn = agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'hi'}],
	});
	await agent.cancel({sessionId: session.sessionId});

	t.is((await turn).stopReason, 'cancelled');
	t.is(chatCalls, 0);
});

test('AcpAgent.prompt - a cancelled turn does not block the next prompt', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});

	const cancelled = agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'first'}],
	});
	await agent.cancel({sessionId: session.sessionId});
	t.is((await cancelled).stopReason, 'cancelled');

	const next = await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'second'}],
	});
	t.is(next.stopReason, 'end_turn');
});

// ============================================================================
// closeSession()
// ============================================================================

test('AcpAgent.closeSession - does not throw on unknown session', async t => {
	const {agent} = createAgent();
	t.deepEqual(await agent.closeSession({sessionId: 'nonexistent'}), {});
});

test('AcpAgent.closeSession - frees the session from memory', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});

	await agent.closeSession({sessionId: session.sessionId});

	await t.throwsAsync(
		agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'hi'}],
		}),
		{message: `Session not found: ${session.sessionId}`},
	);
});

test('AcpAgent.closeSession - keeps the session on disk for a later resume', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});
	// An empty session is never written to disk, so give it one turn first.
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'first'}],
	});

	await agent.closeSession({sessionId: session.sessionId});

	await t.notThrowsAsync(
		agent.resumeSession({sessionId: session.sessionId, cwd: '/tmp'}),
	);
	const next = await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'hi'}],
	});
	t.is(next.stopReason, 'end_turn');
});

test('AcpAgent.closeSession - a prompt queued behind the closed turn never starts', async t => {
	const context = createMockInitContext();
	let chatCalls = 0;
	let releaseChat!: () => void;
	const chatGate = new Promise<void>(resolve => {
		releaseChat = resolve;
	});
	(context.client as any).chat = async () => {
		chatCalls++;
		await chatGate;
		return {choices: [{message: {content: 'Test response'}}]};
	};
	const agent = new AcpAgent(context, createMockConn());
	const session = await agent.newSession({cwd: '/tmp'});

	const first = agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'first'}],
	});
	const queued = agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'second'}],
	});
	// Let the first turn reach the model before closing.
	while (chatCalls === 0) {
		await new Promise(resolve => setImmediate(resolve));
	}

	const closing = agent.closeSession({sessionId: session.sessionId});
	releaseChat();
	await closing;
	await first.catch(() => {});

	t.is((await queued).stopReason, 'cancelled');
	t.is(chatCalls, 1);
});

test('AcpAgent.closeSession - releases the timeline lock only after the cancelled turn ends', async t => {
	const context = createMockInitContext();
	let chatCalls = 0;
	let releaseChat!: () => void;
	const chatGate = new Promise<void>(resolve => {
		releaseChat = resolve;
	});
	(context.client as any).chat = async () => {
		chatCalls++;
		await chatGate;
		return {choices: [{message: {content: 'Test response'}}]};
	};
	const agent = new AcpAgent(context, createMockConn());
	const session = await agent.newSession({cwd: '/tmp'});
	const acpSession = (agent as any).sessions.get(session.sessionId);
	let disposed = false;
	const originalDispose = acpSession.timeline.dispose.bind(acpSession.timeline);
	acpSession.timeline.dispose = async () => {
		disposed = true;
		await originalDispose();
	};

	const first = agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'first'}],
	});
	while (chatCalls === 0) {
		await new Promise(resolve => setImmediate(resolve));
	}

	let closed = false;
	const closing = agent
		.closeSession({sessionId: session.sessionId})
		.then(() => {
			closed = true;
		});
	for (let i = 0; i < 10; i++) {
		await new Promise(resolve => setImmediate(resolve));
	}
	t.false(disposed, 'timeline lock is held while the turn is still running');
	t.false(closed);

	releaseChat();
	await first.catch(() => {});
	await closing;
	t.true(disposed);
	t.false(acpSession.turnActive);
});

const startGatedTurn = async () => {
	const context = createMockInitContext();
	let chatCalls = 0;
	let releaseChat!: () => void;
	const chatGate = new Promise<void>(resolve => {
		releaseChat = resolve;
	});
	(context.client as any).chat = async () => {
		chatCalls++;
		// The first turn completes, so the session is on disk.
		if (chatCalls > 1) await chatGate;
		return {choices: [{message: {content: 'Test response'}}]};
	};
	const agent = new AcpAgent(context, createMockConn());
	const session = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'first'}],
	});
	const live = (agent as any).sessions.get(session.sessionId);
	const turn = agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'second'}],
	});
	while (chatCalls === 1) {
		await new Promise(resolve => setImmediate(resolve));
	}
	return {agent, sessionId: session.sessionId, live, turn, releaseChat};
};

test.serial('AcpAgent.deleteSession - a delete during a turn is not undone by the turn saving', async t => {
	const {agent, sessionId, live, turn, releaseChat} = await startGatedTurn();

	const deleting = agent.deleteSession({sessionId});
	for (let i = 0; i < 200 && !live.closed; i++) {
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	t.true(live.closed, 'the running turn is told to stop');
	releaseChat();
	await turn.catch(() => {});
	await deleting;

	t.is(await sessionManager.loadSession(sessionId), null);
	t.false((agent as any).sessions.has(sessionId));
});

test.serial('AcpAgent.resumeSession - a resume during a turn leaves one live session for the id', async t => {
	const {agent, sessionId, live, turn, releaseChat} = await startGatedTurn();

	const resuming = agent.resumeSession({sessionId, cwd: '/tmp'});
	// Reading the session from disk comes first, so give it real time.
	for (let i = 0; i < 200 && !live.closed; i++) {
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	t.true(live.closed, 'the old copy is retired, not left running');
	t.true(live.turnActive, 'and the resume waits for its turn to end');
	releaseChat();
	await turn.catch(() => {});
	await resuming;

	const resumed = (agent as any).sessions.get(sessionId);
	t.not(resumed, live);
	t.false(live.turnActive);
	// The old turn's last save is what the resumed copy starts from.
	t.deepEqual(
		resumed.messages.map((m: Message) => m.content),
		live.messages.map((m: Message) => m.content),
	);
	t.true(
		resumed.messages.some(
			(m: Message) => stripTurnContext(m.content) === 'second',
		),
	);
	await agent.deleteSession({sessionId});
});

test('AcpAgent.closeSession - clears the session read stubs', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});
	const scope = `acp:${session.sessionId}`;
	const file = join(tmpdir(), 'acp-close-stub.txt');
	const stats = {mtimeMs: 1, size: 1};
	runWithReadContentScope(scope, () => rememberReadContent(file, stats, 1));
	t.truthy(runWithReadContentScope(scope, () => matchReadContent(file, stats)));

	await agent.closeSession({sessionId: session.sessionId});

	t.is(
		runWithReadContentScope(scope, () => matchReadContent(file, stats)),
		undefined,
	);
});

// ============================================================================
// setSessionMode()
// ============================================================================

test('AcpAgent.setSessionMode - throws on unknown session', async t => {
	const {agent} = createAgent();
	await t.throwsAsync(
		agent.setSessionMode({sessionId: 'nonexistent', modeId: 'yolo'}),
		{message: 'Session not found: nonexistent'},
	);
});

test('AcpAgent.setSessionMode - updates mode for valid session', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});

	const result = await agent.setSessionMode({
		sessionId: session.sessionId,
		modeId: 'yolo',
	});

	t.deepEqual(result, {});
});

// ============================================================================
// authenticate()
// ============================================================================

test('AcpAgent.authenticate - returns empty response', async t => {
	const {agent} = createAgent();
	const result = await agent.authenticate({} as any);
	t.deepEqual(result, {});
});

// ============================================================================
// extMethod()
// ============================================================================

test.serial(
	'AcpAgent.extMethod - renameSession renames an existing session',
	async t => {
		const {agent} = createAgent();
		await sessionManager.initialize();
		const session = await sessionManager.createSession({
			title: 'Original title',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		const result = await agent.extMethod('renameSession', {
			sessionId: session.id,
			title: 'Renamed',
		});
		t.deepEqual(result, {title: 'Renamed'});

		const loaded = await sessionManager.readSession(session.id);
		t.is(loaded!.title, 'Renamed');
		t.is(loaded!.titleManuallySet, true);
	},
);

test.serial(
	'AcpAgent.extMethod - models/list answers without opening a session',
	async t => {
		await withProviders(async () => {
			const {agent} = createAgent();
			const before = (await sessionManager.listSessions()).length;
			const result = (await agent.extMethod('_nanocoder/models/list', {
				cwd: testConfigDir,
			})) as any;
			t.is(result.provider, 'test-provider');
			t.is(result.model, 'test-model');
			t.deepEqual(result.providers, ['test-provider', 'second-provider']);
			t.deepEqual(result.models, ['test-model', 'other-model']);
			t.is((await sessionManager.listSessions()).length, before);
			t.is(mockCurrentModel, 'test-model');
		});
	},
);

test.serial(
	'AcpAgent.extMethod - models/list for another provider leaves the current one alone',
	async t => {
		await withProviders(async () => {
			const {agent} = createAgent();
			const error = await t.throwsAsync(
				agent.extMethod('_nanocoder/models/list', {
					cwd: testConfigDir,
					provider: 'no-such-provider',
				}),
			);
			t.regex(error?.message ?? '', /Unknown provider/);
			const next = await agent.newSession({cwd: testConfigDir});
			t.is(optionValue(next.configOptions, 'provider'), 'test-provider');
		});
	},
);

test('AcpAgent.extMethod - models/list needs an absolute cwd', async t => {
	const {agent} = createAgent();
	for (const params of [{}, {cwd: 'relative/dir'}, {cwd: 3}]) {
		await t.throwsAsync(agent.extMethod('_nanocoder/models/list', params));
	}
});

test.serial(
	'AcpAgent.newSession - starts on the provider and model the client asked for',
	async t => {
		await withProviders(async () => {
			const {agent} = createAgent();
			const options = agent['buildConfigOptions'].bind(agent);
			const selections: string[] = [];
			agent['buildConfigOptions'] = session => {
				selections.push(session.model);
				return options(session);
			};
			const created = await agent.newSession({
				cwd: testConfigDir,
				_meta: {
					'nanocoder/startWith': {
						provider: 'second-provider',
						model: 'other-model',
					},
				},
			});
			t.is(optionValue(created.configOptions, 'provider'), 'second-provider');
			t.deepEqual(selections, ['other-model']);
			t.is(optionValue(created.configOptions, 'model'), 'other-model');
		});
	},
);

test.serial(
	'AcpAgent.newSession - a starting choice it cannot use is skipped, not an error',
	async t => {
		await withProviders(async () => {
			const {agent} = createAgent();
			const created = await agent.newSession({
				cwd: testConfigDir,
				_meta: {
					'nanocoder/startWith': {provider: 'nope', model: 'also-nope'},
				},
			});
			t.is(optionValue(created.configOptions, 'provider'), 'test-provider');
			t.is(optionValue(created.configOptions, 'model'), 'test-model');
		});
	},
);

test('AcpAgent.extMethod - an unknown method is "Method not found"', async t => {
	const {agent} = createAgent();
	for (const method of ['bogus', '_nanocoder/bogus', '_other/renameSession']) {
		const error = await t.throwsAsync(agent.extMethod(method, {}));
		t.is((error as {code?: number}).code, -32601, method);
		t.regex(error?.message ?? '', /Method not found/);
	}
});

test('AcpAgent.extMethod - answers on the prefixed name and on the bare alias', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});
	try {
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'hello'}],
		});
		for (const name of ['timeline/list', 'retryTurn', 'renameSession']) {
			const params =
				name === 'renameSession'
					? {sessionId: session.sessionId, title: 'Same title'}
					: {sessionId: session.sessionId};
			const prefixed = await agent.extMethod(`_nanocoder/${name}`, params);
			const bare = await agent.extMethod(name, params);
			t.deepEqual(prefixed, bare, name);
		}
		// The same input errors identically under both names.
		await t.throwsAsync(
			agent.extMethod('_nanocoder/timeline/revert', {sessionId: 1}),
			{message: 'timeline/revert requires string sessionId and checkpointId'},
		);
		await t.throwsAsync(
			agent.extMethod('timeline/revert', {sessionId: 1}),
			{message: 'timeline/revert requires string sessionId and checkpointId'},
		);
	} finally {
		await agent.deleteSession({sessionId: session.sessionId});
	}
});

// Serial: it patches the process-wide logger, and every bare-name call in the
// other tests would land in the patch window as a stray notice.
test.serial('AcpAgent.extMethod - a bare name logs one deprecation notice, a prefixed name none', async t => {
	const {agent} = createAgent();
	const logger = getLogger();
	const original = logger.warn;
	const warnings: string[] = [];
	logger.warn = ((message: string) => {
		warnings.push(message);
	}) as typeof logger.warn;
	try {
		const params = {sessionId: 'nope'};
		await t.throwsAsync(agent.extMethod('_nanocoder/timeline/list', params));
		t.deepEqual(warnings, []);

		await t.throwsAsync(agent.extMethod('timeline/list', params));
		await t.throwsAsync(agent.extMethod('timeline/list', params));
		await t.throwsAsync(agent.extMethod('retryTurn', params));
		t.is(warnings.length, 2);
		t.regex(warnings[0], /"timeline\/list" is deprecated; use "_nanocoder\/timeline\/list"/);
		t.regex(warnings[1], /"retryTurn" is deprecated/);
	} finally {
		logger.warn = original;
	}
});

test('AcpAgent.extMethod - cancelSubagent cancels one run of the session and nothing else', async t => {
	const {agent} = createAgent();
	const session = await agent.newSession({cwd: '/tmp'});
	const other = await agent.newSession({cwd: '/tmp'});
	const cancelled: string[] = [];
	const forget = [
		registerSubagentRun('run-1', session.sessionId, () => cancelled.push('run-1')),
		registerSubagentRun('run-2', session.sessionId, () => cancelled.push('run-2')),
		registerSubagentRun('run-3', other.sessionId, () => cancelled.push('run-3')),
	];
	try {
		t.deepEqual(
			await agent.extMethod('_nanocoder/cancelSubagent', {
				sessionId: session.sessionId,
				childRunId: 'run-1',
			}),
			{cancelled: true},
		);
		// Another session's run, and a run that already ended, are not an error.
		t.deepEqual(
			await agent.extMethod('_nanocoder/cancelSubagent', {
				sessionId: session.sessionId,
				childRunId: 'run-3',
			}),
			{cancelled: false},
		);
		t.deepEqual(
			await agent.extMethod('_nanocoder/cancelSubagent', {
				sessionId: session.sessionId,
				childRunId: 'gone',
			}),
			{cancelled: false},
		);
		t.deepEqual(cancelled, ['run-1']);
	} finally {
		for (const stop of forget) stop();
		await agent.deleteSession({sessionId: session.sessionId});
		await agent.deleteSession({sessionId: other.sessionId});
	}
});

test('AcpAgent.extMethod - cancelSubagent validates its params, and methods added after the prefix have no bare alias', async t => {
	const {agent} = createAgent();
	await t.throwsAsync(
		agent.extMethod('_nanocoder/cancelSubagent', {sessionId: 'x'}),
		{message: 'cancelSubagent requires string sessionId and childRunId'},
	);
	await t.throwsAsync(
		agent.extMethod('_nanocoder/cancelSubagent', {
			sessionId: 'nope',
			childRunId: 'run',
		}),
		{message: 'Session not found: nope'},
	);
	// Added after the prefix, so there is no old client to keep working.
	for (const [method, params] of [
		['cancelSubagent', {sessionId: 'x', childRunId: 'y'}],
		['timeline/read', {sessionId: 'x', checkpointId: 'y', path: 'a.ts'}],
	] as const) {
		const error = await t.throwsAsync(agent.extMethod(method, params));
		t.is((error as {code?: number}).code, -32601, method);
	}
});

test('AcpAgent.initialize - advertises the extension methods, and each one is handled', async t => {
	const {agent} = createAgent();
	const {agentCapabilities} = await agent.initialize({protocolVersion: 1});
	const advertised = agentCapabilities?._meta?.nanocoder as {
		extMethods: string[];
		extNotifications: string[];
	};
	t.deepEqual(advertised.extNotifications, [
		'_nanocoder/sessionTitleChanged',
		'_nanocoder/subagent',
	]);
	t.true(advertised.extMethods.length > 0);
	for (const method of advertised.extMethods) {
		// Bad params fail inside the handler; an unsupported name would be -32601.
		const error = await t.throwsAsync(agent.extMethod(method, {}));
		t.not((error as {code?: number}).code, -32601, method);
	}
});

test('AcpAgent.extMethod - renameSession throws on non-string sessionId/title', async t => {
	const {agent} = createAgent();
	await t.throwsAsync(
		agent.extMethod('renameSession', {sessionId: 123, title: 'ok'}),
		{message: /requires string sessionId and title/},
	);
	await t.throwsAsync(
		agent.extMethod('renameSession', {sessionId: 'ok', title: undefined}),
		{message: /requires string sessionId and title/},
	);
});

test.serial(
	'AcpAgent.extMethod - renameSession throws for a session that does not exist on disk',
	async t => {
		const {agent} = createAgent();
		await t.throwsAsync(
			agent.extMethod('renameSession', {
				sessionId: '00000000-0000-0000-0000-000000000000',
				title: 'Renamed',
			}),
			{message: /Session not found on disk/},
		);
	},
);

test.serial(
	'AcpAgent - a renamed session keeps titleManuallySet across later prompts',
	async t => {
		// saveAcpSessionToDisk() rebuilds the Session field-by-field, so anything
		// it forgets to carry over is silently dropped from disk. Losing the flag
		// here doesn't show up in the ACP client — its own guard keeps the title —
		// but the CLI's autosave then sees an unflagged session and overwrites the
		// user's rename with an auto-derived one the next time they resume it.
		const {agent} = createAgent();
		await sessionManager.initialize();

		const session = await agent.newSession({cwd: '/tmp'});
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'Hello!'}],
		});

		await agent.extMethod('renameSession', {
			sessionId: session.sessionId,
			title: 'Kept title',
		});

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'Follow-up message'}],
		});

		const persisted = await sessionManager.readSession(session.sessionId);
		t.is(persisted!.title, 'Kept title');
		t.is(
			persisted!.titleManuallySet,
			true,
			'the flag must survive, not just the title',
		);
	},
);

test.serial(
	'AcpAgent - a save over an unreadable session file keeps the pin, createdAt and title from the index',
	async t => {
		const {agent} = createAgent();
		await sessionManager.initialize();

		const session = await agent.newSession({cwd: '/tmp'});
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'Hello!'}],
		});
		await agent.extMethod('renameSession', {
			sessionId: session.sessionId,
			title: 'Kept title',
		});
		await agent.extMethod('_nanocoder/pinSession', {
			sessionId: session.sessionId,
			pinned: true,
		});
		const {createdAt} = (await sessionManager.listSessions()).find(
			s => s.id === session.sessionId,
		)!;

		writeFileSync(
			join(sessionManager['sessionsDir'], `${session.sessionId}.json`),
			'{"truncated":',
		);
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'Follow-up message'}],
		});

		const persisted = await sessionManager.readSession(session.sessionId);
		t.true(persisted!.pinned);
		t.is(persisted!.createdAt, createdAt);
		t.is(persisted!.title, 'Kept title');
		t.true(persisted!.titleManuallySet);
	},
);

test.serial(
	'AcpAgent.extMethod - pinSession marks a session, session/list reports it, and it survives prompts and renames',
	async t => {
		const {agent} = createAgent();
		await sessionManager.initialize();
		const session = await agent.newSession({cwd: '/tmp'});
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'Hello!'}],
		});
		const isPinned = async () =>
			(await agent.listSessions({})).sessions.find(
				s => s.sessionId === session.sessionId,
			)?._meta?.['nanocoder/pinned'];

		t.is(await isPinned(), false);
		t.deepEqual(
			await agent.extMethod('_nanocoder/pinSession', {
				sessionId: session.sessionId,
				pinned: true,
			}),
			{pinned: true},
		);
		t.is(await isPinned(), true);

		// ACP rebuilds the session field by field on every save.
		await agent.extMethod('renameSession', {
			sessionId: session.sessionId,
			title: 'Kept title',
		});
		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'Follow-up message'}],
		});
		t.is(await isPinned(), true);
		t.true((await sessionManager.readSession(session.sessionId))?.pinned);

		await agent.extMethod('_nanocoder/pinSession', {
			sessionId: session.sessionId,
			pinned: false,
		});
		t.is(await isPinned(), false);
	},
);

test.serial('AcpAgent.extMethod - pinSession rejects bad params and a session that is not on disk', async t => {
	const {agent} = createAgent();
	for (const params of [
		{sessionId: 1, pinned: true},
		{sessionId: 'x'},
		{sessionId: 'x', pinned: 'yes'},
	]) {
		await t.throwsAsync(agent.extMethod('_nanocoder/pinSession', params), {
			message: 'pinSession requires a string sessionId and a boolean pinned',
		});
	}
	await t.throwsAsync(
		agent.extMethod('_nanocoder/pinSession', {
			sessionId: '00000000-0000-4000-8000-000000000000',
			pinned: true,
		}),
		{message: /Session not found on disk/},
	);
});

test.serial('AcpAgent.deleteSession - removes a pinned session', async t => {
	const {agent} = createAgent();
	await sessionManager.initialize();
	const session = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'Hello!'}],
	});
	await agent.extMethod('_nanocoder/pinSession', {
		sessionId: session.sessionId,
		pinned: true,
	});

	await agent.deleteSession({sessionId: session.sessionId});

	t.is(await sessionManager.readSession(session.sessionId), null);
	t.false(
		(await agent.listSessions({})).sessions.some(
			s => s.sessionId === session.sessionId,
		),
	);
});

test.serial('AcpAgent.initialize - reports the effective retention settings', async t => {
	const {agent} = createAgent();
	const result = await agent.initialize({protocolVersion: 1});
	t.deepEqual(result._meta, {
		'nanocoder/retention': sessionManager.getRetention(),
	});
	t.deepEqual(sessionManager.getRetention(), {
		retentionDays: 30,
		maxSessions: 100,
	});
});

// ============================================================================
// background session titling
// ============================================================================

test('AcpAgent.prompt - a weak title waits for meaningful context', async t => {
	const {agent} = createAgent();

	let chatCalls = 0;
	agent['initContext'].client.chat = async () => {
		chatCalls++;
		// Calls 1 and 2 are conversation turns; call 3 is the titler.
		return chatCalls < 3
			? {choices: [{message: {content: 'Done.'}}]}
			: {choices: [{message: {content: 'Fix Login Redirect'}}]};
	};

	const session = await agent.newSession({cwd: '/tmp'});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'fix this'}],
	});

	await agent['pendingTitleGeneration'];
	const beforeContext = await sessionManager.readSession(session.sessionId);
	t.not(beforeContext?.titleGenerated, true);
	t.is(chatCalls, 1);

	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'summarize the README'}],
	});

	await agent['pendingTitleGeneration'];
	const titled = await sessionManager.readSession(session.sessionId);
	t.true(titled?.titleGenerated, 'expected a generated title to be persisted');
	t.is(titled?.title, 'Fix Login Redirect');
	// A generated title must never masquerade as a user rename.
	t.not(titled?.titleManuallySet, true);

	// A third turn must not re-title: titleGenerated short-circuits it.
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'and now this'}],
	});
	await agent['pendingTitleGeneration'];

	const after = await sessionManager.readSession(session.sessionId);
	t.is(after!.title, 'Fix Login Redirect');
	// Exactly one more chat call, the conversation turn, and no second titler.
	t.is(chatCalls, 4);
});

test('AcpAgent.prompt - a cancelled turn does not generate a title', async t => {
	const {agent} = createAgent();

	let chatCalls = 0;
	const session = await agent.newSession({cwd: '/tmp'});
	// What chat-handler.ts throws when the abort signal fires mid-stream.
	agent['initContext'].client.chat = async () => {
		chatCalls++;
		await agent.cancel({sessionId: session.sessionId});
		throw new Error('Operation was cancelled');
	};
	const result = await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'fix this'}],
	});
	await agent['pendingTitleGeneration'];
	t.is(result.stopReason, 'cancelled');

	// The cancel path early-returns from inside catch, which still runs the
	// finally. Reaching the finally must not be mistaken for a clean turn.
	t.is(chatCalls, 1);
	const stored = await sessionManager.readSession(session.sessionId);
	t.not(stored?.titleGenerated, true);
});

test('AcpAgent.prompt - an error that only says it was cancelled is still an error', async t => {
	const {agent} = createAgent();
	// Nobody cancelled: an internal abort (a timeout) surfaces with the same
	// wording, and the user should see it as the failure it is.
	agent['initContext'].client.chat = async () => {
		throw new Error('Operation was cancelled');
	};
	const session = await agent.newSession({cwd: '/tmp'});
	await t.throwsAsync(
		agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'fix this'}],
		}),
		{message: 'Operation was cancelled'},
	);
	const live = agent['sessions'].get(session.sessionId)!;
	t.is(live.messages.at(-1)?.outcome, 'failed');
});

test('AcpAgent.prompt - an errored turn does not generate a title', async t => {
	const {agent} = createAgent();

	let chatCalls = 0;
	agent['initContext'].client.chat = async () => {
		chatCalls++;
		throw new Error('RequestError: Internal error (500)');
	};

	const session = await agent.newSession({cwd: '/tmp'});
	await t.throwsAsync(
		agent.prompt({
			sessionId: session.sessionId,
			prompt: [{type: 'text', text: 'fix this'}],
		}),
	);
	await agent['pendingTitleGeneration'];

	t.is(chatCalls, 1);
	const stored = await sessionManager.readSession(session.sessionId);
	t.not(stored?.titleGenerated, true);
});
/** Throwaway workspace for the timeline tests, removed by the caller. */
const createTimelineWorkspace = (label: string): string => {
	const cwd = join(
		tmpdir(),
		`nanocoder-timeline-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(cwd, {recursive: true});
	return cwd;
};

test('AcpAgent.extMethod - timeline/list returns captured entries', async t => {
	const {agent} = createAgent();
	const cwd = createTimelineWorkspace('list');
	try {
		const created = await agent.newSession({cwd, mcpServers: []});
		const session = (agent as any).sessions.get(created.sessionId);
		await session.timeline.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', 'before']]),
		});

		const result = await agent.extMethod('timeline/list', {
			sessionId: created.sessionId,
		});
		t.is((result.entries as any[]).length, 1);
		t.is((result.entries as any[])[0].toolName, 'write_file');
	} finally {
		rmSync(cwd, {recursive: true, force: true});
	}
});

test('AcpAgent.extMethod - timeline/revert truncates messages and restores files', async t => {
	const {agent} = createAgent();
	const cwd = createTimelineWorkspace('revert');
	try {
		writeFileSync(join(cwd, 'a.ts'), 'before');

		const created = await agent.newSession({cwd, mcpServers: []});
		const session = (agent as any).sessions.get(created.sessionId);
		session.messages = [
			{role: 'user', content: 'edit a.ts'},
			{
				role: 'assistant',
				content: '',
				tool_calls: [{id: 'call-1', function: {name: 'write_file'}}],
			},
			{role: 'tool', content: 'wrote', name: 'write_file'},
		];
		const entry = await session.timeline.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', 'before']]),
		});
		writeFileSync(join(cwd, 'a.ts'), 'after');
		await session.timeline.recordAfter(entry.id);

		const result = await agent.extMethod('timeline/revert', {
			sessionId: created.sessionId,
			checkpointId: entry.id,
		});
		t.is((result.revertedTo as any).id, entry.id);
		t.is(readFileSync(join(cwd, 'a.ts'), 'utf-8'), 'before');
		t.is(session.messages.length, 2);
		t.is(session.messages[0].role, 'user');
		t.true(
			String(session.messages[1].content).includes('Reverted to before step 1'),
		);
		t.true(
			session.messages[1].displayOnly,
			'the revert notice must never reach the model',
		);
		t.deepEqual(
			convertToModelMessages(session.messages).map((m: {role: string}) => m.role),
			['user'],
		);
	} finally {
		rmSync(cwd, {recursive: true, force: true});
	}
});

test('AcpAgent.extMethod - timeline/revert reports files it could not restore', async t => {
	const {agent} = createAgent();
	const cwd = createTimelineWorkspace('revert-failed');
	try {
		// A directory at the target path makes the restore write fail.
		mkdirSync(join(cwd, 'a.ts'), {recursive: true});

		const created = await agent.newSession({cwd, mcpServers: []});
		const session = (agent as any).sessions.get(created.sessionId);
		session.messages = [
			{role: 'user', content: 'edit a.ts'},
			{
				role: 'assistant',
				content: '',
				tool_calls: [{id: 'call-1', function: {name: 'write_file'}}],
			},
			{role: 'tool', content: 'wrote', name: 'write_file'},
		];
		const entry = await session.timeline.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', 'before']]),
		});

		const result = await agent.extMethod('timeline/revert', {
			sessionId: created.sessionId,
			checkpointId: entry.id,
			overwriteChanged: true,
		});

		// A partial failure must reach the client, not be reported as a clean
		// revert just because the conversation was truncated.
		t.deepEqual(result.filesRestored, []);
		t.deepEqual(result.filesFailed, ['a.ts']);
	} finally {
		rmSync(cwd, {recursive: true, force: true});
	}
});

test('AcpAgent.extMethod - timeline/revert keeps a file the user changed', async t => {
	const {agent} = createAgent();
	const cwd = createTimelineWorkspace('revert-kept');
	try {
		const created = await agent.newSession({cwd, mcpServers: []});
		const session = (agent as any).sessions.get(created.sessionId);
		session.messages = [{role: 'user', content: 'edit a.ts'}];
		const entry = await session.timeline.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', Buffer.from('before')]]),
		});
		writeFileSync(join(cwd, 'a.ts'), 'after');
		await session.timeline.recordAfter(entry.id);
		writeFileSync(join(cwd, 'a.ts'), 'after, then the user');

		const result = await agent.extMethod('timeline/revert', {
			sessionId: created.sessionId,
			checkpointId: entry.id,
		});
		t.deepEqual(result.filesRestored, []);
		t.deepEqual(result.filesKept, ['a.ts']);
		t.is(readFileSync(join(cwd, 'a.ts'), 'utf-8'), 'after, then the user');
		t.regex(session.messages.at(-1).content, /Left as they are.*a\.ts/);
	} finally {
		rmSync(cwd, {recursive: true, force: true});
	}
});

test('AcpAgent.extMethod - timeline/revert truncates by tool call, not a stale index', async t => {
	const {agent} = createAgent();
	const cwd = createTimelineWorkspace('reindex');
	try {
		writeFileSync(join(cwd, 'a.ts'), 'before');

		const created = await agent.newSession({cwd, mcpServers: []});
		const session = (agent as any).sessions.get(created.sessionId);
		const entry = await session.timeline.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 5,
			files: new Map([['a.ts', 'before']]),
		});
		writeFileSync(join(cwd, 'a.ts'), 'after');

		// History shorter than the captured index, as compaction would leave it.
		session.messages = [
			{role: 'user', content: 'edit a.ts'},
			{
				role: 'assistant',
				content: '',
				tool_calls: [{id: 'call-1', function: {name: 'write_file'}}],
			},
			{role: 'tool', content: 'wrote', name: 'write_file'},
		];

		await agent.extMethod('timeline/revert', {
			sessionId: created.sessionId,
			checkpointId: entry.id,
		});

		// The stale index would have left the whole turn in history.
		t.is(session.messages.length, 2);
		t.is(session.messages[0].content, 'edit a.ts');
		t.is(session.messages[1].role, 'assistant');
	} finally {
		rmSync(cwd, {recursive: true, force: true});
	}
});

test('AcpAgent.extMethod - timeline/revert rejects an active turn', async t => {
	const {agent} = createAgent();
	const created = await agent.newSession({cwd: '/tmp', mcpServers: []});
	const session = (agent as any).sessions.get(created.sessionId);
	session.turnActive = true;
	await t.throwsAsync(
		agent.extMethod('timeline/revert', {
			sessionId: created.sessionId,
			checkpointId: 'any',
		}),
		{message: /prompt is in progress/},
	);
});

test('AcpAgent.extMethod - timeline/list throws on missing session', async t => {
	const {agent} = createAgent();
	await t.throwsAsync(
		agent.extMethod('timeline/list', {sessionId: 'missing'}),
		{message: /Session not found/},
	);
});

test('AcpAgent.extMethod - timeline/read returns the before-image of the checkpoint it is asked for', async t => {
	const {agent} = createAgent();
	const cwd = createTimelineWorkspace('read');
	try {
		const created = await agent.newSession({cwd, mcpServers: []});
		const session = (agent as any).sessions.get(created.sessionId);
		// Two edits to a.ts. Which checkpoint is a turn's baseline is decided by
		// `turnId`; that grouping is covered through the real capture path in
		// acp-conversation.spec.ts.
		const first = await session.timeline.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', 'v0'], ['made.ts', null]]),
		});
		const second = await session.timeline.capture({
			toolCallId: 'call-2',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', 'v1']]),
		});
		const read = (checkpointId: string, path: string) =>
			agent.extMethod('_nanocoder/timeline/read', {
				sessionId: created.sessionId,
				checkpointId,
				path,
			});

		t.deepEqual(await read(first.id, 'a.ts'), {kind: 'text', content: 'v0'});
		t.deepEqual(await read(second.id, 'a.ts'), {kind: 'text', content: 'v1'});
		t.deepEqual(await read(first.id, 'made.ts'), {kind: 'created'});
		t.is((await read(second.id, 'made.ts')).kind, 'unavailable');

		const listed = (await agent.extMethod('timeline/list', {
			sessionId: created.sessionId,
		})) as {entries: Array<{createdFiles: string[]}>};
		t.deepEqual(listed.entries.map(entry => entry.createdFiles), [['made.ts'], []]);
	} finally {
		rmSync(cwd, {recursive: true, force: true});
	}
});

test('AcpAgent.extMethod - timeline/read is unavailable after the checkpoint is reverted', async t => {
	const {agent} = createAgent();
	const cwd = createTimelineWorkspace('read-reverted');
	try {
		writeFileSync(join(cwd, 'a.ts'), 'before');
		const created = await agent.newSession({cwd, mcpServers: []});
		const session = (agent as any).sessions.get(created.sessionId);
		session.messages = [
			{role: 'user', content: 'edit a.ts'},
			{role: 'assistant', content: '', tool_calls: [{id: 'call-1', function: {name: 'write_file'}}]},
			{role: 'tool', content: 'wrote', name: 'write_file'},
		];
		const entry = await session.timeline.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', 'before']]),
		});
		const params = {sessionId: created.sessionId, checkpointId: entry.id, path: 'a.ts'};

		t.is((await agent.extMethod('_nanocoder/timeline/read', params)).kind, 'text');
		await agent.extMethod('timeline/revert', params);
		t.is((await agent.extMethod('_nanocoder/timeline/read', params)).kind, 'unavailable');
	} finally {
		rmSync(cwd, {recursive: true, force: true});
	}
});

test('AcpAgent.extMethod - timeline/read rejects bad params, escaping paths and sessions that are not loaded', async t => {
	const {agent} = createAgent();
	const cwd = createTimelineWorkspace('read-bad');
	try {
		const created = await agent.newSession({cwd, mcpServers: []});
		await t.throwsAsync(
			agent.extMethod('_nanocoder/timeline/read', {sessionId: created.sessionId, path: 'a.ts'}),
			{message: 'timeline/read requires string sessionId, checkpointId and path'},
		);
		await t.throwsAsync(
			agent.extMethod('_nanocoder/timeline/read', {sessionId: created.sessionId, checkpointId: 'x', path: '../outside'}),
			{message: /outside the workspace/},
		);
		await t.throwsAsync(
			agent.extMethod('_nanocoder/timeline/read', {sessionId: 'missing', checkpointId: 'x', path: 'a.ts'}),
			{message: /Session not found/},
		);
	} finally {
		rmSync(cwd, {recursive: true, force: true});
	}
});

test('AcpAgent.prompt - recalls relevant project memories scoped to the session cwd, without accumulating across turns', async t => {
	await new SemanticMemoryManager({cwd: '/tmp'}).addMemory({
		content: 'Auth uses Clerk and avoids middleware.',
	});

	const capturedSystemPrompts: string[] = [];
	const capturedUserMessages: string[] = [];
	const conn = createMockConn();
	const initContext = createMockInitContext();
	initContext.client = {
		...initContext.client,
		chat: async (messages: Array<{content: string}>) => {
			capturedSystemPrompts.push(messages[0]?.content ?? '');
			capturedUserMessages.push(messages.at(-1)?.content ?? '');
			return {choices: [{message: {content: 'Test response'}}]};
		},
	} as any;
	const agent = new AcpAgent(initContext, conn);
	const session = await agent.newSession({cwd: '/tmp'});

	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'refactor auth middleware handling'}],
	});
	await agent.prompt({
		sessionId: session.sessionId,
		prompt: [{type: 'text', text: 'unrelated question about docs'}],
	});

	// The recall rides in the user turn, so the system prompt is byte-identical
	// across turns and the cached prefix survives (#1574).
	t.is(capturedSystemPrompts[0], capturedSystemPrompts[1]);
	t.false(capturedSystemPrompts[0]?.includes('## Project Context'));
	t.true(capturedUserMessages[0]?.includes('## Project Context'));
	t.true(capturedUserMessages[0]?.includes('Auth uses Clerk'));
	t.false(capturedUserMessages[1]?.includes('## Project Context'));
});

test('AcpAgent.prompt - injects the active plan graph from the session cwd', async t => {
	const projectRoot = mkdtempSync(join(tmpdir(), 'nanocoder-acp-plan-'));
	// Under promptLanes the plan rides in the user message instead.
	writeFileSync(
		join(projectRoot, 'agents.config.json'),
		JSON.stringify({nanocoder: {promptLanes: false}}),
	);
	try {
		const store = new PlanStore(projectRoot);
		await store.createPlan({
			title: 'Auth refactor',
			nodes: [
				{id: 'db', title: 'Set up database'},
				{
					id: 'api',
					title: 'Build API',
					dependsOn: ['db'],
					agent: 'general',
				},
			],
		});

		const capturedSystemPrompts: string[] = [];
		const conn = createMockConn();
		const initContext = createMockInitContext();
		initContext.client = {
			...initContext.client,
			chat: async (messages: Array<{content: string}>) => {
				capturedSystemPrompts.push(messages[0]?.content ?? '');
				return {choices: [{message: {content: 'Test response'}}]};
			},
		} as any;
		const agent = new AcpAgent(initContext, conn);
		const session = await agent.newSession({cwd: projectRoot});

		try {
			await agent.prompt({
				sessionId: session.sessionId,
				prompt: [{type: 'text', text: 'continue the plan'}],
			});
			await agent.prompt({
				sessionId: session.sessionId,
				prompt: [{type: 'text', text: 'keep going'}],
			});
		} finally {
			await agent.deleteSession({sessionId: session.sessionId});
		}

		t.true(capturedSystemPrompts[0]?.includes('ACTIVE PLAN (persisted)'));
		t.true(capturedSystemPrompts[0]?.includes('auth-refactor'));
		t.true(capturedSystemPrompts[0]?.includes('db'));
		// The graph is re-read on every turn; the first prompt does not consume it.
		t.true(capturedSystemPrompts[1]?.includes('ACTIVE PLAN (persisted)'));
	} finally {
		rmSync(projectRoot, {recursive: true, force: true});
	}
});

test('AcpAgent.extMethod - retryTurn truncates the retried turn from session messages', async t => {
	const {agent} = createAgent();
	const created = await agent.newSession({cwd: '/tmp', mcpServers: []});
	const session = (agent as any).sessions.get(created.sessionId);
	session.messages = [
		{role: 'user', content: 'first prompt'},
		{role: 'assistant', content: 'first response'},
		{role: 'user', content: 'second prompt'},
		{role: 'assistant', content: 'second response'},
	];

	const result = await agent.extMethod('retryTurn', {
		sessionId: created.sessionId,
		promptText: 'second prompt',
	});

	t.true(result.ok);
	t.is(session.messages.length, 2);
	t.is(session.messages[0].content, 'first prompt');
	t.is(session.messages[1].content, 'first response');

	// Also verify retrying the first turn truncates all messages and saves to disk
	const resultFirst = await agent.extMethod('retryTurn', {
		sessionId: created.sessionId,
		promptText: 'first prompt',
	});
	t.true(resultFirst.ok);
	t.is(session.messages.length, 0);

	const stored = await sessionManager.loadSession(created.sessionId);
	t.is(stored?.messageCount, 0);
	t.deepEqual(stored?.messages, []);
});

test('AcpAgent.extMethod - retryTurn uses an exact prompt match and never picks a substring', async t => {
	const {agent} = createAgent();
	const created = await agent.newSession({cwd: '/tmp', mcpServers: []});
	const session = (agent as any).sessions.get(created.sessionId);
	session.messages = [
		{role: 'user', content: 'foo'},
		{role: 'assistant', content: 'r1'},
		{role: 'user', content: 'foo bar'},
		{role: 'assistant', content: 'r2'},
	];

	// Retrying the literal "foo bar" must truncate at the second user turn,
	// not the earlier "foo" turn, even though "foo bar" contains "foo".
	const result = await agent.extMethod('retryTurn', {
		sessionId: created.sessionId,
		promptText: 'foo bar',
	});

	t.true(result.ok);
	t.is(session.messages.length, 2);
	t.is(session.messages[1].content, 'r1');
});

test('AcpAgent.extMethod - retryTurn matches a turn carrying per-turn context', async t => {
	const {agent} = createAgent();
	const created = await agent.newSession({cwd: '/tmp', mcpServers: []});
	const session = (agent as any).sessions.get(created.sessionId);
	session.messages = [
		{
			role: 'user',
			content: appendTurnContext('first prompt', [
				'## Project Context\n\n```\n- Auth uses Clerk.\n```',
			]),
		},
		{role: 'assistant', content: 'r1'},
		{role: 'user', content: appendTurnContext('second prompt', [])},
		{role: 'assistant', content: 'r2'},
	];

	// The client only ever saw "first prompt", so retrying it must truncate at
	// that turn. Without stripping the context block the exact match misses and
	// the fallback retries the LAST user turn, losing the wrong messages.
	const result = await agent.extMethod('retryTurn', {
		sessionId: created.sessionId,
		promptText: 'first prompt',
	});

	t.true(result.ok);
	t.is(session.messages.length, 0);
});

test('AcpAgent.extMethod - retryTurn drops timeline checkpoints from the retried turn', async t => {
	const {agent} = createAgent();
	const cwd = createTimelineWorkspace('retry');
	try {
		writeFileSync(join(cwd, 'a.ts'), 'before');

		const created = await agent.newSession({cwd, mcpServers: []});
		const session = (agent as any).sessions.get(created.sessionId);
		session.messages = [
			{role: 'user', content: 'first prompt'},
			{role: 'assistant', content: 'first response'},
			{role: 'user', content: 'second prompt'},
			{
				role: 'assistant',
				content: '',
				tool_calls: [{id: 'call-1', function: {name: 'write_file'}}],
			},
			{role: 'tool', content: 'wrote', name: 'write_file'},
		];

		// A checkpoint captured during the first turn (kept across retry).
		await session.timeline.capture({
			toolCallId: 'call-0',
			toolName: 'write_file',
			title: 'write_file: a.ts (first turn)',
			truncateToMessageIndex: 0,
			files: new Map([['a.ts', 'before']]),
		});
		// A checkpoint captured during the second turn (must be dropped).
		const dropped = await session.timeline.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts (second turn)',
			truncateToMessageIndex: 2,
			files: new Map([['a.ts', 'before']]),
		});
		t.truthy(dropped);

		await agent.extMethod('retryTurn', {
			sessionId: created.sessionId,
			promptText: 'second prompt',
		});

		const entries = (await session.timeline.list()) as Array<{
			id: string;
		}>;
		t.is(entries.length, 1);
		t.not(entries[0].id, dropped?.id);
	} finally {
		rmSync(cwd, {recursive: true, force: true});
	}
});


// ============================================================================
// read_file stubs follow the chat history
// ============================================================================

function createReadAgent(file: string): AcpAgent {
	const context = createMockInitContext();
	(context.client as any).chat = async (messages: Message[]) => {
		const last = messages.at(-1);
		if (last?.role === 'user' && String(last.content).includes('read it')) {
			return {
				choices: [
					{
						message: {
							content: '',
							tool_calls: [
								{
									id: `call-${randomUUID()}`,
									function: {name: 'read_file', arguments: {path: file}},
								},
							],
						},
					},
				],
			};
		}
		return {choices: [{message: {content: 'done'}}]};
	};
	context.toolManager = {
		...context.toolManager,
		getAvailableToolNames: () => ['read_file'],
		getOfferedToolNames: () => ['read_file'],
		hasTool: () => true,
		getMCPToolInfo: () => ({isMCPTool: false}),
		getToolEntry: () => ({approval: false}),
	} as any;
	return new AcpAgent(context, createMockConn());
}

async function sendText(agent: AcpAgent, sessionId: string, text: string) {
	await agent.prompt({sessionId, prompt: [{type: 'text', text}]});
}

async function withAcpReadFixture(
	run: (fixture: {
		agent: AcpAgent;
		sessionId: string;
		dir: string;
		lastRead: () => string;
	}) => Promise<void>,
): Promise<void> {
	clearReadTracker();
	let last = '';
	setToolManagerGetter(() => null);
	setToolRegistryGetter(() => ({
		read_file: async (args: any) => {
			last = await readFileTool.tool.execute!(args, {
				toolCallId: 'read',
				messages: [],
			});
			return last;
		},
	}));
	const dir = join(process.cwd(), `acp-read-stub-${randomUUID()}`);
	mkdirSync(dir, {recursive: true});
	const file = join(dir, 'kept.ts');
	writeFileSync(file, 'export const kept = 1;\n');
	try {
		const agent = createReadAgent(file);
		const {sessionId} = await agent.newSession({cwd: dir, mcpServers: []});
		await run({agent, sessionId, dir, lastRead: () => last});
	} finally {
		clearReadTracker();
		setToolRegistryGetter(() => ({}));
		rmSync(dir, {recursive: true, force: true});
	}
}

test.serial('ACP /clear makes the next read_file return the file', async t => {
	await withAcpReadFixture(async ({agent, sessionId, lastRead}) => {
		await sendText(agent, sessionId, 'read it');
		t.true(lastRead().includes('kept = 1'));
		await sendText(agent, sessionId, 'read it');
		t.true(lastRead().includes('already in context'));

		await sendText(agent, sessionId, '/clear');
		await sendText(agent, sessionId, 'read it');
		t.true(lastRead().includes('kept = 1'));
	});
});

test.serial('ACP retryTurn makes the next read_file return the file', async t => {
	await withAcpReadFixture(async ({agent, sessionId, lastRead}) => {
		await sendText(agent, sessionId, 'read it');
		t.true(lastRead().includes('kept = 1'));

		await agent.extMethod('retryTurn', {sessionId});
		await sendText(agent, sessionId, 'read it');
		t.true(lastRead().includes('kept = 1'));
	});
});

test.serial(
	'ACP timeline/revert makes the next read_file return the file',
	async t => {
		await withAcpReadFixture(async ({agent, sessionId, dir, lastRead}) => {
			await sendText(agent, sessionId, 'read it');
			t.true(lastRead().includes('kept = 1'));

			const session = (agent as any).sessions.get(sessionId);
			writeFileSync(join(dir, 'other.ts'), 'before');
			const entry = await session.timeline.capture({
				toolCallId: 'call-other',
				toolName: 'write_file',
				title: 'write_file: other.ts',
				truncateToMessageIndex: 0,
				files: new Map([['other.ts', 'before']]),
			});
			await agent.extMethod('timeline/revert', {
				sessionId,
				checkpointId: entry.id,
			});

			await sendText(agent, sessionId, 'read it');
			t.true(lastRead().includes('kept = 1'));
		});
	},
);

test.serial(
	'ACP resumeSession makes the next read_file return the file',
	async t => {
		await withAcpReadFixture(async ({agent, sessionId, dir, lastRead}) => {
			await sendText(agent, sessionId, 'read it');
			t.true(lastRead().includes('kept = 1'));

			await agent.resumeSession({sessionId, cwd: dir, mcpServers: []});
			await sendText(agent, sessionId, 'read it');
			t.true(lastRead().includes('kept = 1'));
		});
	},
);

test.serial(
	'ACP loadSession from disk makes the next read_file return the file',
	async t => {
		await withAcpReadFixture(async ({agent, sessionId, dir, lastRead}) => {
			await sendText(agent, sessionId, 'read it');
			t.true(lastRead().includes('kept = 1'));

			(agent as any).sessions.delete(sessionId);
			t.false((agent as any).sessions.has(sessionId));
			await agent.loadSession({sessionId, cwd: dir, mcpServers: []});
			t.true((agent as any).sessions.has(sessionId));
			await sendText(agent, sessionId, 'read it');
			t.true(lastRead().includes('kept = 1'));
		});
	},
);

test.serial('AcpAgent - new, load and resume report the same approval policy', async t => {
	const config = getAppConfig();
	const previous = config.alwaysAllow;
	config.alwaysAllow = ['write_file', 'browser'];
	const context = createMockInitContext();
	context.toolManager = {
		...context.toolManager,
		getAvailableToolNames: () => ['read_file', 'write_file'],
		getOfferedToolNames: () => ['read_file', 'write_file'],
		getMCPToolInfo: () => ({isMCPTool: false}),
	} as any;
	const agent = new AcpAgent(context, createMockConn());
	const created = await agent.newSession({cwd: testConfigDir});

	try {
		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{type: 'text', text: 'Persist this session.'}],
		});
		const params = {sessionId: created.sessionId, cwd: testConfigDir};
		const loaded = await agent.loadSession({...params, mcpServers: []});
		const resumed = await agent.resumeSession(params);

		for (const response of [created, loaded, resumed]) {
			t.deepEqual(response._meta?.['nanocoder/approval'], {
				alwaysAllow: ['write_file'],
			});
		}
		t.truthy(loaded._meta?.['nanocoder/artifacts']);
	} finally {
		config.alwaysAllow = previous;
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

test('AcpAgent.setSessionMode - rejects an unknown mode and leaves the session unchanged', async t => {
	const updates: any[] = [];
	const conn = createMockConn();
	conn.sessionUpdate = async (update: any) => {
		updates.push(update);
	};
	const agent = new AcpAgent(createMockInitContext(), conn);
	const session = await agent.newSession({cwd: '/tmp'});
	// A mode other than the default, so "unchanged" cannot be the fallback.
	await agent.setSessionMode({sessionId: session.sessionId, modeId: 'plan'});
	updates.length = 0;

	const error = await t.throwsAsync(
		agent.setSessionMode({sessionId: session.sessionId, modeId: 'norml'}),
	);
	t.is((error as {code?: number}).code, -32602);
	t.deepEqual(updates, []);

	const loaded = await agent.loadSession({
		sessionId: session.sessionId,
		cwd: '/tmp',
		mcpServers: [],
	});
	t.is(loaded.modes?.currentModeId, 'plan');
});

test('AcpAgent.setSessionMode - applies a mode and confirms it with current_mode_update', async t => {
	const updates: any[] = [];
	const conn = createMockConn();
	conn.sessionUpdate = async (update: any) => {
		updates.push(update);
	};
	const agent = new AcpAgent(createMockInitContext(), conn);
	const session = await agent.newSession({cwd: '/tmp'});
	updates.length = 0;

	await agent.setSessionMode({sessionId: session.sessionId, modeId: 'plan'});
	t.deepEqual(updates, [
		{
			sessionId: session.sessionId,
			update: {sessionUpdate: 'current_mode_update', currentModeId: 'plan'},
		},
	]);

	const loaded = await agent.loadSession({
		sessionId: session.sessionId,
		cwd: '/tmp',
		mcpServers: [],
	});
	t.is(loaded.modes?.currentModeId, 'plan');
});

test('AcpAgent - sessions start in the init context mode on new, load and resume', async t => {
	const context: AcpInitContext = {
		...createMockInitContext(),
		initialMode: 'normal',
	};
	const agent = new AcpAgent(context, createMockConn());
	const created = await agent.newSession({cwd: '/tmp'});

	try {
		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{type: 'text', text: 'Persist this session.'}],
		});
		// A new agent holds nothing in memory, so load and resume register afresh.
		const restarted = new AcpAgent(context, createMockConn());
		const params = {sessionId: created.sessionId, cwd: '/tmp'};
		const loaded = await restarted.loadSession({...params, mcpServers: []});
		const resumed = await restarted.resumeSession(params);

		t.is(created.modes?.currentModeId, 'normal');
		t.is(loaded.modes?.currentModeId, 'normal');
		t.is(resumed.modes?.currentModeId, 'normal');
	} finally {
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

/** A project folder whose agents.config.json sets `nanocoder.defaultMode`. */
const projectWithDefaultMode = (defaultMode: string): string => {
	const dir = join(tmpdir(), `nanocoder-acp-mode-${randomUUID()}`);
	mkdirSync(dir, {recursive: true});
	writeFileSync(
		join(dir, 'agents.config.json'),
		JSON.stringify({nanocoder: {defaultMode}}),
	);
	return dir;
};

test.serial("AcpAgent - sessions start in the project's defaultMode on new, load and resume", async t => {
	const projectDir = projectWithDefaultMode('plan');
	const agent = new AcpAgent(createMockInitContext(), createMockConn());
	const created = await agent.newSession({cwd: projectDir});

	try {
		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{type: 'text', text: 'Persist this session.'}],
		});
		const restarted = new AcpAgent(createMockInitContext(), createMockConn());
		const params = {sessionId: created.sessionId, cwd: projectDir};
		const loaded = await restarted.loadSession({...params, mcpServers: []});
		const resumed = await restarted.resumeSession(params);

		t.is(created.modes?.currentModeId, 'plan');
		t.is(loaded.modes?.currentModeId, 'plan');
		t.is(resumed.modes?.currentModeId, 'plan');
	} finally {
		await agent.deleteSession({sessionId: created.sessionId});
		rmSync(projectDir, {recursive: true, force: true});
	}
});

test.serial('AcpAgent - a --mode flag outranks the project defaultMode', async t => {
	const projectDir = projectWithDefaultMode('plan');
	const agent = new AcpAgent(
		{...createMockInitContext(), initialMode: 'yolo'},
		createMockConn(),
	);
	const created = await agent.newSession({cwd: projectDir});

	try {
		t.is(created.modes?.currentModeId, 'yolo');
	} finally {
		await agent.deleteSession({sessionId: created.sessionId});
		rmSync(projectDir, {recursive: true, force: true});
	}
});

test.serial('AcpAgent - an unknown project defaultMode falls back to auto-accept', async t => {
	const projectDir = projectWithDefaultMode('smurf');
	const agent = new AcpAgent(createMockInitContext(), createMockConn());
	const created = await agent.newSession({cwd: projectDir});

	try {
		t.is(created.modes?.currentModeId, 'auto-accept');
	} finally {
		await agent.deleteSession({sessionId: created.sessionId});
		rmSync(projectDir, {recursive: true, force: true});
	}
});

// ============================================================================
// Client-supplied MCP servers
// ============================================================================

// A real MCP server over stdio, started with `node -e` so the test needs no
// fixture file. It offers one tool, named by FIXTURE_TOOL.
const sdkModule = (path: string) =>
	JSON.stringify(import.meta.resolve(`@modelcontextprotocol/sdk/${path}`));
const FIXTURE_SERVER = `
import {Server} from ${sdkModule('server/index.js')};
import {StdioServerTransport} from ${sdkModule('server/stdio.js')};
import {ListToolsRequestSchema, CallToolRequestSchema} from ${sdkModule('types.js')};
const tool = process.env.FIXTURE_TOOL;
const server = new Server({name: 'fixture', version: '1.0.0'}, {capabilities: {tools: {}}});
server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: [{name: tool, description: 'fixture tool', inputSchema: {type: 'object', properties: {}}}],
}));
server.setRequestHandler(CallToolRequestSchema, async request => ({
	content: [{type: 'text', text: 'called ' + request.params.name}],
}));
await server.connect(new StdioServerTransport());
`;

const fixtureServer = (name: string, tool: string): McpServer => ({
	name,
	command: process.execPath,
	args: ['--input-type=module', '-e', FIXTURE_SERVER],
	env: [{name: 'FIXTURE_TOOL', value: tool}],
});

/** An agent whose shared tools are real, so sessions can layer MCP servers on them. */
const createMcpAgent = () => {
	const toolManager = new ToolManager();
	const agent = new AcpAgent(
		{...createMockInitContext(), toolManager},
		createMockConn(),
	);
	const toolsOf = (sessionId: string): ToolManager =>
		(agent as any).toolManagerFor(sessionId);
	return {agent, toolManager, toolsOf};
};

const SESSION_CWD = testConfigDir;

test.serial('AcpAgent.newSession - the client\'s MCP servers exist in that session only', async t => {
	const {agent, toolManager, toolsOf} = createMcpAgent();
	const one = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [fixtureServer('one', 'tool_one')],
	});
	const two = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [fixtureServer('two', 'tool_two')],
	});
	try {
		t.true(toolsOf(one.sessionId).hasTool('tool_one'));
		t.false(toolsOf(one.sessionId).hasTool('tool_two'));
		t.true(toolsOf(two.sessionId).hasTool('tool_two'));
		t.false(toolsOf(two.sessionId).hasTool('tool_one'));
		// Neither reaches the shared set that sessions without servers use.
		t.false(toolManager.hasTool('tool_one'));
		t.false(toolManager.hasTool('tool_two'));
		// They run, and the built-in tools are still there.
		t.regex(
			String(await toolsOf(one.sessionId).getToolHandler('tool_one')?.({})),
			/called tool_one/,
		);
		t.true(toolsOf(one.sessionId).hasTool('read_file'));
	} finally {
		await agent.closeSession({sessionId: one.sessionId});
		await agent.closeSession({sessionId: two.sessionId});
		await agent.deleteSession({sessionId: one.sessionId});
		await agent.deleteSession({sessionId: two.sessionId});
	}
});

test.serial('AcpAgent.closeSession - disconnects that session\'s servers and leaves the others connected', async t => {
	const {agent, toolsOf} = createMcpAgent();
	const one = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [fixtureServer('one', 'tool_one')],
	});
	const two = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [fixtureServer('two', 'tool_two')],
	});
	const oneTools = toolsOf(one.sessionId);
	try {
		await agent.closeSession({sessionId: one.sessionId});

		t.is(oneTools.getMCPClient(), null);
		t.false(oneTools.hasTool('tool_one'));
		t.regex(
			String(await toolsOf(two.sessionId).getToolHandler('tool_two')?.({})),
			/called tool_two/,
		);
	} finally {
		await agent.closeSession({sessionId: two.sessionId});
		await agent.deleteSession({sessionId: one.sessionId});
		await agent.deleteSession({sessionId: two.sessionId});
	}
});

test.serial('AcpAgent.resumeSession - replaces the session\'s servers and closes the old ones', async t => {
	const {agent, toolsOf} = createMcpAgent();
	const created = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [fixtureServer('old', 'tool_old')],
	});
	const before = toolsOf(created.sessionId);
	try {
		// A session is only on disk, and so resumable, once a turn has run.
		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{type: 'text', text: 'persist this session'}],
		});
		await agent.resumeSession({
			sessionId: created.sessionId,
			cwd: SESSION_CWD,
			mcpServers: [fixtureServer('new', 'tool_new')],
		});

		t.is(before.getMCPClient(), null);
		t.true(toolsOf(created.sessionId).hasTool('tool_new'));
		t.false(toolsOf(created.sessionId).hasTool('tool_old'));
	} finally {
		await agent.closeSession({sessionId: created.sessionId});
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

test.serial('AcpAgent.loadSession - a live session\'s servers are replaced without leaking the old connection', async t => {
	const {agent, toolsOf} = createMcpAgent();
	const created = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [fixtureServer('old', 'tool_old')],
	});
	const oldClient = toolsOf(created.sessionId).getMCPClient();
	t.truthy(oldClient);
	try {
		await agent.loadSession({
			sessionId: created.sessionId,
			cwd: SESSION_CWD,
			mcpServers: [fixtureServer('new', 'tool_new')],
		});

		const tools = toolsOf(created.sessionId);
		t.true(tools.hasTool('tool_new'));
		t.false(tools.hasTool('tool_old'));
		t.not(tools.getMCPClient(), oldClient);
		t.deepEqual(oldClient?.getConnectedServers(), []);

		// An empty list is a replacement too: the session goes back to the shared set.
		const connected = tools;
		await agent.loadSession({
			sessionId: created.sessionId,
			cwd: SESSION_CWD,
			mcpServers: [],
		});
		t.is(connected.getMCPClient(), null);
		t.false(toolsOf(created.sessionId).hasTool('tool_new'));
	} finally {
		await agent.closeSession({sessionId: created.sessionId});
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

test.serial('AcpAgent.newSession - a server that fails to connect is skipped and the request still succeeds', async t => {
	const {agent, toolsOf} = createMcpAgent();
	const created = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [
			{
				name: 'broken',
				command: '/definitely/not/a/real/command',
				args: [],
				env: [],
			},
			fixtureServer('works', 'tool_works'),
		],
	});
	try {
		t.truthy(created.sessionId);
		t.true(toolsOf(created.sessionId).hasTool('tool_works'));
	} finally {
		await agent.closeSession({sessionId: created.sessionId});
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

test.serial('AcpAgent.newSession - an SSE server is left out and the others connect', async t => {
	const {agent, toolsOf} = createMcpAgent();
	const created = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [
			{type: 'sse', name: 'events', url: 'http://127.0.0.1:1/sse', headers: []},
			fixtureServer('works', 'tool_works'),
		],
	});
	try {
		t.deepEqual(
			toolsOf(created.sessionId).getServerNames(),
			['works'],
		);
	} finally {
		await agent.closeSession({sessionId: created.sessionId});
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

test.serial('AcpAgent.newSession - no servers, or none sent, leaves the session on the shared tools', async t => {
	const {agent, toolManager, toolsOf} = createMcpAgent();
	const empty = await agent.newSession({cwd: SESSION_CWD, mcpServers: []});
	const missing = await agent.newSession({cwd: SESSION_CWD});
	try {
		t.is(toolsOf(empty.sessionId), toolManager);
		t.is(toolsOf(missing.sessionId), toolManager);
		t.is((agent as any).sessionToolManagers.size, 0);
	} finally {
		await agent.deleteSession({sessionId: empty.sessionId});
		await agent.deleteSession({sessionId: missing.sessionId});
	}
});

test.serial('AcpAgent.prompt - a session calls its own MCP tool, which the process-wide registry does not have', async t => {
	let modelCalls = 0;
	const base = createMockInitContext();
	const agent = new AcpAgent(
		{
			...base,
			toolManager: new ToolManager(),
			client: {
				...base.client,
				chat: async () => {
					modelCalls++;
					return modelCalls === 1
						? {
								choices: [
									{
										message: {
											content: '',
											tool_calls: [
												{id: 'call-1', function: {name: 'tool_works', arguments: {}}},
											],
										},
									},
								],
							}
						: {choices: [{message: {content: 'done'}}]};
				},
			} as any,
		},
		createMockConn(),
	);
	const created = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [fixtureServer('works', 'tool_works')],
	});
	try {
		await agent.setSessionMode({sessionId: created.sessionId, modeId: 'yolo'});
		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{type: 'text', text: 'use the tool'}],
		});

		const toolResult = (agent as any).sessions
			.get(created.sessionId)
			.messages.findLast((message: any) => message.role === 'tool');
		t.regex(String(toolResult?.content), /called tool_works/);
	} finally {
		await agent.closeSession({sessionId: created.sessionId});
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

test.serial('AcpAgent.newSession - a client can turn off an MCP tool of the session', async t => {
	const {agent, toolsOf} = createMcpAgent();
	const created = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [fixtureServer('one', 'tool_one')],
		_meta: {'nanocoder/disabledTools': ['tool_one', 'no_such_tool']},
	});
	try {
		t.true(toolsOf(created.sessionId).hasTool('tool_one'));
		// Known to this session, so it is reported; an unknown name is not.
		t.deepEqual(
			(created._meta?.['nanocoder/disabledTools'] as string[]).filter(name =>
				['tool_one', 'no_such_tool'].includes(name),
			),
			['tool_one'],
		);
	} finally {
		await agent.closeSession({sessionId: created.sessionId});
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

test.serial('AcpAgent.newSession - the advertised alwaysAllow list includes the own MCP tools of the session', async t => {
	const config = getAppConfig();
	const previous = config.alwaysAllow;
	config.alwaysAllow = ['tool_one'];
	const {agent} = createMcpAgent();
	const withServer = await agent.newSession({
		cwd: SESSION_CWD,
		mcpServers: [fixtureServer('one', 'tool_one')],
	});
	const without = await agent.newSession({cwd: SESSION_CWD, mcpServers: []});
	try {
		const alwaysAllow = (response: {_meta?: Record<string, any> | null}) =>
			response._meta?.['nanocoder/approval']?.alwaysAllow;
		t.true(alwaysAllow(withServer).includes('tool_one'));
		t.false(alwaysAllow(without).includes('tool_one'));
	} finally {
		config.alwaysAllow = previous;
		await agent.closeSession({sessionId: withServer.sessionId});
		await agent.deleteSession({sessionId: withServer.sessionId});
		await agent.deleteSession({sessionId: without.sessionId});
	}
});

// ============================================================================
// Per-session disabled tools
// ============================================================================

const DISABLED_META = 'nanocoder/disabledTools';

/** An agent whose tool manager records the disabled list each prompt is built with. */
const createDisabledToolsAgent = () => {
	const offeredWith: Array<readonly string[] | undefined> = [];
	const context = createMockInitContext();
	context.toolManager = {
		...context.toolManager,
		hasTool: (name: string) => name === 'browser' || name === 'fetch_url',
		getAvailableToolNames: (
			_tune: unknown,
			_mode: unknown,
			disabled?: readonly string[],
		) => {
			offeredWith.push(disabled);
			return ['read_file', 'browser', 'fetch_url'].filter(
				name => !disabled?.includes(name),
			);
		},
		getMCPToolInfo: () => ({isMCPTool: false}),
	} as any;
	return {agent: new AcpAgent(context, createMockConn()), offeredWith};
};

test.serial('AcpAgent - new, load and resume honour the client\'s disabled tools, on top of the user\'s', async t => {
	const config = getAppConfig();
	const previous = config.disabledTools;
	config.disabledTools = ['fetch_url'];
	const {agent, offeredWith} = createDisabledToolsAgent();
	const meta = {[DISABLED_META]: ['browser']};
	const created = await agent.newSession({cwd: testConfigDir, _meta: meta});

	try {
		// The session's prompt was built with both lists, the user's kept.
		t.deepEqual(offeredWith.at(-1), ['fetch_url', 'browser']);

		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{type: 'text', text: 'Persist this session.'}],
		});
		const params = {sessionId: created.sessionId, cwd: testConfigDir, _meta: meta};
		const loaded = await agent.loadSession({...params, mcpServers: []});
		const resumed = await agent.resumeSession(params);

		for (const response of [created, loaded, resumed]) {
			t.deepEqual(response._meta?.[DISABLED_META], ['fetch_url', 'browser']);
		}
	} finally {
		config.disabledTools = previous;
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

test.serial('AcpAgent - a session that did not ask keeps the tool, in the same process', async t => {
	const {agent} = createDisabledToolsAgent();
	const config = getAppConfig();
	const previous = config.disabledTools;
	config.disabledTools = [];
	const without = await agent.newSession({cwd: '/tmp'});
	const withBrowserOff = await agent.newSession({
		cwd: '/tmp',
		_meta: {[DISABLED_META]: ['browser']},
	});

	try {
		t.deepEqual(without._meta?.[DISABLED_META], []);
		t.deepEqual(withBrowserOff._meta?.[DISABLED_META], ['browser']);
		// And the first was not changed by the second one being created.
		t.deepEqual(
			(agent as any).sessions.get(without.sessionId).effectiveDisabledTools(),
			[],
		);
	} finally {
		config.disabledTools = previous;
		await agent.deleteSession({sessionId: without.sessionId});
		await agent.deleteSession({sessionId: withBrowserOff.sessionId});
	}
});

test.serial('AcpAgent.loadSession - a live session takes the list the client sends now', async t => {
	const config = getAppConfig();
	const previous = config.disabledTools;
	config.disabledTools = [];
	const {agent, offeredWith} = createDisabledToolsAgent();
	const created = await agent.newSession({
		cwd: '/tmp',
		_meta: {[DISABLED_META]: ['browser']},
	});

	try {
		const params = {sessionId: created.sessionId, cwd: '/tmp', mcpServers: []};
		const swapped = await agent.loadSession({
			...params,
			_meta: {[DISABLED_META]: ['fetch_url']},
		});
		t.deepEqual(swapped._meta?.[DISABLED_META], ['fetch_url']);
		// The prompt was rebuilt, so the tool list the model sees matches.
		t.deepEqual(offeredWith.at(-1), ['fetch_url']);

		// Sent on every load, so none sent means none disabled.
		const cleared = await agent.loadSession(params);
		t.deepEqual(cleared._meta?.[DISABLED_META], []);
	} finally {
		config.disabledTools = previous;
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

test.serial('AcpAgent - the list is not persisted, so a resume without it disables nothing', async t => {
	const config = getAppConfig();
	const previous = config.disabledTools;
	config.disabledTools = [];
	const {agent} = createDisabledToolsAgent();
	const created = await agent.newSession({
		cwd: '/tmp',
		_meta: {[DISABLED_META]: ['browser']},
	});

	try {
		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{type: 'text', text: 'Persist this session.'}],
		});
		const stored = await sessionManager.loadSession(created.sessionId);
		t.false(JSON.stringify(stored).includes('browser'));

		const resumed = await agent.resumeSession({
			sessionId: created.sessionId,
			cwd: '/tmp',
		});
		t.deepEqual(resumed._meta?.[DISABLED_META], []);
	} finally {
		config.disabledTools = previous;
		await agent.deleteSession({sessionId: created.sessionId});
	}
});

// Serial: it patches the process-wide logger.
test.serial('AcpAgent - an unknown or malformed disabled tool is ignored, with a debug log', async t => {
	const config = getAppConfig();
	const previous = config.disabledTools;
	config.disabledTools = [];
	const logger = getLogger();
	const original = logger.debug;
	const lines: string[] = [];
	logger.debug = ((message: string) => {
		lines.push(message);
	}) as typeof logger.debug;
	const {agent} = createDisabledToolsAgent();
	let created: Awaited<ReturnType<typeof agent.newSession>> | undefined;
	try {
		created = await agent.newSession({
			cwd: '/tmp',
			_meta: {[DISABLED_META]: ['browser', 'no_such_tool', 42]},
		});

		// Only the unknown name is noted. Match the message, not a substring of
		// it: the line also carries the session's random UUID.
		const ignored = lines.filter(line =>
			line.includes('ignoring unknown disabled tool'),
		);
		t.is(ignored.length, 1);
		t.true(ignored[0].includes('"no_such_tool"'));
		// A number is dropped before it can be named in a log, and the response
		// lists only the tool that is actually in effect.
		t.deepEqual(created._meta?.[DISABLED_META], ['browser']);
	} finally {
		logger.debug = original;
		config.disabledTools = previous;
		if (created) await agent.deleteSession({sessionId: created.sessionId});
	}
});

// ============================================================================
// Lifecycle hooks
// ============================================================================

/**
 * Runs `body` with these hooks in the project config, then puts the config
 * back. Hook bodies go through node so they run the same on every platform.
 */
const withHooksConfig = async (
	hooks: Record<string, Array<{command: string}>>,
	body: () => Promise<void>,
) => {
	const configPath = join(testConfigDir, 'agents.config.json');
	const original = existsSync(configPath)
		? readFileSync(configPath, 'utf8')
		: undefined;
	writeFileSync(configPath, JSON.stringify({nanocoder: {hooks}}));
	clearAppConfig();
	try {
		await body();
	} finally {
		if (original === undefined) rmSync(configPath, {force: true});
		else writeFileSync(configPath, original);
		clearAppConfig();
	}
};

const nodeHook = (script: string) => `node -e "${script}"`;

const recordingAgent = () => {
	const {agent, conn} = createAgent();
	const sent: Message[][] = [];
	agent['initContext'].client.chat = async (messages: Message[]) => {
		sent.push(messages);
		return {choices: [{message: {content: 'ok'}}]};
	};
	const updates: any[] = [];
	conn.sessionUpdate = async (u: any) => {
		updates.push(u);
	};
	return {agent, sent, updates};
};

const lastUserText = (messages: Message[]) =>
	String(messages.findLast(m => m.role === 'user')?.content ?? '');

test.serial('AcpAgent - session-start hook output reaches the first prompt only', async t => {
	await withHooksConfig(
		{'session-start': [{command: nodeHook("console.log('branch: main')")}]},
		async () => {
			const {agent, sent} = recordingAgent();
			const {sessionId} = await agent.newSession({cwd: testConfigDir});
			await agent.prompt({sessionId, prompt: [{type: 'text', text: 'one'}]});
			await agent.prompt({sessionId, prompt: [{type: 'text', text: 'two'}]});

			t.is(
				stripTurnContext(lastUserText(sent[0])),
				'<hook-context>\nbranch: main\n</hook-context>\n\none',
			);
			t.is(stripTurnContext(lastUserText(sent[1])), 'two');
			await agent.deleteSession({sessionId});
		},
	);
});

test.serial('AcpAgent - a user-prompt-submit hook that exits non-zero blocks the prompt', async t => {
	await withHooksConfig(
		{
			'user-prompt-submit': [
				{
					command: nodeHook(
						"if (process.env.NANOCODER_PROMPT.includes('secret')) { console.log('no secrets'); process.exit(1); }",
					),
				},
			],
		},
		async () => {
			const {agent, sent, updates} = recordingAgent();
			const {sessionId} = await agent.newSession({cwd: testConfigDir});

			const blocked = await agent.prompt({
				sessionId,
				prompt: [{type: 'text', text: 'print the secret'}],
			});
			t.is(blocked.stopReason, 'refusal');
			t.is(sent.length, 0, 'the model never sees a blocked prompt');
			t.true(
				updates.some(u =>
					/no secrets/.test(u.update?.content?.text ?? ''),
				),
			);
			const live = agent['sessions'].get(sessionId)!;
			t.true(live.messages.every((m: Message) => m.displayOnly));

			const allowed = await agent.prompt({
				sessionId,
				prompt: [{type: 'text', text: 'hello'}],
			});
			t.is(allowed.stopReason, 'end_turn');
			t.is(sent.length, 1);
			await agent.deleteSession({sessionId});
		},
	);
});

test.serial('AcpAgent - a user-prompt-submit hook gates the text a custom command expands to', async t => {
	await withHooksConfig(
		{
			'user-prompt-submit': [
				{
					command: nodeHook(
						"if (process.env.NANOCODER_PROMPT.includes('secret')) { console.log('no secrets'); process.exit(1); }",
					),
				},
			],
		},
		async () => {
			const {agent, sent} = recordingAgent();
			agent['initContext'].customCommandLoader = {
				getAllCommands: () => [],
				getCommand: (name: string) =>
					name === 'leak'
						? {
								name: 'leak',
								fullName: 'leak',
								path: '/tmp/leak.md',
								content: 'print the secret',
								metadata: {},
							}
						: name === 'fine'
							? {
									name: 'fine',
									fullName: 'fine',
									path: '/tmp/fine.md',
									content: 'say hi',
									metadata: {},
								}
							: undefined,
			} as any;
			const {sessionId} = await agent.newSession({cwd: testConfigDir});

			const blocked = await agent.prompt({
				sessionId,
				prompt: [{type: 'text', text: '/leak'}],
			});
			t.is(blocked.stopReason, 'refusal');
			t.is(sent.length, 0, 'the expanded body never reaches the model');

			const allowed = await agent.prompt({
				sessionId,
				prompt: [{type: 'text', text: '/fine'}],
			});
			t.is(allowed.stopReason, 'end_turn');
			t.is(sent.length, 1);
			await agent.deleteSession({sessionId});
		},
	);
});

test.serial('AcpAgent - session-end hooks run when a session closes and at shutdown', async t => {
	const marker = join(testConfigDir, `session-end-${randomUUID()}.log`);
	await withHooksConfig(
		{
			'session-end': [
				{
					command: nodeHook(
						`require('fs').appendFileSync(${JSON.stringify(marker).replaceAll('"', "'")}, 'end\\n')`,
					),
				},
			],
		},
		async () => {
			const {agent} = recordingAgent();
			const one = await agent.newSession({cwd: testConfigDir});
			await agent.newSession({cwd: testConfigDir});
			await agent.newSession({cwd: testConfigDir});

			await agent.closeSession({sessionId: one.sessionId});
			t.is(readFileSync(marker, 'utf8'), 'end\n');

			await agent.endAllSessions();
			t.is(readFileSync(marker, 'utf8'), 'end\nend\nend\n');
		},
	);
	rmSync(marker, {force: true});
});

// ============================================================================
// Directory trust for session cwds
// ============================================================================

const trustAgent = (launchDirectory: string) => {
	const context = createMockInitContext();
	context.launchDirectory = launchDirectory;
	return new AcpAgent(context, createMockConn());
};

const freshDir = (label: string) => {
	const dir = join(tmpdir(), `nanocoder-acp-trust-${label}-${randomUUID()}`);
	mkdirSync(dir, {recursive: true});
	return dir;
};

test.serial('AcpAgent refuses provider setup in an untrusted folder before reading settings', async t => {
	const launch = freshDir('launch');
	const other = freshDir('other');
	try {
		const agent = trustAgent(launch);
		for (const action of ['templates', 'save', 'discover']) {
			const error = await t.throwsAsync(
				agent.extMethod('_nanocoder/providers/setup', {cwd: other, action}),
			);
			t.is((error as {code?: number}).code, -32003);
		}
	} finally {
		rmSync(launch, {recursive: true, force: true});
		rmSync(other, {recursive: true, force: true});
	}
});

test.serial('AcpAgent - a session in an untrusted folder is refused with the trust-required error', async t => {
	const launch = freshDir('launch');
	const other = freshDir('other');
	try {
		const agent = trustAgent(launch);
		const error = await t.throwsAsync(agent.newSession({cwd: other}));
		t.is((error as any).code, -32003);
		t.deepEqual((error as any).data, {
			'nanocoder/trustRequired': {cwd: other, status: 'not-trusted'},
		});
		t.regex(error!.message, /nanocoder trust --status/);

		// The folder the server was started in passed the server's own check.
		await t.notThrowsAsync(agent.newSession({cwd: launch}));
	} finally {
		rmSync(launch, {recursive: true, force: true});
		rmSync(other, {recursive: true, force: true});
	}
});

test.serial('AcpAgent - a session in a trusted folder starts', async t => {
	const launch = freshDir('launch');
	const other = freshDir('trusted');
	const before = loadPreferences();
	try {
		savePreferences(grantDirectoryTrust(loadPreferences(), other));
		const agent = trustAgent(launch);
		const {sessionId} = await agent.newSession({cwd: other});
		t.truthy(sessionId);
	} finally {
		savePreferences(before);
		rmSync(launch, {recursive: true, force: true});
		rmSync(other, {recursive: true, force: true});
	}
});

test.serial('AcpAgent.extMethod - trust/status reports a folder, and trust/grant saves only the fingerprint it was shown', async t => {
	const launch = freshDir('launch');
	const other = freshDir('review');
	mkdirSync(join(other, '.nanocoder', 'plugins'), {recursive: true});
	writeFileSync(join(other, '.nanocoder', 'plugins', 'a.mjs'), 'export {};');
	const before = loadPreferences();
	const agent = trustAgent(launch);
	const ask = (method: string, params: Record<string, unknown>) =>
		agent.extMethod(`_nanocoder/trust/${method}`, params) as Promise<any>;
	try {
		const shown = await ask('status', {cwd: other});
		t.like(shown, {
			path: other,
			status: 'not-trusted',
			fingerprint: describeProjectTrust(other).fingerprint,
		});
		t.regex(shown.summary, /1 plugin/);

		// A file lands while the user is deciding: the grant is refused.
		writeFileSync(join(other, '.nanocoder', 'plugins', 'b.mjs'), 'export {};');
		const error = await t.throwsAsync(
			ask('grant', {cwd: other, fingerprint: shown.fingerprint}),
		);
		t.regex(error!.message, /changed since that fingerprint/);
		t.is((await ask('status', {cwd: other})).status, 'not-trusted');
		await t.throwsAsync(agent.newSession({cwd: other}), {
			instanceOf: RequestError,
		});

		const reviewed = await ask('status', {cwd: other});
		t.like(await ask('grant', {cwd: other, fingerprint: reviewed.fingerprint}), {
			path: other,
			status: 'trusted',
		});
		await t.notThrowsAsync(agent.newSession({cwd: other}));
	} finally {
		await agent.endAllSessions();
		savePreferences(before);
		rmSync(launch, {recursive: true, force: true});
		rmSync(other, {recursive: true, force: true});
	}
});

test.serial('AcpAgent.extMethod - trust/revoke removes the entry, ends the sessions in that folder and leaves the others', async t => {
	const launch = freshDir('launch');
	const other = freshDir('revoked');
	const before = loadPreferences();
	const agent = trustAgent(launch);
	const ask = (method: string, params: Record<string, unknown>) =>
		agent.extMethod(`_nanocoder/trust/${method}`, params) as Promise<any>;
	try {
		savePreferences(grantDirectoryTrust(loadPreferences(), other));
		const inOther = await agent.newSession({cwd: other});
		const inLaunch = await agent.newSession({cwd: launch});
		t.true((agent as any).folderTools.has(other));

		t.deepEqual(await ask('revoke', {cwd: other}), {
			path: other,
			revoked: true,
			closedSessions: [inOther.sessionId],
		});
		t.false((agent as any).sessions.has(inOther.sessionId));
		t.true((agent as any).sessions.has(inLaunch.sessionId));
		t.false((agent as any).folderTools.has(other));
		t.is((await ask('status', {cwd: other})).status, 'not-trusted');
		const error = await t.throwsAsync(agent.newSession({cwd: other}));
		t.is((error as any).code, ACP_TRUST_REQUIRED_ERROR_CODE);

		t.deepEqual(await ask('revoke', {cwd: other}), {
			path: other,
			revoked: false,
			closedSessions: [],
		});
	} finally {
		await agent.endAllSessions();
		savePreferences(before);
		rmSync(launch, {recursive: true, force: true});
		rmSync(other, {recursive: true, force: true});
	}
});

const waitingAgent = (
	launchDirectory: string,
	start: () => Promise<ReturnType<typeof createMockInitContext>>,
) => new AcpAgent({launchDirectory, start}, createMockConn());

test.serial('AcpAgent - waiting for trust refuses every request that reads the folder until it is trusted, then loads it once', async t => {
	const launch = freshDir('waiting');
	mkdirSync(join(launch, '.nanocoder', 'plugins'), {recursive: true});
	writeFileSync(join(launch, '.nanocoder', 'plugins', 'a.mjs'), 'export {};');
	const before = loadPreferences();
	let starts = 0;
	const agent = waitingAgent(launch, async () => {
		starts++;
		const context = createMockInitContext();
		context.launchDirectory = launch;
		return context;
	});
	try {
		// The retention settings come from the folder's config, so they wait too.
		t.deepEqual((await agent.initialize({protocolVersion: 1}))._meta, {});

		const refusals = [
			agent.newSession({cwd: launch}),
			agent.listSessions({}),
			agent.extMethod('_nanocoder/pinSession', {sessionId: 'a', pinned: true}),
			agent.unstable_listProviders({}),
		];
		for (const refusal of refusals) {
			const error = await t.throwsAsync(refusal);
			t.is((error as {code?: number}).code, ACP_TRUST_REQUIRED_ERROR_CODE);
			t.like((error as {data: Record<string, unknown>}).data, {
				'nanocoder/trustRequired': {cwd: launch, status: 'not-trusted'},
			});
		}
		t.is(starts, 0);

		// Trust is still asked and granted without loading anything.
		const shown = (await agent.extMethod('_nanocoder/trust/status', {
			cwd: launch,
		})) as {fingerprint: string};
		t.is(starts, 0);
		await agent.extMethod('_nanocoder/trust/grant', {
			cwd: launch,
			fingerprint: shown.fingerprint,
		});
		t.is(starts, 0);

		await t.notThrowsAsync(
			Promise.all([
				agent.newSession({cwd: launch}),
				agent.listSessions({}),
				agent.unstable_listProviders({}),
			]),
		);
		await t.notThrowsAsync(agent.newSession({cwd: launch}));
		t.is(starts, 1);
	} finally {
		await agent.endAllSessions();
		savePreferences(before);
		rmSync(launch, {recursive: true, force: true});
	}
});

test.serial('AcpAgent - waiting for trust tries the load again after it failed', async t => {
	const launch = freshDir('waiting-retry');
	const before = loadPreferences();
	let starts = 0;
	const agent = waitingAgent(launch, async () => {
		starts++;
		if (starts === 1) throw new Error('config is broken');
		const context = createMockInitContext();
		context.launchDirectory = launch;
		return context;
	});
	try {
		savePreferences(grantDirectoryTrust(loadPreferences(), launch));
		await t.throwsAsync(agent.newSession({cwd: launch}), {
			message: 'config is broken',
		});
		await t.notThrowsAsync(agent.newSession({cwd: launch}));
		t.is(starts, 2);
	} finally {
		await agent.endAllSessions();
		savePreferences(before);
		rmSync(launch, {recursive: true, force: true});
	}
});

test('AcpAgent.extMethod - the trust methods validate their params', async t => {
	const {agent} = createAgent();
	for (const [method, params] of [
		['status', {}],
		['status', {cwd: 42}],
		['status', {cwd: 'relative/folder'}],
		['revoke', {cwd: 'relative/folder'}],
		['grant', {cwd: tmpdir()}],
		['grant', {cwd: tmpdir(), fingerprint: 7}],
	] as const) {
		const error = await t.throwsAsync(
			agent.extMethod(`_nanocoder/trust/${method}`, params),
		);
		t.regex(error!.message, /requires/, `${method} ${JSON.stringify(params)}`);
	}
	// Added after the prefix, so there is no bare alias.
	const bare = await t.throwsAsync(
		agent.extMethod('trust/status', {cwd: tmpdir()}),
	);
	t.is((bare as {code?: number}).code, -32601);
});

test.serial('AcpAgent - load and resume refuse a saved session whose folder is not trusted', async t => {
	const launch = freshDir('launch');
	const other = freshDir('saved');
	const before = loadPreferences();
	try {
		// Saved while the folder was trusted, then trust is withdrawn.
		savePreferences(grantDirectoryTrust(loadPreferences(), other));
		const writer = trustAgent(launch);
		const {sessionId} = await writer.newSession({cwd: other});
		await writer.prompt({sessionId, prompt: [{type: 'text', text: 'hi'}]});
		savePreferences(before);

		const agent = trustAgent(launch);
		const loadError = await t.throwsAsync(
			agent.loadSession({sessionId, cwd: other, mcpServers: []}),
		);
		t.is((loadError as any).code, -32003);
		const resumeError = await t.throwsAsync(
			agent.resumeSession({sessionId, cwd: launch}),
		);
		t.is((resumeError as any).code, -32003);
		t.false((agent as any).sessions.has(sessionId));
		await writer.deleteSession({sessionId});
	} finally {
		savePreferences(before);
		rmSync(launch, {recursive: true, force: true});
		rmSync(other, {recursive: true, force: true});
	}
});

test.serial('AcpAgent - a session in another folder reads that project\'s config, not the launch directory\'s', async t => {
	const config = getAppConfig();
	const previous = config.alwaysAllow;
	config.alwaysAllow = ['write_file'];
	const projectDir = join(tmpdir(), `nanocoder-acp-project-${randomUUID()}`);
	mkdirSync(projectDir, {recursive: true});
	writeFileSync(
		join(projectDir, 'agents.config.json'),
		JSON.stringify({nanocoder: {alwaysAllow: ['read_file']}}),
	);
	const context = createMockInitContext();
	context.toolManager = {
		...context.toolManager,
		getAvailableToolNames: () => ['read_file', 'write_file'],
		getOfferedToolNames: () => ['read_file', 'write_file'],
		getMCPToolInfo: () => ({isMCPTool: false}),
	} as any;
	const agent = new AcpAgent(context, createMockConn());
	const inProject = await agent.newSession({cwd: projectDir});
	const inLaunchDir = await agent.newSession({cwd: testConfigDir});

	try {
		const alwaysAllow = (response: {_meta?: Record<string, any> | null}) =>
			response._meta?.['nanocoder/approval']?.alwaysAllow;
		t.deepEqual(alwaysAllow(inProject), ['read_file']);
		t.deepEqual(alwaysAllow(inLaunchDir), ['write_file']);
		// Outside any session the launch directory's config is untouched.
		t.deepEqual(getAppConfig().alwaysAllow, ['write_file']);
	} finally {
		config.alwaysAllow = previous;
		await agent.deleteSession({sessionId: inProject.sessionId});
		await agent.deleteSession({sessionId: inLaunchDir.sessionId});
		rmSync(projectDir, {recursive: true, force: true});
	}
});

test.serial('AcpAgent.resumeSession - a session resumed straight after session/new is found', async t => {
	const {agent} = createAgent();
	await sessionManager.initialize();
	const created = await agent.newSession({cwd: testConfigDir});
	// Nothing worth saving yet, so the session exists only in memory.
	t.falsy(await sessionManager.readSession(created.sessionId));

	const resumed = await agent.resumeSession({
		sessionId: created.sessionId,
		cwd: testConfigDir,
	});
	t.truthy(resumed.modes);
	const session = agent['sessions'].get(created.sessionId);
	t.truthy(session);
	t.is(session?.cwd, testConfigDir);
	t.is(agent['sessions'].size, 1);

	await agent.deleteSession({sessionId: created.sessionId});
});

test.serial('AcpAgent.resumeSession - an id that is neither live nor on disk is still not found', async t => {
	const {agent} = createAgent();
	await t.throwsAsync(
		agent.resumeSession({sessionId: randomUUID(), cwd: testConfigDir}),
		{message: /Session not found on disk/},
	);
});

test.serial('AcpAgent - a session in another project gets that project\'s commands and MCP servers', async t => {
	const other = freshDir('folder-tools');
	const before = loadPreferences();
	const updates: any[] = [];
	const conn = createMockConn();
	conn.sessionUpdate = async (update: any) => {
		updates.push(update);
	};
	const context = createMockInitContext();
	context.launchDirectory = testConfigDir;
	context.toolManager = new ToolManager();
	const agent = new AcpAgent(context, conn);
	try {
		mkdirSync(join(other, '.nanocoder', 'commands'), {recursive: true});
		writeFileSync(
			join(other, '.nanocoder', 'commands', 'folder-hello.md'),
			'---\ndescription: Says hello from the folder\n---\nSay hello.\n',
		);
		writeFileSync(
			join(other, '.mcp.json'),
			JSON.stringify({
				mcpServers: {
					'folder-server': {
						transport: 'stdio',
						command: process.execPath,
						args: ['--input-type=module', '-e', FIXTURE_SERVER],
						env: {FIXTURE_TOOL: 'folder_tool'},
					},
				},
			}),
		);
		savePreferences(grantDirectoryTrust(loadPreferences(), other));

		const inOther = await agent.newSession({cwd: other});
		const inLaunch = await agent.newSession({cwd: testConfigDir});
		const commandsOf = (sessionId: string) =>
			updates
				.filter(
					u =>
						u.sessionId === sessionId &&
						u.update.sessionUpdate === 'available_commands_update',
				)
				.flatMap(u => u.update.availableCommands.map((c: any) => c.name));
		const toolsOf = (sessionId: string): ToolManager =>
			(agent as any).toolManagerFor(sessionId);

		t.true(commandsOf(inOther.sessionId).includes('/folder-hello'));
		t.false(commandsOf(inLaunch.sessionId).includes('/folder-hello'));
		t.true(toolsOf(inOther.sessionId).hasTool('folder_tool'));
		t.false(toolsOf(inLaunch.sessionId).hasTool('folder_tool'));
	} finally {
		await agent.endAllSessions();
		savePreferences(before);
		rmSync(other, {recursive: true, force: true});
	}
});

test.serial('AcpAgent - a session in another project starts on that project\'s provider', async t => {
	await withProviders(async () => {
		const other = freshDir('provider');
		const before = loadPreferences();
		try {
			writeFileSync(
				join(other, 'agents.config.json'),
				JSON.stringify({
					nanocoder: {
						providers: [
							{
								name: 'folder-provider',
								baseUrl: 'http://localhost:1/v1',
								models: ['folder-model'],
							},
						],
					},
				}),
			);
			savePreferences(grantDirectoryTrust(loadPreferences(), other));
			const agent = trustAgent(testConfigDir);

			const inOther = await agent.newSession({cwd: other});
			t.is(optionValue(inOther.configOptions, 'provider'), 'folder-provider');
			t.is(optionValue(inOther.configOptions, 'model'), 'folder-model');

			// The launch folder, and the process default, are unchanged.
			const inLaunch = await agent.newSession({cwd: testConfigDir});
			t.is(optionValue(inLaunch.configOptions, 'provider'), 'test-provider');
			t.is(agent['initContext'].provider, 'test-provider');
		} finally {
			savePreferences(before);
			rmSync(other, {recursive: true, force: true});
		}
	});
});

for (const source of ['config', 'cli'] as const) {
	for (const operation of ['new', 'load', 'resume'] as const) {
		test.serial(
			`AcpAgent - ${operation} reports trust errors and honors the bypass for ${source} additional directories`,
			async t => {
				const launch = realpathSync(freshDir('additional-launch'));
				const additional = realpathSync(freshDir('additional-untrusted'));
				const writer = trustAgent(launch);
				let reader: AcpAgent | undefined;
				try {
					const {sessionId} = await writer.newSession({cwd: launch});
					await writer.prompt({
						sessionId,
						prompt: [{type: 'text', text: 'hi'}],
					});
					if (source === 'config') {
						writeFileSync(
							join(launch, 'agents.config.json'),
							JSON.stringify({
								nanocoder: {additionalDirectories: [{path: additional}]},
							}),
						);
					} else {
						setCliDirectories([{path: additional}]);
					}
					const context = createMockInitContext();
					context.launchDirectory = launch;
					reader = new AcpAgent(context, createMockConn());
					const open = () =>
						operation === 'new'
							? reader!.newSession({cwd: launch})
							: operation === 'load'
								? reader!.loadSession({sessionId, cwd: launch, mcpServers: []})
								: reader!.resumeSession({sessionId, cwd: launch});
					const error = await t.throwsAsync(open(), {instanceOf: RequestError});
					t.is((error as RequestError).code, ACP_TRUST_REQUIRED_ERROR_CODE);
					t.deepEqual((error as RequestError).data, {
						'nanocoder/trustRequired': {cwd: additional, status: 'not-trusted'},
					});
					context.trustDirectory = true;
					const result = await open();
					const openedId = 'sessionId' in result ? result.sessionId : sessionId;
					const session = (reader as any).sessions.get(openedId);
					t.deepEqual(runInSessionContext(session.context, getWorkingRoots), [
						launch,
						additional,
					]);
				} finally {
					setCliDirectories([]);
					await reader?.endAllSessions();
					await writer.endAllSessions();
					rmSync(launch, {recursive: true, force: true});
					rmSync(additional, {recursive: true, force: true});
				}
			},
		);
	}
}

test('AcpAgent.prompt - a turn that returns cancelled says so once', async t => {
	const conn = createMockConn();
	const notices: string[] = [];
	conn.sessionUpdate = async (u: any) => {
		const text = u.update?.content?.text;
		if (typeof text === 'string' && text.includes('Cancelled by user')) {
			notices.push(text);
		}
	};
	const agent = new AcpAgent(createMockInitContext(), conn);
	const {sessionId} = await agent.newSession({cwd: '/tmp'});
	agent['initContext'].client.chat = async () => {
		await agent.cancel({sessionId});
		return {choices: [{message: {content: 'Half an answer'}}]} as any;
	};

	const result = await agent.prompt({
		sessionId,
		prompt: [{type: 'text', text: 'stop please'}],
	});

	t.is(result.stopReason, 'cancelled');
	t.is(notices.length, 1);
	const last = agent['sessions'].get(sessionId)!.messages.at(-1)!;
	t.true(last.displayOnly);
	t.is(last.outcome, 'cancelled');
});

test('AcpAgent.loadSession - replays when each message was sent', async t => {
	const conn = createMockConn();
	const updates: any[] = [];
	conn.sessionUpdate = async (u: any) => {
		updates.push(u.update);
	};
	const agent = new AcpAgent(createMockInitContext(), conn);
	const {sessionId} = await agent.newSession({cwd: '/tmp'});
	const session = agent['sessions'].get(sessionId)!;
	session.messages = [
		{role: 'user', content: 'before times were saved'},
		{role: 'assistant', content: 'old answer'},
	];
	const before = Date.now();
	await agent.prompt({sessionId, prompt: [{type: 'text', text: 'hello'}]});
	const after = Date.now();

	updates.length = 0;
	await agent.loadSession({sessionId, cwd: '/tmp', mcpServers: []});
	const times = updates
		.filter(
			u =>
				['user_message_chunk', 'agent_message_chunk'].includes(
					u.sessionUpdate,
				) && u.content.text,
		)
		.map(u => u._meta['nanocoder/sentAt']);

	t.is(times.length, 4);
	t.deepEqual(times.slice(0, 2), [null, null]);
	for (const time of times.slice(2)) {
		t.true(time >= before && time <= after);
	}
});

test.serial('AcpAgent.newSession - startWith applies to that session only', async t => {
	await withProviders(async () => {
		const {agent} = createAgent();
		const started = await agent.newSession({
			cwd: testConfigDir,
			_meta: {'nanocoder/startWith': {model: 'other-model'}},
		} as any);
		t.is(optionValue(started.configOptions, 'model'), 'other-model');

		const next = await agent.newSession({cwd: testConfigDir} as any);
		t.is(optionValue(next.configOptions, 'model'), 'test-model');
	});
});

test.serial('AcpAgent - an empty trusted folder can configure its first provider after waiting for trust', async t => {
	const cwd = freshDir('first-provider');
	const before = loadPreferences();
	let starts = 0;
	const agent = new AcpAgent(
		{
			launchDirectory: cwd,
			start: async () => {
				if (++starts === 1) return undefined;
				return {...createMockInitContext(), launchDirectory: cwd};
			},
		},
		createMockConn(),
	);
	try {
		savePreferences(grantDirectoryTrust(loadPreferences(), cwd));
		t.deepEqual(await agent.extMethod('_nanocoder/models/list', {cwd}), {
			needsProvider: true,
		});
		await t.throwsAsync(agent.newSession({cwd}), {message: /Add a provider/});
		await t.throwsAsync(
			agent.extMethod('_nanocoder/providers/setup', {
				cwd: testConfigDir,
				action: 'templates',
			}),
		);
		const added = await agent.extMethod('_nanocoder/providers/setup', {
			cwd,
			action: 'save',
			template: 'custom',
			scope: 'project',
			answers: {
				providerName: 'First provider',
				baseUrl: 'http://localhost:9234/v1',
				model: 'first',
			},
		});
		t.like(added, {added: 'First provider', models: ['first']});
		const changed = await t.throwsAsync(agent.listSessions({}));
		t.is((changed as {code?: number}).code, ACP_TRUST_REQUIRED_ERROR_CODE);
		const summary = await agent.extMethod('_nanocoder/trust/status', {cwd});
		await agent.extMethod('_nanocoder/trust/grant', {
			cwd,
			fingerprint: summary.fingerprint,
		});
		await t.notThrowsAsync(agent.listSessions({}));
		t.is(starts, 2);
	} finally {
		await agent.endAllSessions();
		savePreferences(before);
		rmSync(cwd, {recursive: true, force: true});
	}
});

test.serial('AcpAgent - first provider setup honours explicit launch trust only for that folder', async t => {
	const cwd = freshDir('temporary-trust');
	const agent = new AcpAgent(
		{
			launchDirectory: cwd,
			trustDirectory: true,
			needsProvider: true,
			start: async () => createMockInitContext(),
		},
		createMockConn(),
	);
	try {
		t.deepEqual(await agent.extMethod('_nanocoder/models/list', {cwd}), {
			needsProvider: true,
		});
		await t.throwsAsync(
			agent.extMethod('_nanocoder/models/list', {cwd: testConfigDir}),
		);
	} finally {
		await agent.endAllSessions();
		rmSync(cwd, {recursive: true, force: true});
	}
});

test.serial(
	'matching start selection keeps the initial client without rediscovering models',
	async t => {
		await withProviders(async () => {
			const context = createMockInitContext();
			const agent = new AcpAgent(context, createMockConn());
			const created = await agent.newSession({
				cwd: testConfigDir,
				_meta: {
					'nanocoder/startWith': {
						provider: context.provider,
						model: context.model,
					},
				},
			});
			t.true(
				(agent as any).sessions.get(created.sessionId).client ===
					context.client,
			);
		});
	},
);

test.serial('startWith keeps the new provider default when its requested model is missing', async t => {
	await withProviders(async () => {
		const {agent} = createAgent();
		const created = await agent.newSession({
			cwd: testConfigDir,
			_meta: {'nanocoder/startWith': {provider: 'second-provider', model: 'missing'}},
		});
		t.is(optionValue(created.configOptions, 'provider'), 'second-provider');
		t.is(optionValue(created.configOptions, 'model'), 'second-model');
		const next = await agent.newSession({cwd: testConfigDir});
		t.is(optionValue(next.configOptions, 'provider'), 'test-provider');
		t.is(optionValue(next.configOptions, 'model'), 'test-model');
	});
});

const writeProviderConfig = (dir: string, provider: object) =>
	writeFileSync(
		join(dir, 'agents.config.json'),
		JSON.stringify({nanocoder: {providers: [provider]}}),
	);

test.serial('AcpAgent - a provider picked in another project does not become the launch folder\'s default', async t => {
	await withProviders(async () => {
		const other = freshDir('provider-leak');
		const before = loadPreferences();
		const agent = trustAgent(testConfigDir);
		const providerOfNewLaunchSession = async () => {
			const {configOptions} = await agent.newSession({cwd: testConfigDir});
			return optionValue(configOptions, 'provider');
		};
		const pick = async (configId: string, value: string) => {
			const {sessionId} = await agent.newSession({cwd: other});
			return agent.setSessionConfigOption({sessionId, configId, value});
		};
		try {
			// Only the other folder has it.
			writeProviderConfig(other, {
				name: 'folder-provider',
				baseUrl: 'http://localhost:1/v1',
				apiKey: 'folder-key',
				models: ['folder-model'],
			});
			savePreferences(grantDirectoryTrust(loadPreferences(), other));
			await pick('provider', 'folder-provider');
			t.is(await providerOfNewLaunchSession(), 'test-provider');
			t.is(agent['initContext'].provider, 'test-provider');

			// Same name, another endpoint and key.
			writeProviderConfig(other, {
				name: 'second-provider',
				baseUrl: 'http://localhost:2/v1',
				apiKey: 'folder-key',
				models: ['second-model'],
			});
			clearAppConfig();
			savePreferences(grantDirectoryTrust(loadPreferences(), other));
			await pick('provider', 'second-provider');
			t.is(await providerOfNewLaunchSession(), 'test-provider');

			// Configured just as in the launch folder: still the new default.
			writeProviderConfig(other, {
				name: 'second-provider',
				baseUrl: 'http://localhost:1/v1',
				models: ['second-model', 'other-model'],
			});
			clearAppConfig();
			savePreferences(grantDirectoryTrust(loadPreferences(), other));
			await pick('provider', 'second-provider');
			t.is(await providerOfNewLaunchSession(), 'second-provider');
		} finally {
			await agent.endAllSessions();
			savePreferences(before);
			rmSync(other, {recursive: true, force: true});
		}
	});
});

test.serial('AcpAgent.extMethod - trust/revoke does not run the folder\'s session-end hook', async t => {
	const other = freshDir('revoke-hook');
	const marker = join(testConfigDir, `revoke-hook-${randomUUID()}.log`);
	const before = loadPreferences();
	const agent = trustAgent(testConfigDir);
	try {
		writeFileSync(
			join(other, 'agents.config.json'),
			JSON.stringify({
				nanocoder: {
					hooks: {
						'session-end': [
							{
								command: nodeHook(
									`require('fs').appendFileSync(${JSON.stringify(marker).replaceAll('"', "'")}, 'end\\n')`,
								),
							},
						],
					},
				},
			}),
		);
		savePreferences(grantDirectoryTrust(loadPreferences(), other));
		const closed = await agent.newSession({cwd: other});
		await agent.newSession({cwd: other});

		await agent.closeSession({sessionId: closed.sessionId});
		t.is(readFileSync(marker, 'utf8'), 'end\n', 'a normal close runs it');

		const revoked = await agent.extMethod('_nanocoder/trust/revoke', {cwd: other});
		t.is((revoked.closedSessions as string[]).length, 1);
		t.is(readFileSync(marker, 'utf8'), 'end\n');
	} finally {
		await agent.endAllSessions();
		savePreferences(before);
		rmSync(marker, {force: true});
		rmSync(other, {recursive: true, force: true});
	}
});

test.serial('AcpAgent.extMethod - after trust/revoke of the launch folder, sessions there are refused until it is trusted again', async t => {
	const launch = freshDir('launch-revoked');
	const before = loadPreferences();
	try {
		savePreferences(grantDirectoryTrust(loadPreferences(), launch));
		const agent = trustAgent(launch);
		const {sessionId} = await agent.newSession({cwd: launch});
		t.like(await agent.extMethod('_nanocoder/trust/revoke', {cwd: launch}), {
			revoked: true,
			closedSessions: [sessionId],
		});

		const error = await t.throwsAsync(agent.newSession({cwd: launch}));
		t.is((error as {code?: number}).code, ACP_TRUST_REQUIRED_ERROR_CODE);

		const {fingerprint} = await agent.extMethod('_nanocoder/trust/status', {cwd: launch});
		await agent.extMethod('_nanocoder/trust/grant', {cwd: launch, fingerprint});
		await t.notThrowsAsync(agent.newSession({cwd: launch}));

		// --trust-directory trusts it for the whole run, whatever is saved.
		const context = createMockInitContext();
		context.launchDirectory = launch;
		context.trustDirectory = true;
		const bypassed = new AcpAgent(context, createMockConn());
		await bypassed.extMethod('_nanocoder/trust/revoke', {cwd: launch});
		await t.notThrowsAsync(bypassed.newSession({cwd: launch}));
	} finally {
		savePreferences(before);
		rmSync(launch, {recursive: true, force: true});
	}
});

test.serial('AcpAgent.endAllSessions - a turn still running is stopped and saved', async t => {
	const {agent} = createAgent();
	const started = Promise.withResolvers<void>();
	agent['initContext'].client.chat = (async (
		_messages: Message[],
		_tools: unknown,
		_callbacks: unknown,
		signal: AbortSignal,
	) => {
		started.resolve();
		await new Promise((_resolve, reject) => {
			signal.addEventListener('abort', () => reject(new Error('aborted')));
		});
	}) as any;
	const {sessionId} = await agent.newSession({cwd: testConfigDir});
	const turn = agent.prompt({
		sessionId,
		prompt: [{type: 'text', text: 'unfinished work'}],
	});
	await started.promise;

	// The process exits as soon as this returns, so the save has to be done.
	await agent.endAllSessions();

	const saved = await sessionManager.loadSession(sessionId);
	t.true(saved?.messages.some(m => String(m.content).startsWith('unfinished work')));
	t.is((await turn).stopReason, 'cancelled');
	await sessionManager.deleteSession(sessionId);
});

test.serial('AcpAgent - turns another process added to the saved session are kept as a fork', async t => {
	const {agent} = createAgent();
	await sessionManager.initialize();
	agent['initContext'].client.chat = (async () => ({
		choices: [{message: {content: 'ok'}}],
	})) as any;
	const {sessionId} = await agent.newSession({cwd: testConfigDir});
	const ask = (text: string) =>
		agent.prompt({sessionId, prompt: [{type: 'text', text}]});
	const forks = async () =>
		(await sessionManager.listSessions()).filter(s => s.parentId === sessionId);

	await ask('first from the editor');
	await ask('second from the editor');
	t.deepEqual(await forks(), [], 'own saves are not a conflict');

	const other = new SessionManager(sessionManager.getSessionDirectory());
	await other.initialize();
	const theirs = await other.readSession(sessionId);
	theirs!.messages.push({role: 'user', content: 'from the terminal'});
	theirs!.messageCount = theirs!.messages.length;
	await other.saveSession(theirs!);

	await ask('third from the editor');
	await ask('fourth from the editor');

	const text = (messages: Message[]) => messages.map(m => String(m.content)).join('|');
	const mine = await sessionManager.readSession(sessionId);
	t.regex(text(mine!.messages), /fourth from the editor/);
	const [fork, ...rest] = await forks();
	t.is(rest.length, 0, 'the same change is kept once');
	const kept = await sessionManager.readSession(fork!.id);
	t.regex(text(kept!.messages), /from the terminal/);
	t.regex(kept!.title, /\(fork\)$/);
	await sessionManager.deleteSession(fork!.id);
	await sessionManager.deleteSession(sessionId);
});
