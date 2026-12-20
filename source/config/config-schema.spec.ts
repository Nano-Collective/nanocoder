import {readFileSync} from 'fs';
import {join} from 'path';
import test from 'ava';
import Ajv from 'ajv';

/*
 * Validates the committed schemas/agents.config.schema.json.
 *
 * The schema is the source-of-truth artefact generated from the DiskConfig
 * type. These tests assert both its structural integrity (that it stays in
 * sync with what the loader actually reads from agents.config.json) and that
 * a range of real configs validate as expected — catching the cases where a
 * hand-tuned schema, or one generated with the wrong flags, silently rejects
 * valid config or accepts keys the loader ignores.
 */

const schemaPath = join(process.cwd(), 'schemas/agents.config.schema.json');
const schema = JSON.parse(readFileSync(schemaPath, 'utf-8'));

const ajv = new Ajv({strict: false, allErrors: true});
const validate = ajv.compile(schema);

function assertValid(t: test.ExecutionContext, label: string, config: unknown) {
	const ok = validate(config);
	t.true(ok, `${label} should be valid. Errors: ${JSON.stringify(validate.errors)}`);
	t.deepEqual(validate.errors, null);
}

function assertInvalid(
	t: test.ExecutionContext,
	label: string,
	config: unknown,
) {
	const ok = validate(config);
	t.false(ok, `${label} should be invalid. Errors: ${JSON.stringify(validate.errors)}`);
}

// ---------------------------------------------------------------------------
// Root structure
// ---------------------------------------------------------------------------

test('empty config file is valid', t => {
	assertValid(t, 'empty object', {});
});

test('formatter match accepts a single glob or an array and requires a command', t => {
	for (const match of ['**/*.ts', ['**/*.ts', '**/*.tsx']]) {
		assertValid(t, 'formatter match', {nanocoder: {formatters: [
			{match, command: 'biome format --write "$FILE"'},
		]}});
	}
	assertInvalid(t, 'formatter missing command', {nanocoder: {formatters: [
		{match: '**/*.ts'},
	]}});
});

test('config with only $schema is valid', t => {
	assertValid(t, '$schema only', {
		$schema: 'https://raw.githubusercontent.com/Nano-Collective/nanocoder/main/schemas/agents.config.schema.json',
	});
});

test('empty nanocoder namespace is valid', t => {
	assertValid(t, 'nanocoder empty', {nanocoder: {}});
});

test('unknown root-level keys are rejected', t => {
	assertInvalid(t, 'bogus root key', {bogus: 1});
});

test('unknown top-level $schema type is rejected', t => {
	assertInvalid(t, 'numeric $schema', {nanocoder: {}, $schema: 42});
});

// ---------------------------------------------------------------------------
// DiskNanocoderConfig — key coverage and strictness
// ---------------------------------------------------------------------------

test('unknown key inside nanocoder namespace is rejected', t => {
	assertInvalid(t, 'bogus namespace key', {nanocoder: {bogus: 1}});
});

test('instructionFiles accepts filenames and rejects other shapes', t => {
	assertValid(t, 'instructionFiles list', {
		nanocoder: {instructionFiles: ['CLAUDE.md', '.cursorrules']},
	});
	assertInvalid(t, 'instructionFiles must be an array', {
		nanocoder: {instructionFiles: 'CLAUDE.md'},
	});
	assertInvalid(t, 'instructionFiles entries must be strings', {
		nanocoder: {instructionFiles: [42]},
	});
});

test('unknown key deep inside a sub-object is rejected (headless)', t => {
	assertInvalid(t, 'headless bogus', {
		nanocoder: {headless: {bogus: 1}},
	});
});

test('all documented nanocoder fields are accepted together', t => {
	assertValid(t, 'full valid config', {
		nanocoder: {
			defaultMode: 'plan',
			autoCompact: {threshold: 70},
			providers: [
				{
					name: 'OpenRouter',
					models: ['anthropic/claude-4.5-sonnet'],
					headers: {Authorization: 'Bearer ${TOKEN}'},
				},
			],
			alwaysAllow: ['execute_bash'],
			disabledTools: ['web_search'],
			permissions: {
				allow: ['execute_bash(git status)', 'read_file'],
				deny: ['execute_bash(rm *)'],
			},
			systemPrompt: {mode: 'append', content: 'Be terse.'},
			tune: {toolProfile: 'minimal', toolMode: 'xml'},
			modeProviders: {plan: {provider: 'OpenRouter', model: 'gpt-4o'}},
			nanocoderTools: {webSearch: {apiKey: 'sk-abc'}},
			headless: {maxTurns: 20},
			sandbox: true,
			autoCommit: true,
		},
	});
});

// ---------------------------------------------------------------------------
// defaultMode
// ---------------------------------------------------------------------------

test('defaultMode accepts every valid mode', t => {
	for (const mode of ['normal', 'auto-accept', 'yolo', 'plan', 'architect']) {
		assertValid(t, `defaultMode ${mode}`, {nanocoder: {defaultMode: mode}});
	}
});

test('defaultMode rejects an invalid mode', t => {
	assertInvalid(t, 'defaultMode smurf', {nanocoder: {defaultMode: 'smurf'}});
});

// ---------------------------------------------------------------------------
// autoCompact — the loader defaults each field, so none should be required
// ---------------------------------------------------------------------------

test('autoCompact partial object is valid', t => {
	assertValid(t, 'autoCompact {threshold only}', {
		nanocoder: {autoCompact: {threshold: 70}},
	});
	assertValid(t, 'autoCompact {enabled only}', {
		nanocoder: {autoCompact: {enabled: true}},
	});
});

test('autoCompact rejects unknown key', t => {
	assertInvalid(t, 'autoCompact bogus', {
		nanocoder: {autoCompact: {bogus: true}},
	});
});

// ---------------------------------------------------------------------------
// providers (ProviderConfig)
// ---------------------------------------------------------------------------

test('provider requires name and models', t => {
	assertInvalid(t, 'provider missing name', {
		nanocoder: {providers: [{models: ['a']}]},
	});
	assertInvalid(t, 'provider missing models', {
		nanocoder: {providers: [{name: 'OpenRouter'}]},
	});
	assertValid(t, 'provider minimal', {
		nanocoder: {providers: [{name: 'OpenRouter', models: ['a']}]},
	});
});

test('provider accepts type-specific extra keys (index signature)', t => {
	// ProviderConfig has [key: string]: unknown, so arbitrary keys are legal.
	assertValid(t, 'provider custom key', {
		nanocoder: {
			providers: [{name: 'x', models: ['a'], customProviderKey: 42}],
		},
	});
});

test('provider accepts headers/timeout/orgId used by the loader', t => {
	assertValid(t, 'provider loader-supported fields', {
		nanocoder: {
			providers: [
				{
					name: 'x',
					models: ['a'],
					headers: {Authorization: 'Bearer ${KEY}'},
					timeout: 60000,
					organizationId: 'org-1',
					baseUrl: 'https://api.example.com/v1',
					apiKey: '${API_KEY}',
				},
			],
		},
	});
});

test('provider accepts per-model pricing overrides and validates their shape', t => {
	assertValid(t, 'provider pricing', {
		nanocoder: {
			providers: [{
				name: 'gateway',
				models: ['team-model'],
				pricing: {
					'team-model': {
						input: 1.2,
						output: 4,
						cacheRead: 0.12,
						cacheWrite: 1.5,
						currency: 'USD',
					},
				},
			}],
		},
	});
	assertInvalid(t, 'provider pricing missing output', {
		nanocoder: {
			providers: [{name: 'gateway', models: ['team-model'], pricing: {
				'team-model': {input: 1},
			}}],
		},
	});
	assertInvalid(t, 'provider pricing unsupported currency', {
		nanocoder: {
			providers: [{name: 'gateway', models: ['team-model'], pricing: {
				'team-model': {input: 1, output: 2, currency: 'EUR'},
			}}],
		},
	});
});

test('provider contextWindows must map to numbers', t => {
	assertInvalid(t, 'contextWindows bad value', {
		nanocoder: {
			providers: [{name: 'x', models: ['a'], contextWindows: {gpt: 'big'}}],
		},
	});
});

// ---------------------------------------------------------------------------
// OpenRouter / RecordStringUnknown
// ---------------------------------------------------------------------------

test('provider and OpenRouter extraBody accept arbitrary keys', t => {
	assertValid(t, 'extraBody with content', {
		nanocoder: {
			providers: [
				{
					name: 'openrouter',
					models: ['a'],
					extraBody: {top_k: 20, nested: {ok: true}},
					openrouter: {extraBody: {custom_field: 'value', nested: {ok: true}}},
				},
			],
		},
	});
});

test('OpenRouterPlugin requires id', t => {
	assertInvalid(t, 'plugin missing id', {
		nanocoder: {
			providers: [
				{
					name: 'openrouter',
					models: ['a'],
					openrouter: {plugins: [{engine: 'middle-out'}]},
				},
			],
		},
	});
	assertValid(t, 'plugin with id', {
		nanocoder: {
			providers: [
				{
					name: 'openrouter',
					models: ['a'],
					openrouter: {plugins: [{id: 'context-compression', engine: 'middle-out'}]},
				},
			],
		},
	});
});

// ---------------------------------------------------------------------------
// lspServers
// ---------------------------------------------------------------------------

test('lspServers requires name, command, languages', t => {
	assertInvalid(t, 'lsp missing name', {
		nanocoder: {lspServers: [{command: 'c', languages: ['ts']}]},
	});
	assertInvalid(t, 'lsp missing command', {
		nanocoder: {lspServers: [{name: 'n', languages: ['ts']}]},
	});
	assertInvalid(t, 'lsp missing languages', {
		nanocoder: {lspServers: [{name: 'n', command: 'c'}]},
	});
	assertValid(t, 'lsp complete', {
		nanocoder: {lspServers: [{name: 'n', command: 'c', languages: ['ts']}]},
	});
});

test('lsp auto-discovery setting is optional and boolean', t => {
	assertValid(t, 'lsp auto-discovery enabled', {
		nanocoder: {lsp: {autoDiscover: true}},
	});
	assertValid(t, 'lsp auto-discovery disabled', {
		nanocoder: {lsp: {autoDiscover: false}},
	});
	assertInvalid(t, 'lsp auto-discovery must be boolean', {
		nanocoder: {lsp: {autoDiscover: 'off'}},
	});
	assertInvalid(t, 'lsp rejects unknown keys', {
		nanocoder: {lsp: {unknown: true}},
	});
});

// ---------------------------------------------------------------------------
// mcpServers: profile-only within agents.config.json
// ---------------------------------------------------------------------------

const withProfileServers = (mcpServers: unknown) => ({
	nanocoder: {profiles: {review: {mcpServers}}},
});

test('mcpServers is rejected outside a profile in agents.config.json', t => {
	assertInvalid(t, 'mcpServers at nanocoder level', {
		nanocoder: {mcpServers: {local: {command: 'node'}}},
	});
});

test('profile mcpServers accepts .mcp.json-style server definitions keyed by name', t => {
	assertValid(t, 'named profile with MCP servers', {
		nanocoder: {
			defaultProfile: 'review',
			profiles: {
				review: {
					mode: 'architect',
					retries: {maxEmptyTurns: 3},
					mcpServers: {
						local: {command: 'node', args: ['server.js']},
						worker: {transport: 'stdio', command: 'node'},
						docs: {
							transport: 'http',
							url: 'https://example.com/mcp',
							headers: {Authorization: '$DOCS_TOKEN'},
						},
						stream: {transport: 'websocket', url: 'wss://example.com/mcp'},
					},
				},
			},
		},
	});
});

for (const [label, server] of Object.entries({
	'default stdio without command': {},
	'default stdio with only a URL': {url: 'https://example.com/mcp'},
	'explicit stdio without command': {transport: 'stdio'},
	'http with a command but no URL': {transport: 'http', command: 'node'},
	'websocket without URL': {transport: 'websocket'},
	'default stdio with empty command': {command: ''},
	'explicit stdio with empty command': {transport: 'stdio', command: ''},
	'http with empty URL': {transport: 'http', url: ''},
	'websocket with empty URL': {transport: 'websocket', url: ''},
})) {
	test(`profile mcpServers rejects ${label}`, t => {
		assertInvalid(t, label, withProfileServers({example: server}));
	});
}

test('profile mcpServers rejects arrays and runtime-only server fields', t => {
	assertInvalid(
		t,
		'array',
		withProfileServers([{name: 'local', command: 'node'}]),
	);
	assertInvalid(
		t,
		'invalid transport',
		withProfileServers({local: {transport: 'sse', command: 'node'}}),
	);
	for (const [key, value] of Object.entries({
		name: 'local',
		source: 'profile',
		rawEnv: {},
		rawHeaders: {},
	})) {
		assertInvalid(
			t,
			`runtime-only field ${key}`,
			withProfileServers({local: {command: 'node', [key]: value}}),
		);
	}
});

// ---------------------------------------------------------------------------
// modeProviders
// ---------------------------------------------------------------------------

test('modeProviders accepts valid provider/model objects', t => {
	assertValid(t, 'modeProviders', {
		nanocoder: {modeProviders: {plan: {provider: 'x', model: 'y'}}},
	});
});

test('modeProviders value requires provider and model', t => {
	assertInvalid(t, 'modeProvider missing provider', {
		nanocoder: {modeProviders: {plan: {model: 'y'}}},
	});
});

test('modeProviders value rejects extra keys', t => {
	assertInvalid(t, 'modeProviders value has extra key', {
		nanocoder: {
			modeProviders: {plan: {provider: 'x', model: 'y', temperature: 0.7}},
		},
	});
});

test('modeProviders rejects unknown mode keys', t => {
	assertInvalid(t, 'modeProviders headless mode key', {
		nanocoder: {modeProviders: {headless: {provider: 'x', model: 'y'}}},
	});
	assertInvalid(t, 'modeProviders typo mode key', {
		nanocoder: {modeProviders: {plann: {provider: 'x', model: 'y'}}},
	});
});

test('modeProviders accepts all valid mode keys together', t => {
	assertValid(t, 'modeProviders all modes', {
		nanocoder: {
			modeProviders: {
				normal: {provider: 'a', model: 'b'},
				'auto-accept': {provider: 'a', model: 'b'},
				yolo: {provider: 'a', model: 'b'},
				plan: {provider: 'a', model: 'b'},
			},
		},
	});
});

// ---------------------------------------------------------------------------
// hooks (HooksConfig)
// ---------------------------------------------------------------------------

test('hooks accepts the documented example', t => {
	assertValid(t, 'hooks example', {
		nanocoder: {
			hooks: {
				'post-tool-use': [
					{
						matchTools: ['write_file', 'string_replace'],
						command: 'biome check --write "$NANOCODER_FILE"',
					},
				],
				'pre-tool-use': [
					{
						name: 'no-env',
						command: '.nanocoder/hooks/guard.sh',
						timeout: 5000,
					},
				],
				'session-start': [{command: 'git log --oneline -5'}],
			},
		},
	});
});

test('hooks accepts every lifecycle event', t => {
	const hooks = Object.fromEntries(
		Object.keys(schema.definitions.HooksConfig.properties).map(event => [
			event,
			[{command: 'true'}],
		]),
	);
	assertValid(t, 'hooks all events', {nanocoder: {hooks}});
});

test('hooks event list matches HOOK_EVENTS', t => {
	t.deepEqual(Object.keys(schema.definitions.HooksConfig.properties).sort(), [
		'post-tool-use',
		'pre-compact',
		'pre-tool-use',
		'session-end',
		'session-start',
		'subagent-end',
		'turn-end',
		'user-prompt-submit',
	]);
});

test('hooks rejects an unknown lifecycle event', t => {
	assertInvalid(t, 'unknown event', {
		nanocoder: {hooks: {'pre-tool-abuse': [{command: 'true'}]}},
	});
});

test('hook entry requires command', t => {
	assertInvalid(t, 'hook without command', {
		nanocoder: {hooks: {'pre-tool-use': [{name: 'no-command'}]}},
	});
});

test('hook entry rejects unknown keys', t => {
	assertInvalid(t, 'hook with bogus key', {
		nanocoder: {hooks: {'pre-tool-use': [{command: 'true', bogus: 1}]}},
	});
});

test('hook timeout must be a number', t => {
	assertInvalid(t, 'string timeout', {
		nanocoder: {hooks: {'pre-tool-use': [{command: 'true', timeout: '5s'}]}},
	});
});

test('hooks value must be an array', t => {
	assertInvalid(t, 'hooks object not array', {
		nanocoder: {hooks: {'pre-tool-use': {command: 'true'}}},
	});
});

// ---------------------------------------------------------------------------
// retries (RetryLimitsConfig)
// ---------------------------------------------------------------------------

test('retries partial object is valid (per-field defaults)', t => {
	assertValid(t, 'retries maxRepeatedToolCalls only', {
		nanocoder: {retries: {maxRepeatedToolCalls: 5}},
	});
	assertValid(t, 'retries full', {
		nanocoder: {
			retries: {
				maxRepeatedToolCalls: 3,
				maxEmptyTurns: 2,
				maxMalformedRetries: 2,
			},
		},
	});
});

test('empty retries object is valid (all loader defaults)', t => {
	assertValid(t, 'retries empty', {nanocoder: {retries: {}}});
});

test('retries rejects unknown key', t => {
	assertInvalid(t, 'retries bogus', {
		nanocoder: {retries: {bogus: 1}},
	});
});

test('RetryLimitsConfig requires no fields and exposes every retry cap', t => {
	const def = schema.definitions.RetryLimitsConfig;
	t.deepEqual(def.required, undefined);
	t.false(Object.values(def.properties).some((p: {required?: string[]}) => p.required));
	t.deepEqual(Object.keys(def.properties).sort(), [
		'maxCycleTurns',
		'maxEmptyTurns',
		'maxFailuresPerTarget',
		'maxMalformedRetries',
		'maxRepeatedToolCalls',
		'maxTruncatedTurns',
	]);
});

// ---------------------------------------------------------------------------
// root-level providers (legacy form read by loadProjectProviderConfigs)
// ---------------------------------------------------------------------------

test('legacy root-level providers form is valid', t => {
	assertValid(t, 'root providers', {
		providers: [{name: 'OpenRouter', models: ['anthropic/claude-4.5-sonnet']}],
	});
});

test('legacy root-level provider requires name and models', t => {
	assertInvalid(t, 'root provider missing models', {
		providers: [{name: 'OpenRouter'}],
	});
	assertInvalid(t, 'root provider missing name', {
		providers: [{models: ['a']}],
	});
});

test('root-level and nanocoder providers may be combined', t => {
	assertValid(t, 'both provider forms', {
		providers: [{name: 'Root', models: ['a']}],
		nanocoder: {providers: [{name: 'Nested', models: ['b']}]},
	});
});

// ---------------------------------------------------------------------------
// permissions
// ---------------------------------------------------------------------------

test('permissions accepts allow and deny rule lists', t => {
	assertValid(t, 'permissions both lists', {
		nanocoder: {
			permissions: {
				allow: ['execute_bash(git status)', 'read_file'],
				deny: ['execute_bash(rm -rf *)'],
			},
		},
	});
	assertValid(t, 'permissions allow only', {
		nanocoder: {permissions: {allow: ['execute_bash']}},
	});
	assertValid(t, 'permissions deny only', {
		nanocoder: {permissions: {deny: ['execute_bash']}},
	});
});

test('permissions rules must be strings', t => {
	assertInvalid(t, 'permissions non-string allow', {
		nanocoder: {permissions: {allow: [42]}},
	});
	assertInvalid(t, 'permissions non-string deny', {
		nanocoder: {permissions: {deny: ['execute_bash', false]}},
	});
});

test('permissions rejects unknown keys and non-object forms', t => {
	assertInvalid(t, 'permissions bogus key', {
		nanocoder: {permissions: {bogus: []}},
	});
	assertInvalid(t, 'permissions string form', {
		nanocoder: {permissions: 'execute_bash'},
	});
});

// ---------------------------------------------------------------------------
// structural integrity against the type
// ---------------------------------------------------------------------------

test('root wraps under nanocoder and declares $schema', t => {
	t.is(schema.type, 'object');
	t.deepEqual(
		Object.keys(schema.properties).sort(),
		['$schema', 'nanocoder', 'providers'].sort(),
	);
	t.is(schema.properties.nanocoder.$ref, '#/definitions/DiskNanocoderConfig');
	t.is(schema.additionalProperties, false);
});

test('DiskNanocoderConfig exposes every on-disk key', t => {
	const props = Object.keys(schema.definitions.DiskNanocoderConfig.properties);
	const expected = [
		'providers',
		'defaultMode',
		'autoCompact',
		'tune',
		'headless',
		'lsp',
		'lspServers',
		'alwaysAllow',
		'disabledTools',
		'permissions',
		'systemPrompt',
		'nanocoderTools',
		'modeProviders',
		'retries',
		'hooks',
		'sandbox',
		'autoCommit',
		'firewall',
		'verify',
	];
	for (const key of expected) {
		t.true(
			props.includes(key),
			`DiskNanocoderConfig should expose "${key}" (added to the on-disk type but missing from the schema?)`,
		);
	}
	// Preferences-only keys are outside the agents.config.json schema.
	for (const absent of ['notifications', 'sessions', 'paste']) {
		t.false(
			props.includes(absent),
			`"${absent}" lives in nanocoder-preferences.json and should not appear in the agents.config.json schema`,
		);
	}
	t.is(schema.definitions.DiskNanocoderConfig.additionalProperties, false);
});

// The loader is the real contract: a key it reads from agents.config.json but
// the DiskNanocoderConfig type lacks gets `additionalProperties: false` in the
// generated schema, so editors flag a documented, working key as an error.
// Enumerate what the loader actually reads, straight from its source, so a new
// loader key fails here until the type (and the regenerated schema) catches up.
function loaderReadKeys(): Map<string, Set<string>> {
	const loaderSource = readFileSync(
		join(process.cwd(), 'source/config/index.ts'),
		'utf-8',
	);
	const blocks = loaderSource
		.split(/loadHierarchicalConfig\(/)
		.slice(1)
		.filter(block => /^\s*cwd,\s*'agents\.config\.json'/.test(block));
	const keys = new Map<string, Set<string>>();
	for (const block of blocks) {
		for (const match of block.matchAll(
			/const (\w+) = config\.nanocoder\?\.(\w+);/g,
		)) {
			const [, variable, key] = match;
			const subKeys = keys.get(key) ?? new Set<string>();
			for (const sub of block.matchAll(
				new RegExp(`\\b${variable}\\.(\\w+)`, 'g'),
			)) {
				subKeys.add(sub[1]);
			}
			keys.set(key, subKeys);
		}
	}
	return keys;
}

function resolveRef(node: {$ref?: string}): Record<string, unknown> {
	if (node.$ref) {
		return schema.definitions[node.$ref.replace('#/definitions/', '')];
	}
	return node as Record<string, unknown>;
}

test('every agents.config.json key the loader reads is in the schema', t => {
	const keys = loaderReadKeys();
	// Sanity check the scraper itself, so a refactor of the loader cannot
	// quietly turn this test into a no-op.
	for (const known of ['autoCompact', 'retries', 'sandbox', 'verify']) {
		t.true(keys.has(known), `loader scrape should find "${known}"`);
	}
	const props = schema.definitions.DiskNanocoderConfig.properties;
	for (const [key, subKeys] of keys) {
		t.truthy(
			props[key],
			`the loader reads nanocoder.${key} but DiskNanocoderConfig does not declare it (add it to source/types/config.ts and run pnpm generate:schema)`,
		);
		if (!props[key]) continue;
		const sub = resolveRef(props[key]);
		if (sub.type !== 'object' || !sub.properties) continue;
		const subProps = sub.properties as Record<string, unknown>;
		for (const subKey of subKeys) {
			t.truthy(
				subProps[subKey],
				`the loader reads nanocoder.${key}.${subKey} but the schema does not declare it`,
			);
		}
	}
});

test('verify policy validates, and rejects an unknown trust level', t => {
	assertValid(t, 'verify policy', {
		nanocoder: {
			verify: {
				trustLevel: 'auto-fix',
				pollIntervalMs: 30000,
				maxPollIntervalMs: 300000,
			},
		},
	});
	assertInvalid(t, 'verify trustLevel typo', {
		nanocoder: {verify: {trustLevel: 'yolo'}},
	});
});

test('definition names are clean (no TypeScript generics)', t => {
	for (const name of Object.keys(schema.definitions)) {
		for (const pattern of ['<', '>', '%3C', '%3E']) {
			t.false(
				name.includes(pattern),
				`Definition "${name}" contains "${pattern}"`,
			);
		}
	}
});

test('ProviderConfig requires name and models in the schema', t => {
	const def = schema.definitions.ProviderConfig;
	t.deepEqual([...(def.required ?? [])].sort(), ['models', 'name']);
});

test('MCPServerConfig is not in the agents.config.json schema', t => {
	// Including it would also leak the loader-internal rawEnv/rawHeaders/source fields.
	t.is(schema.definitions.MCPServerConfig, undefined);
});

test('RecordStringString maps to additionalProperties of type string', t => {
	const def = schema.definitions.RecordStringString;
	t.deepEqual(def.additionalProperties, {type: 'string'});
});

test('additional directories accept paths and read-only modes and reject malformed entries', t => {
 assertValid(t, 'additional directories', {nanocoder: {additionalDirectories: ['../lib', {path: '../docs', mode: 'read-only'}]}});
 assertInvalid(t, 'unknown directory mode', {nanocoder: {additionalDirectories: [{path: '../docs', mode: 'write'}]}});
 assertInvalid(t, 'missing directory path', {nanocoder: {additionalDirectories: [{mode: 'read-only'}]}});
});
