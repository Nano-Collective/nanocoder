import test from 'ava';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as os from 'os';
import { fileURLToPath } from 'url';
import { SettingsManager } from './settings-manager';
import { VALID_MODES } from '../../../source/app/types';

// Create a mock output channel
const mockOutputChannel = {
	appendLine: (msg: string) => {},
};

test.serial('SettingsManager - getConfigPaths resolves project paths correctly', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const cwd = process.cwd(); // mock cwd
	const paths = manager.getConfigPaths(cwd);

	t.is(typeof paths.agentsConfig, 'string');
	t.is(typeof paths.preferences, 'string');
	t.is(typeof paths.mcpConfig, 'string');
	t.is(path.basename(paths.mcpConfig), '.mcp.json');
});

test.serial('SettingsManager - returns fallback values for empty or missing config', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	
	// Create a dummy SettingsManager that uses this temp dir as cwd and global dir
	// We'll override getGlobalConfigDir to point to tempDir to avoid reading real configs
	const anyManager = manager as any;
	anyManager.getGlobalConfigDir = () => tempDir;

	const settings = withoutMcpEnv(() => manager.readSettings(tempDir));
	t.deepEqual(settings.providers, []);
	t.deepEqual(settings.mcpServers, []);
	t.deepEqual(settings.alwaysAllow, []);
	t.is(settings.defaultMode, null);
	t.is(settings.autoCompact.enabled, true);
	t.is(settings.autoCompact.threshold, 60);
	t.is(settings.autoCompact.mode, 'conservative');
	t.is(settings.reasoningTraces, false);
	t.is(settings.sessions.autoSave, true);
	t.is(settings.webSearch.configured, false);
	
	fs.rmSync(tempDir, { recursive: true, force: true });
});

// ── MCP servers ───────────────────────────────────────────
// MCP config lives in .mcp.json, never agents.config.json. Reading the wrong
// file is invisible in the UI — it just renders "No MCP servers configured".

/** Run `fn` with the MCP env vars cleared, so the ambient shell can't leak in. */
function withoutMcpEnv<T>(fn: () => T): T {
	const saved = {
		servers: process.env.NANOCODER_MCPSERVERS,
		file: process.env.NANOCODER_MCPSERVERS_FILE,
	};
	delete process.env.NANOCODER_MCPSERVERS;
	delete process.env.NANOCODER_MCPSERVERS_FILE;
	try {
		return fn();
	} finally {
		if (saved.servers !== undefined) process.env.NANOCODER_MCPSERVERS = saved.servers;
		if (saved.file !== undefined) process.env.NANOCODER_MCPSERVERS_FILE = saved.file;
	}
}

function makeManager(tempDir: string): SettingsManager {
	const manager = new SettingsManager(mockOutputChannel);
	(manager as any).getGlobalConfigDir = () => tempDir;
	return manager;
}

test.serial('SettingsManager - reads MCP servers from .mcp.json', (t) => {
	withoutMcpEnv(() => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
		const manager = makeManager(tempDir);

		fs.writeFileSync(path.join(tempDir, '.mcp.json'), JSON.stringify({
			mcpServers: {
				filesystem: { transport: 'stdio', command: 'npx', args: ['-y', 'server'] },
				remote: { transport: 'http', url: 'https://example.com/mcp' },
			},
		}));

		const settings = manager.readSettings(tempDir);
		t.deepEqual(settings.mcpServers, [
			{ name: 'filesystem', transport: 'stdio', command: 'npx', url: undefined },
			{ name: 'remote', transport: 'http', command: undefined, url: 'https://example.com/mcp' },
		]);

		fs.rmSync(tempDir, { recursive: true, force: true });
	});
});

test.serial('SettingsManager - ignores mcpServers in agents.config.json', (t) => {
	withoutMcpEnv(() => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
		const manager = makeManager(tempDir);

		// The old (wrong) location. The CLI never reads this, so neither do we.
		fs.writeFileSync(path.join(tempDir, 'agents.config.json'), JSON.stringify({
			nanocoder: { mcpServers: [{ name: 'ghost', transport: 'stdio', command: 'x' }] },
		}));

		const settings = manager.readSettings(tempDir);
		t.deepEqual(settings.mcpServers, []);

		fs.rmSync(tempDir, { recursive: true, force: true });
	});
});

test.serial('SettingsManager - infers transport when .mcp.json omits it', (t) => {
	withoutMcpEnv(() => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
		const manager = makeManager(tempDir);

		fs.writeFileSync(path.join(tempDir, '.mcp.json'), JSON.stringify({
			mcpServers: {
				local: { command: 'npx' },
				hosted: { url: 'https://example.com/mcp' },
			},
		}));

		const settings = manager.readSettings(tempDir);
		t.is(settings.mcpServers[0].transport, 'stdio');
		t.is(settings.mcpServers[1].transport, 'http');

		fs.rmSync(tempDir, { recursive: true, force: true });
	});
});

test.serial('SettingsManager - NANOCODER_MCPSERVERS takes precedence over .mcp.json', (t) => {
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	const manager = makeManager(tempDir);
	const saved = process.env.NANOCODER_MCPSERVERS;

	fs.writeFileSync(path.join(tempDir, '.mcp.json'), JSON.stringify({
		mcpServers: { shared: { transport: 'stdio', command: 'from-file' } },
	}));
	process.env.NANOCODER_MCPSERVERS = JSON.stringify([
		{ name: 'shared', transport: 'stdio', command: 'from-env' },
	]);

	try {
		const settings = manager.readSettings(tempDir);
		t.is(settings.mcpServers.length, 1);
		t.is(settings.mcpServers[0].command, 'from-env');
	} finally {
		if (saved === undefined) delete process.env.NANOCODER_MCPSERVERS;
		else process.env.NANOCODER_MCPSERVERS = saved;
		fs.rmSync(tempDir, { recursive: true, force: true });
	}
});

test.serial('SettingsManager - malformed .mcp.json yields no servers', (t) => {
	withoutMcpEnv(() => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
		const manager = makeManager(tempDir);

		fs.writeFileSync(path.join(tempDir, '.mcp.json'), '{ not json');

		const settings = manager.readSettings(tempDir);
		t.deepEqual(settings.mcpServers, []);

		fs.rmSync(tempDir, { recursive: true, force: true });
	});
});

test.serial('SettingsManager - updates setting correctly (atomic write)', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	const anyManager = manager as any;
	anyManager.getGlobalConfigDir = () => tempDir;

	// Initial write
	const result = manager.updateSetting(tempDir, 'defaultMode', 'yolo');
	t.is(result.success, true);

	// Verify file was written
	const agentsConfigPath = path.join(tempDir, 'agents.config.json');
	t.is(fs.existsSync(agentsConfigPath), true);
	
	// Verify content
	const content = JSON.parse(fs.readFileSync(agentsConfigPath, 'utf8'));
	t.is(content.nanocoder.defaultMode, 'yolo');

	// Verify readSettings picks it up
	const settings = manager.readSettings(tempDir);
	t.is(settings.defaultMode, 'yolo');

	fs.rmSync(tempDir, { recursive: true, force: true });
});

test.serial('SettingsManager - handles invalid JSON gracefully on read', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	const anyManager = manager as any;
	anyManager.getGlobalConfigDir = () => tempDir;

	const agentsConfigPath = path.join(tempDir, 'agents.config.json');
	fs.writeFileSync(agentsConfigPath, '{ invalid: json }'); // Syntax error

	const settings = manager.readSettings(tempDir);
	t.is(settings.defaultMode, null); // Falls back to default gracefully
	
	fs.rmSync(tempDir, { recursive: true, force: true });
});

test.serial('SettingsManager - prevents update when JSON is invalid', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	const anyManager = manager as any;
	anyManager.getGlobalConfigDir = () => tempDir;

	const agentsConfigPath = path.join(tempDir, 'agents.config.json');
	fs.writeFileSync(agentsConfigPath, '{ invalid: json }'); // Syntax error

	const result = manager.updateSetting(tempDir, 'defaultMode', 'yolo');
	t.is(result.success, false);
	t.regex(result.error || '', /invalid JSON/);

	fs.rmSync(tempDir, { recursive: true, force: true });
});

test.serial('SettingsManager - validates defaultMode values', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	const anyManager = manager as any;
	anyManager.getGlobalConfigDir = () => tempDir;

	// Invalid value
	const result = manager.updateSetting(tempDir, 'defaultMode', 'chat');
	t.is(result.success, false);
	t.regex(result.error || '', /Invalid defaultMode/);

	// Invalid type
	const result2 = manager.updateSetting(tempDir, 'defaultMode', 123);
	t.is(result2.success, false);
	t.regex(result2.error || '', /Invalid defaultMode value type/);

	// Valid value
	const result3 = manager.updateSetting(tempDir, 'defaultMode', 'yolo');
	t.is(result3.success, true);

	fs.rmSync(tempDir, { recursive: true, force: true });
});

test.serial('SettingsManager - validates autoCompact.threshold values', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	const anyManager = manager as any;
	anyManager.getGlobalConfigDir = () => tempDir;

	// Invalid type
	const result = manager.updateSetting(tempDir, 'autoCompact.threshold', 'high');
	t.is(result.success, false);
	t.regex(result.error || '', /must be a number/);

	// Valid value is clamped
	const result2 = manager.updateSetting(tempDir, 'autoCompact.threshold', 200);
	t.is(result2.success, true);

	const settings = manager.readSettings(tempDir);
	t.is(settings.autoCompact.threshold, 95); // clamped to max 95

	fs.rmSync(tempDir, { recursive: true, force: true });
});

test.serial('SettingsManager - addProvider adds a fresh provider and guards duplicates', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	const anyManager = manager as any;
	anyManager.getGlobalConfigDir = () => tempDir;

	// Add first provider
	const res1 = manager.addProvider(tempDir, {
		name: 'My Custom Provider',
		sdkProvider: 'openai-compatible',
		baseUrl: 'http://localhost:1234/v1',
		models: ['test-model-1'],
	});
	t.is(res1.success, true);
	
	let settings = manager.readSettings(tempDir);
	t.is(settings.providers.length, 1);
	t.is(settings.providers[0].name, 'My Custom Provider');
	t.deepEqual(settings.providers[0].models, ['test-model-1']);

	// Attempt duplicate name
	const res2 = manager.addProvider(tempDir, {
		name: 'My Custom Provider',
		sdkProvider: 'openai-compatible',
		baseUrl: 'http://localhost:1234/v2',
	});
	t.is(res2.success, false);
	t.regex(res2.error || '', /already exists/);

	// Validate config file wasn't overwritten on error
	settings = manager.readSettings(tempDir);
	t.is(settings.providers.length, 1);
	t.is(settings.providers[0].baseUrl, 'http://localhost:1234/v1'); // original intact

	fs.rmSync(tempDir, { recursive: true, force: true });
});

test.serial('SettingsManager - addProvider bails if agents.config.json is invalid JSON', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	const anyManager = manager as any;
	anyManager.getGlobalConfigDir = () => tempDir;

	const agentsConfigPath = path.join(tempDir, 'agents.config.json');
	fs.writeFileSync(agentsConfigPath, '{ invalid: json }'); // Syntax error

	const res = manager.addProvider(tempDir, {
		name: 'Will Fail',
		sdkProvider: 'openai-compatible',
	});
	
	t.is(res.success, false);
	t.regex(res.error || '', /invalid JSON/);

	fs.rmSync(tempDir, { recursive: true, force: true });
});

test.serial('SettingsManager - layers the project agents.config.json over the global one', (t) => {
	withoutMcpEnv(() => {
		const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-global-'));
		const project = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-project-'));
		const manager = makeManager(globalDir);
		const write = (dir: string, nanocoder: unknown) =>
			fs.writeFileSync(path.join(dir, 'agents.config.json'), JSON.stringify({ nanocoder }));

		write(globalDir, {
			providers: [
				{ name: 'shared', baseUrl: 'https://global.example', models: ['g'], apiKey: 'k' },
				{ name: 'global-only', models: ['x'] },
			],
			defaultMode: 'plan',
			autoCompact: { enabled: false, threshold: 80 },
		});
		write(project, { alwaysAllow: ['read_file'] });

		let settings = manager.readSettings(project);
		t.deepEqual(settings.providers.map(p => p.name), ['shared', 'global-only']);
		t.deepEqual(settings.alwaysAllow, ['read_file']);
		t.is(settings.defaultMode, 'plan');
		t.false(settings.autoCompact.enabled);

		write(project, {
			providers: [{ name: 'shared', baseUrl: 'https://project.example', models: ['p'] }],
		});
		settings = manager.readSettings(project);
		t.deepEqual(settings.providers, [
			{ name: 'shared', baseUrl: 'https://project.example', models: ['p'], apiKeySet: false },
			{ name: 'global-only', baseUrl: undefined, models: ['x'], apiKeySet: false },
		]);

		t.true(manager.updateSetting(project, 'autoCompact.threshold', 70).success);
		settings = manager.readSettings(project);
		t.is(settings.autoCompact.threshold, 70);
		t.false(settings.autoCompact.enabled, 'the rest of the global block still applies');

		fs.rmSync(globalDir, { recursive: true, force: true });
		fs.rmSync(project, { recursive: true, force: true });
	});
});

test.serial('SettingsManager - defaultMode covers architect, and reads as not set when it has no valid value', (t) => {
	const manager = new SettingsManager(mockOutputChannel);
	const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	const globalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-test-'));
	(manager as any).getGlobalConfigDir = () => globalDir;
	const file = path.join(projectDir, 'agents.config.json');
	const read = () => manager.readSettings(projectDir).defaultMode;
	const write = (dir: string, defaultMode: unknown) =>
		fs.writeFileSync(path.join(dir, 'agents.config.json'), JSON.stringify({nanocoder: {defaultMode}}));

	write(projectDir, 'bogus');
	t.is(read(), null);
	write(globalDir, 'plan');
	t.is(read(), 'plan', 'an unknown project value falls through to the global one, as in the CLI');

	t.true(manager.updateSetting(projectDir, 'defaultMode', 'architect').success);
	t.is(read(), 'architect');

	t.true(manager.updateSetting(projectDir, 'defaultMode', null).success);
	t.false('defaultMode' in JSON.parse(fs.readFileSync(file, 'utf8')).nanocoder);

	fs.rmSync(projectDir, { recursive: true, force: true });
	fs.rmSync(globalDir, { recursive: true, force: true });
});

test('Settings panel - offers every default mode the CLI accepts, plus not set', (t) => {
	const media = fileURLToPath(new URL('../media', import.meta.url));
	const html = fs.readFileSync(path.join(media, 'chat-panel.html'), 'utf8');
	const select = /<select id="setting-defaultMode"[\s\S]*?<\/select>/.exec(html)?.[0] ?? '';
	const values = [...select.matchAll(/value="([^"]*)"/g)].map(match => match[1]);
	t.deepEqual(values.sort(), ['', ...VALID_MODES].sort());
	t.true(
		fs.readFileSync(path.join(media, 'chat-panel.js'), 'utf8').includes("modeSelect.value = settings.defaultMode ?? ''"),
	);
});
