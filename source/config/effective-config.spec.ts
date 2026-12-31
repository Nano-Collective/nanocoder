import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'ava';
import {DEFAULT_INSTRUCTION_FILES} from '@/types/config';
import {runConfigCli} from './config-cli';
import {
	type EffectiveConfig,
	findEntries,
	redactValue,
	resolveEffectiveConfig,
	selectOverrides,
} from './effective-config';
import {
	clearAppConfig,
	DEFAULT_SESSION_CONFIG,
	getAppConfig,
	reloadAppConfig,
} from './index';
import {resetPreferencesCache} from './preferences';
import {clearProfileCache} from './profile';

console.log(`\neffective-config.spec.ts`);

interface Fixture {
	/** JSON written to `<project>/agents.config.json`. */
	projectAgents?: unknown;
	/** JSON written to `<configDir>/agents.config.json`. */
	globalAgents?: unknown;
	projectPreferences?: unknown;
	globalPreferences?: unknown;
	/** JSON written to `<project>/.mcp.json`. */
	projectMcp?: unknown;
	/** JSON written to `<configDir>/.mcp.json`. */
	globalMcp?: unknown;
	/** Environment variables set for the duration of the callback. */
	env?: Record<string, string | undefined>;
}

/**
 * The temp directory with symlinks resolved.
 *
 * On macOS `os.tmpdir()` reports `/var/folders/...`, but `/var` is a symlink to
 * `/private/var`, so once a fixture calls `process.chdir()` the resolver sees
 * `/private/var/folders/...` and every path assertion in this file compares two
 * spellings of the same directory. Linux CI never sees it because `/tmp` is a
 * real directory there. Resolving once, up front, keeps both sides identical on
 * either platform.
 */
const TMP_ROOT = realpathSync(tmpdir());

let fixtureCounter = 0;

/**
 * Run `body` against a throwaway project directory and config directory, with
 * the module-level caches in `config/index.ts` and `config/preferences.ts`
 * cleared on the way in and out. Tests are serial, so mutating `process.cwd()`
 * and `process.env` here is safe.
 */
function withFixture<T>(
	fixture: Fixture,
	body: (paths: {project: string; configDir: string}) => T,
): T {
	const root = join(
		TMP_ROOT,
		`nanocoder-effective-${Date.now()}-${fixtureCounter++}`,
	);
	const project = join(root, 'project');
	const configDir = join(root, 'config');
	mkdirSync(project, {recursive: true});
	mkdirSync(configDir, {recursive: true});

	const write = (path: string, value: unknown) => {
		if (value !== undefined) writeFileSync(path, JSON.stringify(value), 'utf-8');
	};
	write(join(project, 'agents.config.json'), fixture.projectAgents);
	write(join(configDir, 'agents.config.json'), fixture.globalAgents);
	write(join(project, 'nanocoder-preferences.json'), fixture.projectPreferences);
	write(join(configDir, 'nanocoder-preferences.json'), fixture.globalPreferences);
	write(join(project, '.mcp.json'), fixture.projectMcp);
	write(join(configDir, '.mcp.json'), fixture.globalMcp);

	const originalCwd = process.cwd();
	const originalEnv = {...process.env};
	process.chdir(project);
	process.env.NANOCODER_CONFIG_DIR = configDir;
	for (const [key, value] of Object.entries(fixture.env ?? {})) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	clearAppConfig();
	resetPreferencesCache();

	try {
		return body({project, configDir});
	} finally {
		process.chdir(originalCwd);
		for (const key of Object.keys(process.env)) {
			if (!(key in originalEnv)) delete process.env[key];
		}
		Object.assign(process.env, originalEnv);
		clearAppConfig();
		resetPreferencesCache();
		rmSync(root, {recursive: true, force: true});
	}
}

function entry(config: EffectiveConfig, key: string) {
	return config.entries.find(candidate => candidate.key === key);
}

test('unset keys resolve to the built-in default layer', t => {
	withFixture({}, () => {
		const config = resolveEffectiveConfig();
		const threshold = entry(config, 'nanocoder.autoCompact.threshold');

		t.is(threshold?.value, 60);
		t.is(threshold?.layer, 'default');
		t.is(threshold?.origin, 'built-in');
		t.true(threshold?.hasDefault);
		t.deepEqual(threshold?.shadowed, []);
	});
});

test("a profile's mode is reported from its actual mode key and profile layer", t => {
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					profiles: {fast: {mode: 'yolo'}},
					defaultProfile: 'fast',
				},
			},
		},
		() => {
			const config = resolveEffectiveConfig();
			const mode = entry(config, 'nanocoder.defaultMode');
			t.is(mode?.value, 'yolo');
			t.is(mode?.layer, 'profile');
			t.true(
				typeof mode?.origin === 'string' &&
					mode.origin.includes('nanocoder.profiles.fast.mode'),
			);
		},
	);
});

test('non-mode settings use the profile origin, not the profile mode origin', t => {
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					profiles: {fast: {autoCompact: {threshold: 75}}},
					defaultProfile: 'fast',
				},
			},
		},
		() => {
			const config = resolveEffectiveConfig();
			const threshold = entry(config, 'nanocoder.autoCompact.threshold');
			t.is(threshold?.layer, 'profile');
			t.true(threshold?.origin.endsWith('(profile fast)'));
		},
	);
});

test("a profile's legacy defaultMode key is reported as the mode origin", t => {
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					profiles: {fast: {defaultMode: 'plan'}},
					defaultProfile: 'fast',
				},
			},
		},
		() => {
			const config = resolveEffectiveConfig();
			const mode = entry(config, 'nanocoder.defaultMode');
			t.is(mode?.value, 'plan');
			t.is(mode?.layer, 'profile');
			t.true(mode?.origin.endsWith('nanocoder.profiles.fast.defaultMode)'));
		},
	);
});

test("a profile's mode outranks a project-level defaultMode", t => {
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					defaultMode: 'plan',
					profiles: {fast: {mode: 'yolo'}},
					defaultProfile: 'fast',
				},
			},
		},
		() => {
			const config = resolveEffectiveConfig();
			const mode = entry(config, 'nanocoder.defaultMode');
			t.is(mode?.value, 'yolo');
			t.is(mode?.layer, 'profile');
			t.deepEqual(
				mode?.shadowed.map(({layer, value}) => ({layer, value})),
				[{layer: 'project', value: 'plan'}],
			);
		},
	);
});

test('an invalid profile mode falls back to the project defaultMode', t => {
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					defaultMode: 'plan',
					profiles: {fast: {mode: 'bogus', defaultMode: 'yolo'}},
					defaultProfile: 'fast',
				},
			},
		},
		() => {
			const config = resolveEffectiveConfig();
			const mode = entry(config, 'nanocoder.defaultMode');
			t.is(mode?.value, 'plan');
			t.is(mode?.layer, 'project');
			t.deepEqual(
				mode?.shadowed.map(({layer, value}) => ({layer, value})),
				[{layer: 'profile', value: 'bogus'}],
			);
			t.true(
				mode?.shadowed[0]?.origin.endsWith(
					'nanocoder.profiles.fast.mode)',
				),
			);
		},
	);
});

test('an invalid project defaultMode falls back to the global defaultMode', t => {
	withFixture(
		{
			projectAgents: {nanocoder: {defaultMode: 'bogus'}},
			globalAgents: {nanocoder: {defaultMode: 'architect'}},
		},
		() => {
			const show = runConfigCli('show', ['nanocoder.defaultMode']);
			t.is(show.exitCode, 0);
			t.regex(show.output, /value\s+architect/);
			t.regex(show.output, /layer\s+global/);
			t.regex(show.output, /the first valid mode wins/);
		},
	);
});

test('profile mcpServers are shown as the profile layer', t => {
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					defaultProfile: 'fast',
					profiles: {
						fast: {
							mcpServers: {
								'profile-server': {
									transport: 'stdio',
									command: 'npx',
									args: ['-y', '@example/cli'],
								},
							},
						},
					},
				},
			},
		},
		() => {
			const config = resolveEffectiveConfig();
			const server = config.entries.find(
				candidate => candidate.key === 'mcpServers.profile-server',
			);
			t.truthy(server, 'mcpServers.profile-server should be resolved');
			t.is(server?.layer, 'profile');
			t.is((server?.value as {command?: unknown})?.command, 'npx');
			t.true(typeof server?.origin === 'string' && server.origin.includes('agents.config.json'));

			const show = runConfigCli('show', ['mcpServers.profile-server']);
			t.is(show.exitCode, 0);
			t.regex(show.output, /layer\s+profile/);
			t.regex(
				show.output,
				/environment variable wins, then the active profile/,
			);
		},
	);
});

test('a project value wins and records the global value it shadows', t => {
	withFixture(
		{
			projectAgents: {nanocoder: {autoCompact: {threshold: 80}}},
			globalAgents: {nanocoder: {autoCompact: {threshold: 70}}},
		},
		paths => {
			const config = resolveEffectiveConfig();
			const threshold = entry(config, 'nanocoder.autoCompact.threshold');

			t.is(threshold?.value, 80);
			t.is(threshold?.layer, 'project');
			t.is(threshold?.origin, join(paths.project, 'agents.config.json'));
			t.deepEqual(threshold?.shadowed, [
				{
					layer: 'global',
					origin: join(paths.configDir, 'agents.config.json'),
					value: 70,
					redacted: false,
				},
			]);
		},
	);
});

test('block precedence discards the whole losing block, not just the shared field', t => {
	// The project file sets one field of `autoCompact`. The loader takes the
	// entire block from that file, so the global file's `notifyUser: false` is
	// ignored and the built-in default runs instead. Surfacing exactly this is
	// the point of the command.
	withFixture(
		{
			projectAgents: {nanocoder: {autoCompact: {threshold: 80}}},
			globalAgents: {nanocoder: {autoCompact: {notifyUser: false}}},
		},
		paths => {
			const config = resolveEffectiveConfig();
			const notify = entry(config, 'nanocoder.autoCompact.notifyUser');

			t.is(notify?.value, true, 'built-in default, not the global file value');
			t.is(notify?.layer, 'default');
			t.is(notify?.block, 'nanocoder.autoCompact');
			t.deepEqual(notify?.shadowed, [
				{
					layer: 'global',
					origin: join(paths.configDir, 'agents.config.json'),
					value: false,
					redacted: false,
				},
			]);
		},
	);
});

test('a field that exists only in a losing layer is still reported', t => {
	// `modeProviders` has no built-in defaults, so nothing backfills a field
	// the winning file omits. The global file's `normal` entry vanishes
	// entirely when the project file claims the block — the discarded value
	// has to appear as shadowed or the command hides the very thing it exists
	// to surface.
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					providers: [{name: 'p', models: ['m']}],
					modeProviders: {plan: {provider: 'p', model: 'm'}},
				},
			},
			globalAgents: {
				nanocoder: {modeProviders: {normal: {provider: 'p', model: 'm'}}},
			},
		},
		paths => {
			const config = resolveEffectiveConfig();
			const normal = entry(config, 'nanocoder.modeProviders.normal.provider');

			t.truthy(normal, 'the discarded field still gets a row');
			t.is(normal?.value, undefined, 'it is not in effect');
			t.deepEqual(normal?.shadowed, [
				{
					layer: 'global',
					origin: join(paths.configDir, 'agents.config.json'),
					value: 'p',
					redacted: false,
				},
			]);

			t.is(
				entry(config, 'nanocoder.modeProviders.plan.provider')?.layer,
				'project',
			);
		},
	);
});

test('firewall and verify settings are reported with their origin', t => {
	// Both blocks are read from agents.config.json — the firewall gates every
	// file edit and `verify.trustLevel` decides whether the daemon may push
	// fixes — but neither appeared in `config list/show/diff`.
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					firewall: {mode: 'strict', protectedPatterns: ['*.lock']},
					verify: {trustLevel: 'comment-only', pollIntervalMs: 60_000},
				},
			},
		},
		paths => {
			const config = resolveEffectiveConfig();
			const origin = join(paths.project, 'agents.config.json');

			const enabled = entry(config, 'nanocoder.firewall.enabled');
			t.is(enabled?.value, true, 'derived from mode, as the firewall does');
			t.is(enabled?.layer, 'default');
			t.is(entry(config, 'nanocoder.firewall.mode')?.origin, origin);
			t.deepEqual(entry(config, 'nanocoder.firewall.protectedPatterns')?.value, [
				'*.lock',
			]);
			t.is(entry(config, 'nanocoder.firewall.blockAnyTypes')?.value, true);

			const trust = entry(config, 'nanocoder.verify.trustLevel');
			t.is(trust?.value, 'comment-only');
			t.is(trust?.origin, origin);
			t.is(entry(config, 'nanocoder.verify.pollIntervalMs')?.value, 60_000);

			t.regex(runConfigCli('diff').output, /nanocoder\.verify\.trustLevel/);
		},
	);
});

test('the effective value is the clamped one the app will actually use', t => {
	withFixture(
		{projectAgents: {nanocoder: {autoCompact: {threshold: 200}}}},
		() => {
			const config = resolveEffectiveConfig();
			const threshold = entry(config, 'nanocoder.autoCompact.threshold');

			t.is(threshold?.value, 95, 'clamped to the 50-95 range');
			t.is(threshold?.layer, 'project');
		},
	);
});

test('an environment variable outranks the config file', t => {
	withFixture(
		{
			projectAgents: {nanocoder: {headless: {maxTurns: 42}}},
			env: {NANOCODER_MAX_TURNS: '7'},
		},
		paths => {
			const config = resolveEffectiveConfig();
			const maxTurns = entry(config, 'nanocoder.headless.maxTurns');

			t.is(maxTurns?.value, 7);
			t.is(maxTurns?.layer, 'env');
			t.is(maxTurns?.origin, 'NANOCODER_MAX_TURNS');
			t.deepEqual(maxTurns?.shadowed, [
				{
					layer: 'project',
					origin: join(paths.project, 'agents.config.json'),
					value: 42,
					redacted: false,
				},
			]);
		},
	);
});

test('NANOCODER_CONFIG_DIR marks the project preferences file as skipped', t => {
	withFixture(
		{
			globalPreferences: {selectedTheme: 'dark'},
			projectPreferences: {selectedTheme: 'light'},
		},
		paths => {
			const config = resolveEffectiveConfig();
			const theme = entry(config, 'preferences.selectedTheme');

			t.is(theme?.value, 'dark', 'the config directory wins when it is explicit');
			t.is(theme?.layer, 'global');
			t.deepEqual(theme?.shadowed, [
				{
					layer: 'project',
					origin: join(paths.project, 'nanocoder-preferences.json'),
					value: 'light',
					redacted: false,
				},
			]);

			const skipped = config.layers.find(layer => layer.skipped !== undefined);
			t.is(skipped?.origin, join(paths.project, 'nanocoder-preferences.json'));
		},
	);
});

test('provider credentials are redacted in both effective and shadowed values', t => {
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					providers: [
						{name: 'shared', models: ['m'], apiKey: 'sk-project-secret'},
						{name: 'unresolved', models: ['m'], apiKey: '${NANOCODER_NOT_SET}'},
					],
				},
			},
			globalAgents: {
				nanocoder: {
					providers: [{name: 'shared', models: ['m'], apiKey: '${SOME_KEY}'}],
				},
			},
			env: {NANOCODER_NOT_SET: undefined},
		},
		() => {
			const config = resolveEffectiveConfig();
			const shared = entry(config, 'nanocoder.providers.shared');

			t.true(shared?.redacted);
			t.is((shared?.value as {apiKey: string}).apiKey, '<redacted>');
			t.is(
				(shared?.shadowed[0]?.value as {apiKey: string}).apiKey,
				'${SOME_KEY}',
				'a raw env reference names the variable to check, so it is safe to show',
			);

			// An unset reference substitutes to an empty string. Showing that
			// verbatim is the whole diagnosis: the variable is not exported.
			const unresolved = entry(config, 'nanocoder.providers.unresolved');
			t.is((unresolved?.value as {apiKey: string}).apiKey, '');
			t.false(unresolved?.redacted);
		},
	);
});

test('redactValue leaves non-secret values untouched', t => {
	t.deepEqual(redactValue({baseUrl: 'http://x', models: ['a']}), {
		value: {baseUrl: 'http://x', models: ['a']},
		redacted: false,
	});
	t.deepEqual(redactValue('hunter2', 'password'), {
		value: '<redacted>',
		redacted: true,
	});
});

test('redactValue removes embedded URL credentials and sensitive query values', t => {
	const secret = 'synthetic-url-credential';
	for (const url of [
		`https://user:${secret}@example.test/v1?model=demo`,
		`postgres://user:${secret}@db.test/database`,
		`https://example.test/mcp?api_key=${secret}&api_key=second-secret&mode=demo`,
		`https://example.test/v1?key=${secret}`,
		`https://example.test/v1?access_token=${secret}`,
		`https://example.test/v1?sig=${secret}`,
		`https://user:${secret}@invalid host/`,
	]) {
		const result = redactValue(url, 'url');
		t.true(result.redacted);
		t.false(String(result.value).includes(secret));
		t.false(String(result.value).includes('second-secret'));
	}
	const safe = 'https://example.test/v1?model=demo';
	t.deepEqual(redactValue(safe, 'baseUrl'), {value: safe, redacted: false});
});

test('redactValue removes separate and equals-form secret CLI arguments', t => {
	const args = ['-y', 'some-mcp', '--api-key', 'synthetic-arg-secret', '--token=synthetic-token', '--model', 'demo'];
	t.deepEqual(redactValue(args, 'args'), {
		value: ['-y', 'some-mcp', '--api-key', '<redacted>', '--token=<redacted>', '--model', 'demo'],
		redacted: true,
	});
	t.is(args[3], 'synthetic-arg-secret', 'redaction must not mutate runtime config');
	t.deepEqual(redactValue(['--api-key', '$API_KEY', '--token=${TOKEN}'], 'args'), {
		value: ['--api-key', '$API_KEY', '--token=${TOKEN}'], redacted: false,
	});
});

test('header and assignment arguments hide their credential, and references stay readable', t => {
	t.deepEqual(
		redactValue(
			[
				'--header',
				'Authorization: Bearer ghp_literal',
				'--header=X-Api-Key: literal',
				'-e',
				'GITHUB_TOKEN=literal',
				'--name=plain',
				'https://example.test/mcp',
			],
			'args',
		),
		{
			value: [
				'--header',
				'Authorization: <redacted>',
				'--header=X-Api-Key: <redacted>',
				'-e',
				'GITHUB_TOKEN=<redacted>',
				'--name=plain',
				'https://example.test/mcp',
			],
			redacted: true,
		},
	);
	const secret = 'SYNTHETIC_DIAGNOSTIC_SECRET';
	withFixture(
		{
			env: {NANOCODER_REDACTION_TEST: secret},
			projectAgents: {
				nanocoder: {
					providers: [
						{
							name: 'demo',
							models: ['model'],
							baseUrl: 'https://example.test/$NANOCODER_REDACTION_TEST/v1',
							headers: {'X-Gateway-Id': '$NANOCODER_REDACTION_TEST', 'X-Team': 'a'},
							extraBody: {nested: [{id: '$NANOCODER_REDACTION_TEST'}]},
						},
					],
				},
			},
			projectMcp: {
				mcpServers: {
					bridge: {
						command: 'npx',
						args: ['mcp-remote', '--header', 'Authorization: Bearer $NANOCODER_REDACTION_TEST', 'id-$NANOCODER_REDACTION_TEST'],
					},
				},
			},
		},
		() => {
			const config = resolveEffectiveConfig();
			t.false(JSON.stringify(config).includes(secret));
			const provider = entry(config, 'nanocoder.providers.demo')?.value as {
				baseUrl: string;
				headers: Record<string, string>;
			};
			t.is(provider.baseUrl, 'https://example.test/$NANOCODER_REDACTION_TEST/v1');
			t.deepEqual(provider.headers, {'X-Gateway-Id': '<redacted>', 'X-Team': 'a'});
			const server = entry(config, 'mcpServers.bridge')?.value as {args: string[]};
			t.is(server.args[3], 'id-$NANOCODER_REDACTION_TEST');
		},
	);
});

test('config refuses unknown options and an empty --profile=', t => {
	t.regex(runConfigCli('list', ['--bogus']).output, /Unknown option "--bogus"/);
	t.is(runConfigCli('show', ['--jsn']).exitCode, 1);
	t.is(runConfigCli('list', ['--profile=']).exitCode, 1);
});

test('config diagnostics redact resolved MCP references and embedded secrets in every output mode', t => {
	const secret = 'SYNTHETIC_DIAGNOSTIC_SECRET';
	withFixture({
		env: {NANOCODER_REDACTION_TEST: secret},
		projectAgents: {nanocoder: {providers: [{name: 'demo', models: ['model'], baseUrl: 'https://example.test/v1?key=$NANOCODER_REDACTION_TEST'}]}},
		projectMcp: {mcpServers: {
			local: {command: 'some-mcp', args: ['--api-key', '$NANOCODER_REDACTION_TEST', `--token=${secret}`], env: {DATABASE_URL: `postgres://user:${secret}@db.test/db`, CUSTOM_VALUE: '$NANOCODER_REDACTION_TEST', LOG_LEVEL: 'debug'}},
			remote: {transport: 'http', url: 'https://example.test/mcp?api_key=${NANOCODER_REDACTION_TEST}', headers: {'Ocp-Apim-Subscription-Key': '$NANOCODER_REDACTION_TEST', 'X-Custom': '$NANOCODER_REDACTION_TEST', Accept: 'application/json'}},
		}},
	}, () => {
		const config = resolveEffectiveConfig();
		for (const key of ['mcpServers.local', 'mcpServers.remote', 'nanocoder.providers.demo']) {
			const found = entry(config, key);
			t.true(found?.redacted);
			t.false(JSON.stringify(found).includes(secret));
		}
		const local = entry(config, 'mcpServers.local')?.value as {env: Record<string, string>};
		t.is(local.env.LOG_LEVEL, 'debug');
		t.is(local.env.CUSTOM_VALUE, '<redacted>');
		for (const command of ['show', 'list', 'diff'] as const) {
			for (const args of [[], ['--json']]) {
				const output = runConfigCli(command, args);
				t.is(output.exitCode, 0);
				t.false(output.output.includes(secret), `${command} ${args.join(' ')} must not expose secrets`);
			}
		}
	});
});

test('selectOverrides returns only what the config files change', t => {
	withFixture(
		{
			projectAgents: {nanocoder: {retries: {maxEmptyTurns: 9}}},
			globalAgents: {nanocoder: {retries: {maxEmptyTurns: 4}}},
		},
		() => {
			const config = resolveEffectiveConfig();
			const overrides = selectOverrides(config);
			const keys = overrides.map(override => override.key);

			t.true(keys.includes('nanocoder.retries.maxEmptyTurns'));
			t.false(
				keys.includes('nanocoder.autoCompact.threshold'),
				'untouched defaults stay out of the diff',
			);
		},
	);
});

test('findEntries accepts exact keys, blocks, and the bare suffix', t => {
	withFixture({projectAgents: {nanocoder: {autoCompact: {threshold: 80}}}}, () => {
		const config = resolveEffectiveConfig();

		t.is(findEntries(config, 'nanocoder.autoCompact.threshold').length, 1);
		t.is(findEntries(config, 'autoCompact.threshold').length, 1);
		t.is(findEntries(config, 'nanocoder.autoCompact').length, 6);
		t.is(findEntries(config, 'autoCompact').length, 6);
		t.is(findEntries(config, 'no-such-key').length, 0);
	});
});

test('config keys named after Object.prototype members are not resolved', t => {
	// Every key here comes from user-written JSON, so reads must stay on own
	// properties. The sharpest case is a provider named `constructor`: reading
	// it off a plain accumulator object returns Object's own constructor for
	// *any* layer, which used to invent a shadowing layer that does not exist.
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					autoCompact: {threshold: 80, toString: 'hijacked'},
					providers: [
						{name: 'constructor', models: ['m']},
						{name: '__proto__', models: ['m']},
					],
				},
			},
			globalAgents: {nanocoder: {providers: [{name: 'real', models: ['m']}]}},
		},
		() => {
			const config = resolveEffectiveConfig();

			for (const name of ['constructor', '__proto__']) {
				const provider = entry(config, `nanocoder.providers.${name}`);
				t.is(provider?.layer, 'project', `${name} resolves from the file`);
				t.deepEqual(
					provider?.shadowed,
					[],
					`${name} must not report a layer that never declared it`,
				);
			}

			// An inherited member is never mistaken for a real setting or for a
			// built-in default.
			t.is(findEntries(config, 'nanocoder.autoCompact.toString').length, 0);
			t.is(findEntries(config, 'nanocoder.autoCompact.valueOf').length, 0);

			// Real fields alongside the hostile ones still resolve normally.
			t.is(entry(config, 'nanocoder.autoCompact.threshold')?.value, 80);
			t.is(entry(config, 'nanocoder.autoCompact.enabled')?.value, true);
		},
	);
});

test('the layer report matches disk after the loaders create a default file', t => {
	withFixture({}, paths => {
		const preferencesPath = join(paths.configDir, 'nanocoder-preferences.json');
		const config = resolveEffectiveConfig();
		const row = config.layers.find(layer => layer.origin === preferencesPath);

		t.is(
			row?.exists,
			existsSync(preferencesPath),
			'reported status must match what is actually on disk',
		);
	});
});

test('mutating the resolved config does not rewrite the built-in defaults', t => {
	withFixture({}, () => {
		const before = DEFAULT_SESSION_CONFIG.maxMessages;

		const sessions = getAppConfig().sessions;
		t.not(sessions, DEFAULT_SESSION_CONFIG, 'must not hand out the constant');
		if (sessions) sessions.maxMessages = 3;

		t.is(DEFAULT_SESSION_CONFIG.maxMessages, before, 'constant is unchanged');

		reloadAppConfig();
		t.is(getAppConfig().sessions?.maxMessages, before, 'reload is unpoisoned');
		t.is(
			entry(resolveEffectiveConfig(), 'nanocoder.sessions.maxMessages')
				?.defaultValue,
			before,
			'the reported default still matches the real built-in',
		);
	});
});

test('an MCP server set in two files reports the one that lost', t => {
	withFixture(
		{
			projectMcp: {mcpServers: {docs: {command: 'project-server'}}},
			globalMcp: {mcpServers: {docs: {command: 'global-server'}}},
		},
		paths => {
			const config = resolveEffectiveConfig();
			const docs = entry(config, 'mcpServers.docs');

			t.is(docs?.layer, 'project');
			t.is(docs?.origin, join(paths.project, '.mcp.json'));
			t.is(docs?.shadowed.length, 1, 'the global definition is reported');
			t.is(docs?.shadowed[0]?.layer, 'global');
			t.is(docs?.shadowed[0]?.origin, join(paths.configDir, '.mcp.json'));
			t.like(docs?.shadowed[0]?.value, {command: 'global-server'});
		},
	);
});

test('MCP servers from NANOCODER_MCPSERVERS_FILE name that variable as the origin', t => {
	const serverFile = join(TMP_ROOT, `nanocoder-mcp-${Date.now()}.json`);
	writeFileSync(
		serverFile,
		JSON.stringify({mcpServers: {docs: {command: 'from-file'}}}),
		'utf-8',
	);

	try {
		withFixture(
			{
				projectMcp: {mcpServers: {docs: {command: 'from-project'}}},
				env: {
					NANOCODER_MCPSERVERS: undefined,
					NANOCODER_MCPSERVERS_FILE: serverFile,
				},
			},
			paths => {
				const docs = entry(resolveEffectiveConfig(), 'mcpServers.docs');

				t.is(docs?.layer, 'env');
				t.is(
					docs?.origin,
					'NANOCODER_MCPSERVERS_FILE',
					'the variable actually in use, not the inline one',
				);
				t.is(docs?.shadowed[0]?.origin, join(paths.project, '.mcp.json'));
			},
		);
	} finally {
		rmSync(serverFile, {force: true});
	}
});

test('MCP server credentials are redacted', t => {
	withFixture(
		{
			projectMcp: {
				mcpServers: {
					github: {
						command: 'gh-mcp',
						// `\btoken\b` never matched GITHUB_TOKEN — no word boundary
						// after the underscore — so this used to print in full.
						env: {GITHUB_TOKEN: 'ghp_realsecret', LOG_LEVEL: 'debug'},
						headers: {Authorization: 'Bearer realsecret'},
					},
				},
			},
		},
		() => {
			const github = entry(resolveEffectiveConfig(), 'mcpServers.github');
			const value = github?.value as {
				env: Record<string, string>;
				headers: Record<string, string>;
				command: string;
			};

			t.true(github?.redacted);
			t.is(value.env.GITHUB_TOKEN, '<redacted>');
			t.is(value.headers.Authorization, '<redacted>');
			t.is(value.env.LOG_LEVEL, 'debug', 'non-secrets stay readable');
			t.is(value.command, 'gh-mcp');
		},
	);
});

test('runConfigCli --json covers list and show as well as diff', t => {
	withFixture(
		{
			projectAgents: {nanocoder: {autoCompact: {threshold: 80}}},
			projectMcp: {mcpServers: {docs: {command: 'x'}}},
		},
		() => {
			const list = runConfigCli('list', ['--json']);
			t.is(list.exitCode, 0);
			const listed = JSON.parse(list.output) as EffectiveConfig;
			t.true(listed.entries.length > 1);
			t.truthy(listed.layers.length, 'layer metadata travels with the JSON');
			t.truthy(
				listed.entries.find(e => e.key === 'nanocoder.autoCompact.enabled'),
				'list --json includes untouched defaults, unlike diff',
			);

			const show = runConfigCli('show', [
				'nanocoder.autoCompact.threshold',
				'--json',
			]);
			t.is(show.exitCode, 0);
			const shown = JSON.parse(show.output) as EffectiveConfig;
			t.is(shown.entries.length, 1, 'show --json is scoped to the match');
			t.is(shown.entries[0]?.value, 80);
			t.is(shown.entries[0]?.layer, 'project');

			// A miss must be a non-zero exit even in JSON mode, so scripts can
            // branch on it rather than parsing for an empty array.
			const missing = runConfigCli('show', ['nope.nope', '--json']);
			t.is(missing.exitCode, 1);
			t.deepEqual((JSON.parse(missing.output) as EffectiveConfig).entries, []);
		},
	);
});

test('runConfigCli renders list, show, and diff', t => {
	withFixture({projectAgents: {nanocoder: {autoCompact: {threshold: 80}}}}, () => {
		const list = runConfigCli('list');
		t.is(list.exitCode, 0);
		t.regex(list.output, /nanocoder\.autoCompact\.threshold\s+80\s+project/);

		const show = runConfigCli('show', ['nanocoder.autoCompact.threshold']);
		t.is(show.exitCode, 0);
		t.regex(show.output, /value\s+80/);
		t.regex(show.output, /default\s+60/);

		const diff = runConfigCli('diff');
		t.is(diff.exitCode, 0);
		t.regex(diff.output, /Overrides in effect/);
	});
});

test('runConfigCli applies the spaced --profile form like --profile=<name>', t => {
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					defaultProfile: 'pp',
					retries: {maxEmptyTurns: 5},
					profiles: {
						pp: {retries: {maxEmptyTurns: 11}},
						gp: {retries: {maxEmptyTurns: 22}},
					},
				},
			},
		},
		() => {
			try {
				const spaced = runConfigCli('show', ['--profile', 'gp']);
				t.is(spaced.exitCode, 0);
				t.regex(spaced.output, /active profile\s+gp/);
				t.regex(spaced.output, /nanocoder\.retries\.maxEmptyTurns \*\s+22\s+profile/);

				const equals = runConfigCli('show', ['--profile=gp']);
				t.is(equals.exitCode, 0);
				t.regex(equals.output, /active profile\s+gp/);

				for (const command of ['list', 'diff'] as const) {
					const res = runConfigCli(command, ['--profile', 'gp']);
					t.is(res.exitCode, 0);
					t.regex(res.output, /active profile\s+gp/);
				}

				// A key filter before the flag must not see the profile value as
				// another positional.
				const scoped = runConfigCli('show', [
					'nanocoder.retries.maxEmptyTurns',
					'--profile',
					'gp',
				]);
				t.is(scoped.exitCode, 0);
				t.regex(scoped.output, /value\s+22/);

				const missing = runConfigCli('show', ['--profile']);
				t.is(missing.exitCode, 1);
				t.regex(missing.output, /--profile requires a profile name/);
			} finally {
				clearProfileCache();
			}
		},
	);
});

test('runConfigCli reports an unknown key and a bad subcommand', t => {
	withFixture({}, () => {
		const unknownKey = runConfigCli('show', ['nope.nope']);
		t.is(unknownKey.exitCode, 1);
		t.regex(unknownKey.output, /No configuration key matching "nope\.nope"/);

		const badCommand = runConfigCli('explode');
		t.is(badCommand.exitCode, 1);
		t.regex(badCommand.output, /Unknown config command "explode"/);

		const help = runConfigCli('--help');
		t.is(help.exitCode, 0);
		t.regex(help.output, /Usage: nanocoder config/);
	});
});

test('runConfigCli --json emits parseable output', t => {
	withFixture({projectAgents: {nanocoder: {autoCompact: {threshold: 80}}}}, () => {
		const result = runConfigCli('diff', ['--json']);
		t.is(result.exitCode, 0);

		const parsed = JSON.parse(result.output) as EffectiveConfig;
		const threshold = parsed.entries.find(
			candidate => candidate.key === 'nanocoder.autoCompact.threshold',
		);
		t.is(threshold?.value, 80);
		t.is(threshold?.layer, 'project');
	});
});

test('config diff surfaces the keys that run shell commands or commit', t => {
	// The whole point of `config diff` on a cloned repo is to see what the
	// config files make nanocoder do — and the keys that run shell commands
	// (hooks, formatters, sandbox) or create commits (autoCommit) were exactly
	// the ones missing (#1692).
	withFixture(
		{
			projectAgents: {
				nanocoder: {
					autoCommit: true,
					formatters: [
						{match: ['**/*.ts'], command: 'biome check --write "$FILE"'},
					],
					hooks: {'pre-tool-use': [{command: 'echo guard'}]},
					sandbox: true,
				},
			},
			globalAgents: {
				nanocoder: {
					formatters: [{match: ['**/*.go'], command: 'gofmt -w "$FILE"'}],
				},
			},
		},
		() => {
			const diff = runConfigCli('diff');
			t.is(diff.exitCode, 0);
			t.regex(diff.output, /nanocoder\.autoCommit/);
			t.regex(diff.output, /nanocoder\.sandbox/);
			t.regex(diff.output, /nanocoder\.formatters/);
			t.regex(diff.output, /nanocoder\.hooks\.pre-tool-use/);
			t.regex(
				diff.output,
				/gofmt/,
				'the formatter the project file discarded is reported as ignored',
			);

			const show = runConfigCli('show', ['nanocoder.hooks']);
			t.is(show.exitCode, 0);
			t.regex(show.output, /echo guard/);
		},
	);
});

test('a sandbox that mxcSandbox turned on is not credited to a file that says false', t => {
	withFixture(
		{
			projectAgents: {nanocoder: {sandbox: false}},
			globalAgents: {nanocoder: {mxcSandbox: true}},
		},
		() => {
			const sandbox = entry(resolveEffectiveConfig(), 'nanocoder.sandbox');
			const windows = process.platform === 'win32';
			t.is(sandbox?.value, windows);
			t.is(sandbox?.layer, windows ? 'default' : 'project');
		},
	);
});

test('every key the loader reads is shown by config show (schema drift)', t => {
	// The block list in blockSpecs() is hand-written, so it silently falls
	// behind AppConfig: `autoCommit`, `formatters`, `hooks`, `sandbox` and
	// `lspServers` were all invisible to `config list` until #1692. Deriving
	// the expected keys from the committed schema — the artefact that claims
	// to describe every key the loader reads from agents.config.json — makes
	// the next addition fail here first.
	const schemaPath = fileURLToPath(
		new URL('../../schemas/agents.config.schema.json', import.meta.url),
	);
	const schema = JSON.parse(readFileSync(schemaPath, 'utf-8')) as {
		properties: {nanocoder: {$ref: string}};
		definitions: Record<string, {properties: Record<string, unknown>}>;
	};
	const namespace = schema.properties.nanocoder.$ref.replace(
		'#/definitions/',
		'',
	);
	const schemaKeys = Object.keys(schema.definitions[namespace]?.properties ?? {});
	t.true(schemaKeys.length > 0, 'the schema must advertise the nanocoder keys');

	withFixture(
		{
			projectAgents: {
				nanocoder: {
					alwaysAllow: ['read_file'],
					autoCommit: true,
					autoCompact: {threshold: 80},
					defaultMode: 'plan',
					defaultProfile: 'fast',
					disabledTools: ['web_search'],
					firewall: {mode: 'strict'},
					formatters: [{match: ['**/*.js'], command: 'echo formatted'}],
					headless: {maxTurns: 50},
					hooks: {'post-tool-use': [{command: 'echo hook'}]},
					lspServers: [{name: 'ts', command: 'tsserver', languages: ['ts']}],
					modeProviders: {plan: {provider: 'p', model: 'm'}},
					nanocoderTools: {webSearch: {apiKey: 'test-key'}},
					profiles: {fast: {provider: 'p', model: 'm'}},
					providers: [{name: 'p', models: ['m']}],
					retries: {maxEmptyTurns: 5},
					sandbox: true,
					systemPrompt: {mode: 'append', content: 'extra context'},
					tune: {enabled: false},
					verify: {trustLevel: 'comment-only'},
				},
			},
			globalPreferences: {notifications: {enabled: true}},
		},
		() => {
			const config = resolveEffectiveConfig();

			for (const key of schemaKeys) {
				t.true(
					findEntries(config, `nanocoder.${key}`).length > 0,
					`nanocoder.${key} is in schemas/agents.config.schema.json, but "config show nanocoder.${key}" finds nothing`,
				);
			}

			// Presence alone is a weak check for a block the loader may leave
			// undefined — the row would still exist as a `null` placeholder.
			// Pin the two blocks #2088 added to the values this fixture wrote,
			// so a spec wired to the wrong field, or one that skips
			// `resolveFirewallConfig`, fails here too.
			t.is(entry(config, 'nanocoder.firewall.mode')?.value, 'strict');
			t.is(
				entry(config, 'nanocoder.firewall.enabled')?.value,
				true,
				'derived from mode by resolveFirewallConfig',
			);
			t.is(entry(config, 'nanocoder.verify.trustLevel')?.value, 'comment-only');

			// `notifications` is deliberately absent from the schema — it lives
			// at the top level of nanocoder-preferences.json rather than under
			// `nanocoder` in agents.config.json — but it is just as much a key
			// the loader reads, so it must be findable under the name people
			// reach for.
			const notifications = findEntries(config, 'nanocoder.notifications');
			t.is(notifications.length, 1);
			t.is(notifications[0]?.key, 'preferences.notifications');
			t.is((notifications[0]?.value as {enabled: boolean}).enabled, true);
		},
	);
});

test('config show reports instructionFiles from the user-level config only', t => {
	withFixture(
		{
			projectAgents: {nanocoder: {instructionFiles: ['PROJECT.md']}},
			globalAgents: {nanocoder: {instructionFiles: ['USER.md']}},
		},
		paths => {
			const config = resolveEffectiveConfig();
			const files = entry(config, 'nanocoder.instructionFiles');

			t.deepEqual(files?.value, ['USER.md']);
			t.is(files?.layer, 'global');
			t.is(files?.origin, join(paths.configDir, 'agents.config.json'));
			t.is(files?.shadowed.length, 1);
			t.is(files?.shadowed[0]?.layer, 'project');
			t.deepEqual(files?.shadowed[0]?.value, ['PROJECT.md']);
		},
	);
});

test('config show does not let a project instructionFiles list become effective', t => {
	withFixture(
		{projectAgents: {nanocoder: {instructionFiles: ['PROJECT.md']}}},
		() => {
			const config = resolveEffectiveConfig();
			const files = entry(config, 'nanocoder.instructionFiles');

			t.deepEqual(files?.value, [...DEFAULT_INSTRUCTION_FILES]);
			t.is(files?.layer, 'default');
			t.is(files?.origin, 'built-in');
			t.is(files?.shadowed.length, 1);
			t.is(files?.shadowed[0]?.layer, 'project');
		},
	);
});

test('config list reports an invalid provider entry instead of dropping it silently', t => {
	withFixture(
		{
			projectAgents: {
				nanocoder: {providers: [{models: ['m']}, {name: 'ok', models: ['m']}]},
			},
		},
		() => {
			const list = runConfigCli('list');
			t.is(list.exitCode, 0);
			t.true(
				list.warnings?.some(warning =>
					/providers\[0\] in .*agents\.config\.json has no "name"/.test(warning),
				),
				JSON.stringify(list.warnings),
			);
		},
	);
});
