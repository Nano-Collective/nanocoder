import {spawnSync} from 'child_process';
import {copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync,statSync,utimesSync, mkdtempSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import test from 'ava';
import {
	clearAppConfig,
	confDirMap,
	getAppConfig,
	getClosestConfigFile,
	getSubagentMaxTurns,
	loadDefaultMode,
	reloadAppConfig,
	resolveActiveProfile,
} from './index';
import {setMessageQueueSink} from '@/utils/message-queue-core';
import {resolveTune} from './tune';
import {updateConfigNestedValue} from './config-writer';

type AppConfig = ReturnType<typeof import('./index.js').getAppConfig>;

console.log(`\nindex.spec.ts`);

// Create a temporary test directory
const testDir = join(tmpdir(), `nanocoder-test-${Date.now()}`);

test.before(() => {
	// Create test directory
	mkdirSync(testDir, {recursive: true});
});

test.after.always(() => {
	// Clean up test directory
	if (existsSync(testDir)) {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('LSP auto-discovery setting falls through config layers and defaults on', t => {
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const originalLspEnv = process.env.NANOCODER_LSP;
	const globalDir = join(testDir, 'lsp-auto-discovery-global');
	const projectDir = join(testDir, 'lsp-auto-discovery-project');
	const overrideProjectDir = join(testDir, 'lsp-auto-discovery-override');
	mkdirSync(globalDir, {recursive: true});
	mkdirSync(projectDir, {recursive: true});
	mkdirSync(overrideProjectDir, {recursive: true});
	writeFileSync(
		join(globalDir, 'agents.config.json'),
		JSON.stringify({nanocoder: {lsp: {autoDiscover: false}}}),
		'utf-8',
	);

	try {
		process.env.NANOCODER_CONFIG_DIR = globalDir;
		process.chdir(projectDir);
		reloadAppConfig();
		t.is(getAppConfig().lsp?.autoDiscover, false, 'uses the user-level value');

		writeFileSync(
			join(overrideProjectDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {lsp: {autoDiscover: true}}}),
			'utf-8',
		);
		process.chdir(overrideProjectDir);
		reloadAppConfig();
		t.is(getAppConfig().lsp?.autoDiscover, true, 'project config takes precedence');

		process.env.NANOCODER_LSP = 'off';
		reloadAppConfig();
		t.is(getAppConfig().lsp?.autoDiscover, false, 'environment can disable discovery');

		process.env.NANOCODER_CONFIG_DIR = join(testDir, 'missing-lsp-config');
		delete process.env.NANOCODER_LSP;
		const defaultProjectDir = join(testDir, 'lsp-auto-discovery-default');
		mkdirSync(defaultProjectDir, {recursive: true});
		process.chdir(defaultProjectDir);
		reloadAppConfig();
		t.is(getAppConfig().lsp?.autoDiscover, true, 'defaults to enabled');
	} finally {
		clearAppConfig();
		process.chdir(originalCwd);
		if (originalConfigDir === undefined) delete process.env.NANOCODER_CONFIG_DIR;
		else process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		if (originalLspEnv === undefined) delete process.env.NANOCODER_LSP;
		else process.env.NANOCODER_LSP = originalLspEnv;
	}
});

test.serial('reloadAppConfig falls back to files when the active profile disappears', t => {
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const projectDir = join(testDir, 'profile-removed-project');
	const globalDir = join(testDir, 'profile-removed-global');
	mkdirSync(projectDir, {recursive: true});
	mkdirSync(globalDir, {recursive: true});
	try {
		process.env.NANOCODER_CONFIG_DIR = globalDir;
		process.chdir(projectDir);
		const configPath = join(projectDir, 'agents.config.json');
		const base = {defaultProfile: 'gone', autoCompact: {threshold: 70}};
		writeFileSync(
			configPath,
			JSON.stringify({
				nanocoder: {
					...base,
					profiles: {
						gone: {
							autoCompact: {threshold: 90},
							mcpServers: {docs: {command: 'profile-server'}},
						},
					},
				},
			}),
		);
		writeFileSync(
			join(projectDir, '.mcp.json'),
			JSON.stringify({mcpServers: {docs: {command: 'project-server'}}}),
		);
		reloadAppConfig();
		t.is(getAppConfig().autoCompact?.threshold, 90);
		t.like(getAppConfig().mcpServers?.find(server => server.name === 'docs'), {
			command: 'profile-server',
			source: 'profile',
		});

		// Remove the selected profile without changing the selection.
		writeFileSync(configPath, JSON.stringify({nanocoder: base}));
		reloadAppConfig();
		t.is(getAppConfig().autoCompact?.threshold, 70);
		t.like(getAppConfig().mcpServers?.find(server => server.name === 'docs'), {
			command: 'project-server',
			source: 'project',
		});
	} finally {
		clearAppConfig();
		process.chdir(originalCwd);
		if (originalConfigDir === undefined) delete process.env.NANOCODER_CONFIG_DIR;
		else process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
	}
});

test.serial('instructionFiles is honoured only from the user-level config', t => {
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const globalDir = join(testDir, 'instructions-global');
	const projectDir = join(testDir, 'instructions-project');
	mkdirSync(globalDir, {recursive: true});
	mkdirSync(projectDir, {recursive: true});
	writeFileSync(
		join(globalDir, 'agents.config.json'),
		JSON.stringify({nanocoder: {instructionFiles: ['GEMINI.md', 'CLAUDE.md']}}),
		'utf-8',
	);

	try {
		process.env.NANOCODER_CONFIG_DIR = globalDir;
		process.chdir(projectDir);
		reloadAppConfig();
		t.deepEqual(
			getAppConfig().instructionFiles,
			['GEMINI.md', 'CLAUDE.md'],
			'uses the user-level list',
		);

		// A cloned project must not be able to redirect the instruction-file
		// lookup: project config is untrusted until the folder is trusted, and
		// this option decides which file is read into the system prompt.
		writeFileSync(
			join(projectDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {instructionFiles: ['.env', '.git/config']}}),
			'utf-8',
		);
		reloadAppConfig();
		t.deepEqual(
			getAppConfig().instructionFiles,
			['GEMINI.md', 'CLAUDE.md'],
			'project-level entries are ignored',
		);
	} finally {
		clearAppConfig();
		process.chdir(originalCwd);
		if (originalConfigDir === undefined) delete process.env.NANOCODER_CONFIG_DIR;
		else process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
	}
});

test.serial('user-level instructionFiles drops malformed entries', t => {
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const globalDir = join(testDir, 'instructions-malformed');
	const projectDir = join(testDir, 'instructions-malformed-project');
	mkdirSync(globalDir, {recursive: true});
	mkdirSync(projectDir, {recursive: true});
	writeFileSync(
		join(globalDir, 'agents.config.json'),
		JSON.stringify({
			nanocoder: {
				instructionFiles: [
					'AGENTS.md',
					true,
					'',
					'  .cursorrules  ',
					'/etc/passwd',
					'../secret.md',
					'.cursorrules',
				],
			},
		}),
		'utf-8',
	);

	try {
		process.env.NANOCODER_CONFIG_DIR = globalDir;
		process.chdir(projectDir);
		reloadAppConfig();
		t.deepEqual(getAppConfig().instructionFiles, ['AGENTS.md', '.cursorrules']);
	} finally {
		clearAppConfig();
		process.chdir(originalCwd);
		if (originalConfigDir === undefined) delete process.env.NANOCODER_CONFIG_DIR;
		else process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
	}
});

test('getClosestConfigFile creates default config if none exists', t => {
	const fileName = 'test-config.json';
	const configPath = getClosestConfigFile(fileName);

	t.true(existsSync(configPath), 'Config file should be created');
	t.true(configPath.includes(fileName), 'Config path should include filename');

	// Clean up
	if (existsSync(configPath)) {
		rmSync(configPath, {force: true});
	}
});

test('getClosestConfigFile prefers cwd config over home config', t => {
	const fileName = 'test-priority.json';
	const cwdConfig = join(process.cwd(), fileName);
	// An explicit config dir skips the cwd lookup.
	const previousConfigDir = process.env.NANOCODER_CONFIG_DIR;
	delete process.env.NANOCODER_CONFIG_DIR;

	// Create a config in cwd
	writeFileSync(cwdConfig, JSON.stringify({test: 'cwd'}), 'utf-8');

	try {
		const configPath = getClosestConfigFile(fileName);
		t.is(configPath, cwdConfig, 'Should prefer cwd config');
		t.is(confDirMap[fileName], cwdConfig, 'Should store cwd path in map');

		// Verify it returns the cwd config content
		const content = JSON.parse(readFileSync(configPath, 'utf-8'));
		t.deepEqual(content, {test: 'cwd'});
	} finally {
		if (previousConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = previousConfigDir;
		}
		// Clean up
		if (existsSync(cwdConfig)) {
			rmSync(cwdConfig, {force: true});
		}
	}
});

test('confDirMap stores config file locations', t => {
	const fileName = 'test-map.json';

	// Clear any existing entry
	delete confDirMap[fileName];

	const configPath = getClosestConfigFile(fileName);

	t.true(fileName in confDirMap, 'Config map should have entry');
	t.is(
		confDirMap[fileName],
		configPath,
		'Config map should store correct path',
	);

	// Clean up
	if (existsSync(configPath)) {
		rmSync(configPath, {force: true});
	}
});

test('getClosestConfigFile handles missing config directory gracefully', t => {
	const fileName = 'new-config.json';

	// This should create the config directory and file
	t.notThrows(() => {
		const configPath = getClosestConfigFile(fileName);
		t.true(existsSync(configPath), 'Should create config file');
	});

	// Clean up
	const configPath = confDirMap[fileName];
	if (configPath && existsSync(configPath)) {
		rmSync(configPath, {force: true});
	}
});

test('reloadAppConfig can be called without errors', t => {
	// This test ensures reloadAppConfig doesn't throw
	t.notThrows(() => {
		reloadAppConfig();
	});
});

test('default config file contains valid JSON', t => {
	const fileName = 'test-default.json';
	const configPath = getClosestConfigFile(fileName);

	// Read and parse the created config
	const content = readFileSync(configPath, 'utf-8');

	t.notThrows(() => {
		JSON.parse(content);
	}, 'Default config should be valid JSON');

	// Clean up
	if (existsSync(configPath)) {
		rmSync(configPath, {force: true});
	}
});

test('loadAppConfig handles malformed JSON gracefully', async t => {
	const fileName = 'malformed-config.json';
	const configPath = getClosestConfigFile(fileName);

	// Write malformed JSON to the config file
	writeFileSync(configPath, '{ "nanocoder": { "providers": [ }, "mcpServers": [ ] }', 'utf-8');

	try {
		// This should not throw, but should log a warning
		const {reloadAppConfig} = await import('./index.js');
		reloadAppConfig();
		t.pass('Should handle malformed JSON without throwing');
	} finally {
		// Clean up
		if (existsSync(configPath)) {
			rmSync(configPath, {force: true});
		}
	}
});

test('loadAppConfig handles missing file gracefully', async t => {
	// This test ensures that when the config file is missing,
	// the function falls back to defaults without throwing
	const originalCwd = process.cwd();
	
	try {
		// Change to a directory where the config file doesn't exist
		process.chdir(testDir);
		
		const {reloadAppConfig} = await import('./index.js');
		reloadAppConfig();
		t.pass('Should handle missing config file without throwing');
	} finally {
		// Restore original directory
		process.chdir(originalCwd);
	}
});

// Tests for loadDefaultMode
const defaultModeTestDir = join(
	tmpdir(),
	`nanocoder-default-mode-test-${Date.now()}`,
);

test.before(() => {
	mkdirSync(defaultModeTestDir, {recursive: true});
});

test.after.always(() => {
	if (existsSync(defaultModeTestDir)) {
		rmSync(defaultModeTestDir, {recursive: true, force: true});
	}
});

test.serial('loadDefaultMode returns undefined when no config exists', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;

	try {
		process.chdir(defaultModeTestDir);
		process.env.NANOCODER_CONFIG_DIR = join(defaultModeTestDir, 'empty-config');

		const {loadDefaultMode: fn} = await import('./index.js');
		const result = fn();
		t.is(result, undefined, 'Should return undefined when no config exists');
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

for (const mode of ['normal', 'auto-accept', 'yolo', 'plan']) {
	test.serial(
		`loadDefaultMode accepts valid mode '${mode}' from project config`,
		async t => {
			const originalCwd = process.cwd();
			const originalEnv = process.env.NANOCODER_CONFIG_DIR;
			const testSubdir = join(defaultModeTestDir, `project-${mode}`);
			mkdirSync(testSubdir, {recursive: true});

			try {
				writeFileSync(
					join(testSubdir, 'agents.config.json'),
					JSON.stringify({nanocoder: {defaultMode: mode}}),
					'utf-8',
				);
				process.chdir(testSubdir);
				process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

				const {loadDefaultMode: fn} = await import('./index.js');
				t.is(fn(), mode, `Should return '${mode}' from project config`);
			} finally {
				process.chdir(originalCwd);
				if (originalEnv !== undefined) {
					process.env.NANOCODER_CONFIG_DIR = originalEnv;
				} else {
					delete process.env.NANOCODER_CONFIG_DIR;
				}
			}
		},
	);
}

test.serial('loadDefaultMode prefers project config over global config', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const projectDir = join(defaultModeTestDir, 'project-prefer');
	const globalDir = join(defaultModeTestDir, 'global-prefer');
	mkdirSync(projectDir, {recursive: true});
	mkdirSync(globalDir, {recursive: true});

	try {
		writeFileSync(
			join(projectDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {defaultMode: 'yolo'}}),
			'utf-8',
		);
		writeFileSync(
			join(globalDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {defaultMode: 'plan'}}),
			'utf-8',
		);
		process.chdir(projectDir);
		process.env.NANOCODER_CONFIG_DIR = globalDir;

		const {loadDefaultMode: fn} = await import('./index.js');
		t.is(fn(), 'yolo', 'Project config should take precedence over global');
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

test.serial('loadDefaultMode loads from global config when project config is missing', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const emptyProjectDir = join(defaultModeTestDir, 'empty-project-global-fallback');
	const globalDir = join(defaultModeTestDir, 'global-fallback');
	mkdirSync(emptyProjectDir, {recursive: true});
	mkdirSync(globalDir, {recursive: true});

	try {
		writeFileSync(
			join(globalDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {defaultMode: 'plan'}}),
			'utf-8',
		);
		process.chdir(emptyProjectDir);
		process.env.NANOCODER_CONFIG_DIR = globalDir;

		const {loadDefaultMode: fn} = await import('./index.js');
		t.is(fn(), 'plan', 'Should fall back to global config');
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

test.serial('loadDefaultMode normalizes case-insensitive values', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const testSubdir = join(defaultModeTestDir, 'case-normalize');
	mkdirSync(testSubdir, {recursive: true});

	try {
		writeFileSync(
			join(testSubdir, 'agents.config.json'),
			JSON.stringify({nanocoder: {defaultMode: 'Yolo'}}),
			'utf-8',
		);
		process.chdir(testSubdir);
		process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

		const {loadDefaultMode: fn} = await import('./index.js');
		t.is(fn(), 'yolo', 'Should normalize uppercase values to lowercase');
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

// Tests for systemPrompt config loading
const systemPromptTestDir = join(
	tmpdir(),
	`nanocoder-system-prompt-test-${Date.now()}`,
);

test.before(() => {
	mkdirSync(systemPromptTestDir, {recursive: true});
});

test.after.always(() => {
	if (existsSync(systemPromptTestDir)) {
		rmSync(systemPromptTestDir, {recursive: true, force: true});
	}
});

async function withSystemPromptConfig(
	subdir: string,
	configBody: unknown,
	assertion: (systemPrompt: unknown) => void,
): Promise<void> {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const testSubdir = join(systemPromptTestDir, subdir);
	mkdirSync(testSubdir, {recursive: true});

	try {
		writeFileSync(
			join(testSubdir, 'agents.config.json'),
			JSON.stringify(configBody),
			'utf-8',
		);
		process.chdir(testSubdir);
		process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		reload();
		assertion(getAppConfig().systemPrompt);
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
}

test.serial('loadSystemPromptConfig returns undefined when not configured', async t => {
	await withSystemPromptConfig(
		'system-prompt-empty',
		{nanocoder: {}},
		systemPrompt => {
			t.is(systemPrompt, undefined);
		},
	);
});

test.serial('loadSystemPromptConfig loads inline content', async t => {
	await withSystemPromptConfig(
		'system-prompt-inline',
		{
			nanocoder: {
				systemPrompt: {mode: 'replace', content: 'Be concise.'},
			},
		},
		systemPrompt => {
			t.deepEqual(systemPrompt, {mode: 'replace', content: 'Be concise.'});
		},
	);
});

test.serial('loadSystemPromptConfig loads file path', async t => {
	await withSystemPromptConfig(
		'system-prompt-file',
		{
			nanocoder: {
				systemPrompt: {mode: 'append', file: './prompt.md'},
			},
		},
		systemPrompt => {
			t.deepEqual(systemPrompt, {mode: 'append', file: './prompt.md'});
		},
	);
});

test.serial('loadSystemPromptConfig ignores invalid mode value', async t => {
	await withSystemPromptConfig(
		'system-prompt-bad-mode',
		{
			nanocoder: {
				systemPrompt: {mode: 'merge', content: 'X'},
			},
		},
		systemPrompt => {
			// mode dropped, but content kept
			t.deepEqual(systemPrompt, {content: 'X'});
		},
	);
});

test.serial('loadSystemPromptConfig returns undefined when neither content nor file set', async t => {
	await withSystemPromptConfig(
		'system-prompt-empty-fields',
		{
			nanocoder: {
				systemPrompt: {mode: 'replace'},
			},
		},
		systemPrompt => {
			t.is(systemPrompt, undefined);
		},
	);
});

test.serial('loadDefaultMode returns undefined for invalid mode values', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const testSubdir = join(defaultModeTestDir, 'invalid-mode');
	mkdirSync(testSubdir, {recursive: true});

	try {
		writeFileSync(
			join(testSubdir, 'agents.config.json'),
			JSON.stringify({nanocoder: {defaultMode: 'invalid-mode'}}),
			'utf-8',
		);
		process.chdir(testSubdir);
		process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

		const {loadDefaultMode: fn} = await import('./index.js');
		t.is(fn(), undefined, 'Should return undefined for unrecognized mode value');
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

const headlessTestDir = join(tmpdir(), `nanocoder-headless-test-${Date.now()}`);

test.before(() => {
	mkdirSync(headlessTestDir, {recursive: true});
});

test.after.always(() => {
	if (existsSync(headlessTestDir)) {
		rmSync(headlessTestDir, {recursive: true, force: true});
	}
});

async function withHeadlessConfig(
	subdir: string,
	configBody: unknown,
	envMaxTurns: string | undefined,
	assertion: (
		headless: {maxTurns?: number} | undefined,
		fallback: number,
	) => void,
): Promise<void> {
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const originalMaxTurns = process.env.NANOCODER_MAX_TURNS;
	const testSubdir = join(headlessTestDir, subdir);
	mkdirSync(testSubdir, {recursive: true});

	try {
		writeFileSync(
			join(testSubdir, 'agents.config.json'),
			JSON.stringify(configBody),
			'utf-8',
		);
		process.chdir(testSubdir);
		process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');
		if (envMaxTurns !== undefined) {
			process.env.NANOCODER_MAX_TURNS = envMaxTurns;
		} else {
			delete process.env.NANOCODER_MAX_TURNS;
		}

		const {
			reloadAppConfig: reload,
			getAppConfig,
			DEFAULT_HEADLESS_MAX_TURNS,
		} = await import('./index.js');
		reload();
		assertion(getAppConfig().headless, DEFAULT_HEADLESS_MAX_TURNS);
	} finally {
		process.chdir(originalCwd);
		if (originalConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
		if (originalMaxTurns !== undefined) {
			process.env.NANOCODER_MAX_TURNS = originalMaxTurns;
		} else {
			delete process.env.NANOCODER_MAX_TURNS;
		}
	}
}

test.serial('headless maxTurns defaults when not configured', async t => {
	await withHeadlessConfig(
		'headless-default',
		{nanocoder: {}},
		undefined,
		(headless, fallback) => {
			t.is(headless?.maxTurns, fallback);
		},
	);
});

test.serial('headless maxTurns loads from config', async t => {
	await withHeadlessConfig(
		'headless-config',
		{nanocoder: {headless: {maxTurns: 500}}},
		undefined,
		headless => {
			t.is(headless?.maxTurns, 500);
		},
	);
});

test.serial('headless maxTurns env var overrides config', async t => {
	await withHeadlessConfig(
		'headless-env-override',
		{nanocoder: {headless: {maxTurns: 500}}},
		'42',
		headless => {
			t.is(headless?.maxTurns, 42);
		},
	);
});

test.serial('headless maxTurns clamps config to at least 1', async t => {
	await withHeadlessConfig(
		'headless-clamp',
		{nanocoder: {headless: {maxTurns: 0}}},
		undefined,
		headless => {
			t.is(headless?.maxTurns, 1);
		},
	);
});

test.serial('headless maxTurns ignores invalid env var', async t => {
	await withHeadlessConfig(
		'headless-bad-env',
		{nanocoder: {headless: {maxTurns: 500}}},
		'not-a-number',
		headless => {
			t.is(headless?.maxTurns, 500);
		},
	);
});

test.serial('subagent turn limit follows maxTurns when not configured', async t => {
	await withHeadlessConfig(
		'headless-subagent-default',
		{nanocoder: {headless: {maxTurns: 300}}},
		undefined,
		() => {
			t.is(getSubagentMaxTurns(), 300);
		},
	);
	// NANOCODER_MAX_TURNS reaches subagents through maxTurns.
	await withHeadlessConfig(
		'headless-subagent-env',
		{nanocoder: {}},
		'42',
		() => {
			t.is(getSubagentMaxTurns(), 42);
		},
	);
});

test.serial('subagentMaxTurns loads from config, clamped to at least 1', async t => {
	await withHeadlessConfig(
		'headless-subagent-config',
		{nanocoder: {headless: {subagentMaxTurns: 75}}},
		'42',
		(headless, fallback) => {
			// The env var overrides maxTurns only, not an explicit subagent limit.
			t.is(headless?.maxTurns, 42);
			t.is(getSubagentMaxTurns(), 75);
			t.not(fallback, 75);
		},
	);
	await withHeadlessConfig(
		'headless-subagent-clamp',
		{nanocoder: {headless: {subagentMaxTurns: 0}}},
		undefined,
		() => {
			t.is(getSubagentMaxTurns(), 1);
		},
	);
});

// Tests for agent-loop retry limits (nanocoder.retries)
async function withRetriesConfig(
	subdir: string,
	configBody: unknown,
	assertion: (retries: {
		maxRepeatedToolCalls: number;
		maxEmptyTurns: number;
		maxMalformedRetries: number;
	}) => void,
): Promise<void> {
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const testSubdir = join(headlessTestDir, subdir);
	mkdirSync(testSubdir, {recursive: true});

	try {
		writeFileSync(
			join(testSubdir, 'agents.config.json'),
			JSON.stringify(configBody),
			'utf-8',
		);
		process.chdir(testSubdir);
		process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		reload();
		const retries = getAppConfig().retries;
		if (!retries) {
			throw new Error('Resolved config should always carry retry limits');
		}
		assertion(retries);
	} finally {
		process.chdir(originalCwd);
		if (originalConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
}

test.serial('retry limits default to the historical caps when not configured', async t => {
	await withRetriesConfig('retries-default', {nanocoder: {}}, retries => {
		t.is(retries.maxRepeatedToolCalls, 3);
		t.is(retries.maxEmptyTurns, 2);
		t.is(retries.maxMalformedRetries, 2);
	});
});

test.serial('retry limits load custom values from config', async t => {
	await withRetriesConfig(
		'retries-config',
		{
			nanocoder: {
				retries: {
					maxRepeatedToolCalls: 10,
					maxEmptyTurns: 5,
					maxMalformedRetries: 4,
				},
			},
		},
		retries => {
			t.is(retries.maxRepeatedToolCalls, 10);
			t.is(retries.maxEmptyTurns, 5);
			t.is(retries.maxMalformedRetries, 4);
		},
	);
});

test.serial('retry limits apply defaults for fields not configured', async t => {
	await withRetriesConfig(
		'retries-partial',
		{nanocoder: {retries: {maxRepeatedToolCalls: 7}}},
		retries => {
			t.is(retries.maxRepeatedToolCalls, 7);
			t.is(retries.maxEmptyTurns, 2);
			t.is(retries.maxMalformedRetries, 2);
		},
	);
});

test.serial('retry limits clamp maxRepeatedToolCalls to at least 2', async t => {
	await withRetriesConfig(
		'retries-clamp-repeated',
		{nanocoder: {retries: {maxRepeatedToolCalls: 1}}},
		retries => {
			// A fresh tool call already counts as 1 repeat, so anything below 2
			// would pause on every single tool call.
			t.is(retries.maxRepeatedToolCalls, 2);
		},
	);
});

test.serial('retry limits clamp negative values to their minimums', async t => {
	await withRetriesConfig(
		'retries-clamp-negative',
		{
			nanocoder: {
				retries: {
					maxRepeatedToolCalls: -5,
					maxEmptyTurns: -1,
					maxMalformedRetries: -1,
				},
			},
		},
		retries => {
			t.is(retries.maxRepeatedToolCalls, 2);
			t.is(retries.maxEmptyTurns, 0);
			t.is(retries.maxMalformedRetries, 0);
		},
	);
});

test.serial('retry limits ignore non-numeric values', async t => {
	await withRetriesConfig(
		'retries-invalid-types',
		{
			nanocoder: {
				retries: {
					maxRepeatedToolCalls: 'lots',
					maxEmptyTurns: null,
					maxMalformedRetries: {nope: true},
				},
			},
		},
		retries => {
			t.is(retries.maxRepeatedToolCalls, 3);
			t.is(retries.maxEmptyTurns, 2);
			t.is(retries.maxMalformedRetries, 2);
		},
	);
});

test.serial('getRetryLimits falls back per field, not per object', async t => {
	// A retries object missing a key would otherwise hand callers `undefined`,
	// and every `count >= limit` guard reading it evaluates false, silently
	// disabling the cap.
	const {
		getAppConfig,
		getRetryLimits,
		reloadAppConfig: reload,
	} = await import('./index.js');
	const config = getAppConfig();
	const original = config.retries;
	config.retries = {maxEmptyTurns: 5} as unknown as typeof original;
	try {
		const limits = getRetryLimits();
		t.is(limits.maxEmptyTurns, 5);
		t.is(limits.maxRepeatedToolCalls, 3);
		t.is(limits.maxMalformedRetries, 2);
	} finally {
		config.retries = original;
		reload();
	}
});

// Tests for modeProviders
async function withModeProvidersConfig(
	testName: string,
	configData: Record<string, unknown>,
	assertionFn: (modeProviders: unknown) => void,
) {
	const {tmpdir} = await import('os');
	const {join} = await import('path');
	const {mkdirSync, writeFileSync, rmSync} = await import('fs');
	
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const testDir = join(tmpdir(), `nanocoder-modeproviders-test-${Date.now()}-${testName}`);
	mkdirSync(testDir, {recursive: true});

	try {
		// Define some valid providers to test against
		const providers = [
			{
				name: 'TestProvider1',
				models: ['model1', 'model2'],
			},
			{
				name: 'TestProvider2',
				models: [],
			}
		];
		
		const fullConfig = {
			...configData,
			nanocoder: {
				...((configData.nanocoder as Record<string, unknown>) || {}),
				providers:
					((configData.nanocoder as Record<string, unknown> | undefined)
						?.providers as unknown[]) ?? providers,
			},
		};

		writeFileSync(
			join(testDir, 'agents.config.json'),
			JSON.stringify(fullConfig),
			'utf-8',
		);
		process.chdir(testDir);
		process.env.NANOCODER_CONFIG_DIR = testDir;

		const {
			reloadAppConfig: reload,
			getAppConfig,
		} = await import('./index.js');
		
		reload();
		assertionFn(getAppConfig().modeProviders);
	} finally {
		process.chdir(originalCwd);
		if (originalConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
		rmSync(testDir, {recursive: true, force: true});
	}
}

test.serial('modeProviders loads valid config', async t => {
	await withModeProvidersConfig(
		'valid',
		{
			nanocoder: {
				modeProviders: {
					plan: {
						provider: 'TestProvider1',
						model: 'model1'
					}
				}
			}
		},
		modeProviders => {
			t.deepEqual(modeProviders, {
				plan: {
					provider: 'TestProvider1',
					model: 'model1'
				}
			});
		}
	);
});

test.serial('modeProviders ignores missing provider or model string', async t => {
	await withModeProvidersConfig(
		'missing-fields',
		{
			nanocoder: {
				modeProviders: {
					plan: {
						provider: 'TestProvider1'
					},
					yolo: {
						model: 'model1'
					}
				}
			}
		},
		modeProviders => {
			t.is(modeProviders, undefined);
		}
	);
});

test.serial('modeProviders ignores unknown provider', async t => {
	await withModeProvidersConfig(
		'unknown-provider',
		{
			nanocoder: {
				modeProviders: {
					plan: {
						provider: 'UnknownProvider',
						model: 'model1'
					}
				}
			}
		},
		modeProviders => {
			t.is(modeProviders, undefined);
		}
	);
});

test.serial('modeProviders ignores unknown model for provider', async t => {
	await withModeProvidersConfig(
		'unknown-model',
		{
			nanocoder: {
				modeProviders: {
					plan: {
						provider: 'TestProvider1',
						model: 'unknown-model'
					}
				}
			}
		},
		modeProviders => {
			t.is(modeProviders, undefined);
		}
	);
});

test.serial('modeProviders accepts a ChatGPT model that only discovery lists', async t => {
	await withModeProvidersConfig(
		'codex-discovered',
		{
			nanocoder: {
				providers: [
					{name: 'ChatGPT', sdkProvider: 'chatgpt-codex', models: ['listed']},
				],
				modeProviders: {plan: {provider: 'ChatGPT', model: 'discovered'}},
			},
		},
		modeProviders => {
			t.deepEqual(modeProviders?.plan, {
				provider: 'ChatGPT',
				model: 'discovered',
			});
		},
	);
});

test.serial('modeProviders accepts model if provider has empty models list', async t => {
	await withModeProvidersConfig(
		'empty-models-list',
		{
			nanocoder: {
				modeProviders: {
					plan: {
						provider: 'TestProvider2',
						model: 'any-model'
					}
				}
			}
		},
		modeProviders => {
			t.deepEqual(modeProviders, {
				plan: {
					provider: 'TestProvider2',
					model: 'any-model'
				}
			});
		}
	);
});

test.serial('modeProviders reports clear error and does not throw when provider has no models list', async t => {
	const errors: string[] = [];
	const {setMessageQueueSink} = await import('../utils/message-queue-core.js');
	setMessageQueueSink((type, message) => {
		if (type === 'error') {
			errors.push(message);
		}
	});

	try {
		await withModeProvidersConfig(
			'no-models-list',
			{
				nanocoder: {
					providers: [
						{
							name: 'nomodels',
							baseUrl: 'http://x',
						},
					],
					modeProviders: {
						plan: {
							provider: 'nomodels',
							model: 'm',
						},
					},
				},
			},
			modeProviders => {
				t.is(modeProviders, undefined);
			},
		);

		t.true(
			errors.some(
				err =>
					err.includes('Provider "nomodels" (modeProviders.plan) has no "models" list') &&
					err.includes('Add one wherever the provider is defined.'),
			),
		);
		t.false(errors.some(err => err.includes('TypeError')));
	} finally {
		setMessageQueueSink(null);
	}
});

test.serial('modeProviders keeps valid entries when one provider has no models list', async t => {
	const errors: string[] = [];
	const {setMessageQueueSink} = await import('../utils/message-queue-core.js');
	setMessageQueueSink((type, message) => {
		if (type === 'error') {
			errors.push(message);
		}
	});

	try {
		await withModeProvidersConfig(
			'partial-no-models-list',
			{
				nanocoder: {
					providers: [
						{
							name: 'nomodels',
							baseUrl: 'http://x',
						},
						{
							name: 'validprovider',
							models: ['model1'],
						},
					],
					modeProviders: {
						plan: {
							provider: 'nomodels',
							model: 'm',
						},
						yolo: {
							provider: 'validprovider',
							model: 'model1',
						},
					},
				},
			},
			modeProviders => {
				t.deepEqual(modeProviders, {
					yolo: {
						provider: 'validprovider',
						model: 'model1',
					},
				});
			},
		);

		t.true(
			errors.some(err =>
				err.includes('Provider "nomodels" (modeProviders.plan) has no "models" list'),
			),
		);
		t.false(errors.some(err => err.includes('TypeError')));
	} finally {
		setMessageQueueSink(null);
	}
});

// Tests for tune (nanocoder.tune)
const tuneTestDir = join(tmpdir(), `nanocoder-tune-test-${Date.now()}`);

test.before(() => {
	mkdirSync(tuneTestDir, {recursive: true});
});

test.after.always(() => {
	if (existsSync(tuneTestDir)) {
		rmSync(tuneTestDir, {recursive: true, force: true});
	}
});

async function withTuneConfig(
	subdir: string,
	configBody: unknown,
	assertion: (appConfig: AppConfig) => void,
): Promise<void> {
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const testSubdir = join(tuneTestDir, subdir);
	mkdirSync(testSubdir, {recursive: true});

	try {
		writeFileSync(
			join(testSubdir, 'agents.config.json'),
			JSON.stringify(configBody),
			'utf-8',
		);
		process.chdir(testSubdir);
		process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		reload();
		assertion(getAppConfig());
	} finally {
		clearAppConfig();
		process.chdir(originalCwd);
		if (originalConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
}

test.serial(
	'loadAppConfig reads nanocoder.tune.includeAgentsMd from agents.config.json',
	async t => {
		await withTuneConfig(
			'tune-include-agents-md',
			{nanocoder: {tune: {includeAgentsMd: false}}},
			appConfig => {
				t.is(appConfig.tune?.includeAgentsMd, false);
			},
		);
	},
);

test.serial(
	'resolveTune applies project tune end-to-end through getAppConfig()',
	async t => {
		await withTuneConfig(
			'tune-resolve-e2e',
			{nanocoder: {tune: {includeAgentsMd: false}}},
			appConfig => {
				const resolved = resolveTune(appConfig, undefined, {});
				// agents.config.json tune flows through and is not overridden by empty preferences
				t.is(resolved.includeAgentsMd, false);
			},
		);
	},
);

test.serial(
	'loadAppConfig returns no tune when agents.config.json omits it',
	async t => {
		await withTuneConfig(
			'tune-absent',
			{nanocoder: {}},
			appConfig => {
				t.is(appConfig.tune, undefined);
			},
		);
	},
);

// Sessions and paste are read from nanocoder-preferences.json, not
// agents.config.json. These tests pin that the loaders read the same file and
// shape the /settings panels write.

const prefTestDir = join(tmpdir(), `nanocoder-pref-test-${Date.now()}`);

test.before(() => {
	mkdirSync(prefTestDir, {recursive: true});
});

test.after.always(() => {
	if (existsSync(prefTestDir)) {
		rmSync(prefTestDir, {recursive: true, force: true});
	}
});

async function withPreferencesConfig(
	subdir: string,
	preferencesBody: unknown,
	assertion: (appConfig: AppConfig) => void,
): Promise<void> {
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const testSubdir = join(prefTestDir, subdir);
	mkdirSync(testSubdir, {recursive: true});

	try {
		writeFileSync(
			join(testSubdir, 'nanocoder-preferences.json'),
			JSON.stringify(preferencesBody),
			'utf-8',
		);
		process.chdir(testSubdir);
		process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		reload();
		assertion(getAppConfig());
	} finally {
		clearAppConfig();
		process.chdir(originalCwd);
		if (originalConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
}

test.serial(
	'loadAppConfig ignores sessions from project nanocoder-preferences.json (namespaced)',
	async t => {
		await withPreferencesConfig(
			'sessions-namespaced',
			{
				nanocoder: {
					sessions: {autoSave: false, maxSessions: 5},
				},
			},
			appConfig => {
				t.is(appConfig.sessions?.autoSave, true);
				t.is(appConfig.sessions?.maxSessions, 100);
			},
		);
	},
);

test.serial(
	'loadAppConfig reads paste threshold from nanocoder-preferences.json (namespaced)',
	async t => {
		await withPreferencesConfig(
			'paste-namespaced',
			{
				nanocoder: {
					paste: {singleLineThreshold: 1500},
				},
			},
			appConfig => {
				t.is(appConfig.paste?.singleLineThreshold, 1500);
			},
		);
	},
);

test.serial(
	'updatePreferencesNestedValue writes sessions into nanocoder-preferences.json',
	async t => {
		const originalCwd = process.cwd();
		const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const testSubdir = join(prefTestDir, 'writer-sessions');
		mkdirSync(testSubdir, {recursive: true});

		try {
			process.chdir(testSubdir);
			process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

			const {updatePreferencesNestedValue} = await import('./config-writer.js');
			updatePreferencesNestedValue('sessions', 'maxMessages', 42);

			const prefsPath = getClosestConfigFile('nanocoder-preferences.json');
			const written = JSON.parse(readFileSync(prefsPath, 'utf-8'));
			t.is(written.nanocoder?.sessions?.maxMessages, 42);
		} finally {
			process.chdir(originalCwd);
			if (originalConfigDir !== undefined) {
				process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
			} else {
				delete process.env.NANOCODER_CONFIG_DIR;
			}
		}
	},
);

// --- User-level resolution test ---
// Verifies loadHierarchicalConfig falls through to the user-level
// (NANOCODER_CONFIG_DIR) file when no cwd project file exists.

test.serial(
	'loadAppConfig reads sessions from user-level nanocoder-preferences.json when no project file exists',
	async t => {
		const originalCwd = process.cwd();
		const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const userDir = join(prefTestDir, 'user-level');
		mkdirSync(userDir, {recursive: true});

		writeFileSync(
			join(userDir, 'nanocoder-preferences.json'),
			JSON.stringify({
				nanocoder: {sessions: {autoSave: false, maxSessions: 200}},
			}),
			'utf-8',
		);

		// Use a separate empty dir as cwd so there's no project-level file
		const emptyCwd = join(prefTestDir, 'empty-cwd');
		mkdirSync(emptyCwd, {recursive: true});

		try {
			process.chdir(emptyCwd);
			process.env.NANOCODER_CONFIG_DIR = userDir;

			const {reloadAppConfig: reload, getAppConfig} = await import(
				'./index.js'
			);
			reload();

			t.is(getAppConfig().sessions?.autoSave, false);
			t.is(getAppConfig().sessions?.maxSessions, 200);
		} finally {
			clearAppConfig();
			process.chdir(originalCwd);
			if (originalConfigDir !== undefined) {
				process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
			} else {
				delete process.env.NANOCODER_CONFIG_DIR;
			}
		}
	},
);

// --- Cross-file fall-through regression guard ---
// If a project nanocoder-preferences.json has sessions but no paste, and a
// user-level file has paste, the loader should fall through per-key and still
// read paste from the user file.

test.serial(
	'loadAppConfig falls through per-key: paste from user file when project file only has sessions',
	async t => {
		const originalCwd = process.cwd();
		const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;

		const projectDir = join(prefTestDir, 'fallthrough-project');
		const userDir = join(prefTestDir, 'fallthrough-user');
		mkdirSync(projectDir, {recursive: true});
		mkdirSync(userDir, {recursive: true});

		// Project file: sessions only, no paste
		writeFileSync(
			join(projectDir, 'nanocoder-preferences.json'),
			JSON.stringify({
				nanocoder: {sessions: {maxSessions: 50}},
			}),
			'utf-8',
		);

		// User file: paste only, no sessions
		writeFileSync(
			join(userDir, 'nanocoder-preferences.json'),
			JSON.stringify({
				nanocoder: {paste: {singleLineThreshold: 3000}},
			}),
			'utf-8',
		);

		try {
			process.chdir(projectDir);
			process.env.NANOCODER_CONFIG_DIR = userDir;

			const {reloadAppConfig: reload, getAppConfig} = await import(
				'./index.js'
			);
			reload();

			// Project sessions config is ignored (global-only); defaults apply
			t.is(getAppConfig().sessions?.maxSessions, 100);
			// Paste falls through to user file (project had no paste key)
			t.is(getAppConfig().paste?.singleLineThreshold, 3000);
		} finally {
			clearAppConfig();
			process.chdir(originalCwd);
			if (originalConfigDir !== undefined) {
				process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
			} else {
				delete process.env.NANOCODER_CONFIG_DIR;
			}
		}
	},
);

// --- Paste default fallback ---
// When nanocoder-preferences.json has no paste key, the loader should return
// the built-in default, and getPasteThreshold() should return undefined.

test.serial(
	'loadAppConfig returns paste default when no paste key is present',
	async t => {
		const originalCwd = process.cwd();
		const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const testSubdir = join(prefTestDir, 'paste-default');
		mkdirSync(testSubdir, {recursive: true});

		writeFileSync(
			join(testSubdir, 'nanocoder-preferences.json'),
			JSON.stringify({lastProvider: 'test'}),
			'utf-8',
		);

		try {
			process.chdir(testSubdir);
			process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

			const {reloadAppConfig: reload, getAppConfig} = await import(
				'./index.js'
			);
			reload();

			// The loader applies DEFAULT_SINGLE_LINE_PASTE_THRESHOLD (800)
			t.is(getAppConfig().paste?.singleLineThreshold, 800);
		} finally {
			clearAppConfig();
			process.chdir(originalCwd);
			if (originalConfigDir !== undefined) {
				process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
			} else {
				delete process.env.NANOCODER_CONFIG_DIR;
			}
		}
	},
);

// --- Settings -> Loader end-to-end ---
// Simulates the core "false-error trap" scenario: write sessions via the
// settings writer path, reload the config, and verify the loader picks it up.

test.serial(
	'sessions written by updatePreferencesNestedValue are readable after reloadAppConfig',
	async t => {
		const originalCwd = process.cwd();
		const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const testSubdir = join(prefTestDir, 'settings-e2e');
		mkdirSync(testSubdir, {recursive: true});

		// Start with an empty preferences file
		writeFileSync(
			join(testSubdir, 'nanocoder-preferences.json'),
			'{}',
			'utf-8',
		);

		try {
			process.chdir(testSubdir);
			process.env.NANOCODER_CONFIG_DIR = join(testSubdir, 'nonexistent-global');

			const {reloadAppConfig: reload, getAppConfig} = await import(
				'./index.js'
			);

			// Before write: sessions use loader defaults
			reload();
			t.is(getAppConfig().sessions?.autoSave, true);
			t.is(getAppConfig().sessions?.maxSessions, 100);

			// Simulate SettingsSessionsPanel.persist
			const {updatePreferencesNestedValue} = await import(
				'@/config/config-writer'
			);
			updatePreferencesNestedValue('sessions', 'autoSave', false);
			updatePreferencesNestedValue('sessions', 'maxSessions', 25);

			// Reload: the corrected file is now read
			reload();
			t.is(getAppConfig().sessions?.autoSave, false);
			t.is(getAppConfig().sessions?.maxSessions, 25);
		} finally {
			clearAppConfig();
			process.chdir(originalCwd);
			if (originalConfigDir !== undefined) {
				process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
			} else {
				delete process.env.NANOCODER_CONFIG_DIR;
			}
		}
	},
);

const sandboxConfigTestDir = join(
	tmpdir(),
	`nanocoder-sandbox-config-test-${Date.now()}`,
);

test.before(() => {
	mkdirSync(sandboxConfigTestDir, {recursive: true});
});

test.after.always(() => {
	if (existsSync(sandboxConfigTestDir)) {
		rmSync(sandboxConfigTestDir, {recursive: true, force: true});
	}
});

test.serial('sandbox true in project config is on', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const projectDir = join(sandboxConfigTestDir, 'on');
	mkdirSync(projectDir, {recursive: true});
	try {
		writeFileSync(
			join(projectDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {sandbox: true}}),
			'utf-8',
		);
		process.chdir(projectDir);
		process.env.NANOCODER_CONFIG_DIR = join(projectDir, 'no-global');
		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		reload();
		t.true(getAppConfig().sandbox);
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

test.serial('invalid project sandbox does not fall through to global true', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const projectDir = join(sandboxConfigTestDir, 'bad-project');
	const globalDir = join(sandboxConfigTestDir, 'global-on');
	mkdirSync(projectDir, {recursive: true});
	mkdirSync(globalDir, {recursive: true});
	try {
		writeFileSync(
			join(projectDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {sandbox: 'true'}}),
			'utf-8',
		);
		writeFileSync(
			join(globalDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {sandbox: true}}),
			'utf-8',
		);
		process.chdir(projectDir);
		process.env.NANOCODER_CONFIG_DIR = globalDir;
		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		reload();
		t.false(getAppConfig().sandbox);
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

test.serial('mxcSandbox is read from the user-level config only', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const originalLookup = process.env.NoDefaultCurrentDirectoryInExePath;
	delete process.env.NoDefaultCurrentDirectoryInExePath;
	const projectDir = join(sandboxConfigTestDir, 'mxc-project');
	const globalDir = join(sandboxConfigTestDir, 'mxc-global');
	mkdirSync(projectDir, {recursive: true});
	mkdirSync(globalDir, {recursive: true});
	const write = (dir: string, nanocoder: object) =>
		writeFileSync(
			join(dir, 'agents.config.json'),
			JSON.stringify({nanocoder}),
			'utf-8',
		);
	try {
		process.chdir(projectDir);
		process.env.NANOCODER_CONFIG_DIR = globalDir;
		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');

		// A project can turn on the sandbox, but not MXC and its telemetry.
		write(projectDir, {sandbox: true, mxcSandbox: true});
		write(globalDir, {});
		reload();
		t.true(getAppConfig().sandbox);
		t.false(getAppConfig().mxcSandbox);

		write(globalDir, {mxcSandbox: 'true'});
		reload();
		t.false(getAppConfig().mxcSandbox);
		t.is(process.env.NoDefaultCurrentDirectoryInExePath, undefined);

		// On its own it turns the sandbox on, on Windows only.
		write(projectDir, {sandbox: false});
		write(globalDir, {mxcSandbox: true});
		reload();
		t.true(getAppConfig().mxcSandbox);
		t.is(getAppConfig().sandbox, process.platform === 'win32');

		// A program that a command left in the project must not run by name.
		if (process.platform === 'win32') {
			copyFileSync(process.env.ComSpec ?? '', join(projectDir, 'git.exe'));
			const planted = () =>
				String(spawnSync('git', ['/c', 'echo planted']).stdout);
			t.notRegex(planted(), /planted/);
			delete process.env.NoDefaultCurrentDirectoryInExePath;
			t.regex(planted(), /planted/);
		}
	} finally {
		process.chdir(originalCwd);
		if (originalLookup === undefined) {
			delete process.env.NoDefaultCurrentDirectoryInExePath;
		} else {
			process.env.NoDefaultCurrentDirectoryInExePath = originalLookup;
		}
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

test.serial('autoCommit defaults to off and reads true from project config', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const offDir = join(sandboxConfigTestDir, 'auto-commit-default');
	const onDir = join(sandboxConfigTestDir, 'auto-commit-on');
	mkdirSync(offDir, {recursive: true});
	mkdirSync(onDir, {recursive: true});
	try {
		writeFileSync(
			join(onDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {autoCommit: true}}),
			'utf-8',
		);
		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');

		process.chdir(offDir);
		process.env.NANOCODER_CONFIG_DIR = join(offDir, 'no-global');
		reload();
		t.false(getAppConfig().autoCommit);

		process.chdir(onDir);
		process.env.NANOCODER_CONFIG_DIR = join(onDir, 'no-global');
		reload();
		t.true(getAppConfig().autoCommit);
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

test.serial('non-boolean autoCommit is treated as off', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const projectDir = join(sandboxConfigTestDir, 'auto-commit-bad');
	mkdirSync(projectDir, {recursive: true});
	try {
		writeFileSync(
			join(projectDir, 'agents.config.json'),
			JSON.stringify({nanocoder: {autoCommit: 'yes'}}),
			'utf-8',
		);
		process.chdir(projectDir);
		process.env.NANOCODER_CONFIG_DIR = join(projectDir, 'no-global');
		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		reload();
		t.false(getAppConfig().autoCommit);
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

test.serial('nanocoder.terminalTitle is unset by default and reads booleans only', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	try {
		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		const load = (name: string, nanocoder: object) => {
			const dir = join(sandboxConfigTestDir, `terminal-title-${name}`);
			mkdirSync(dir, {recursive: true});
			writeFileSync(
				join(dir, 'agents.config.json'),
				JSON.stringify({nanocoder}),
				'utf-8',
			);
			process.chdir(dir);
			process.env.NANOCODER_CONFIG_DIR = join(dir, 'no-global');
			reload();
			return getAppConfig().terminalTitle;
		};

		t.is(load('unset', {}), undefined);
		t.false(load('off', {terminalTitle: false}));
		t.true(load('on', {terminalTitle: true}));
		t.is(load('string', {terminalTitle: 'false'}), undefined);
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

test.serial('nanocoder.verify.required accepts commands or "auto" and ignores anything else', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	try {
		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		const load = (name: string, nanocoder: object) => {
			const dir = join(sandboxConfigTestDir, `verify-${name}`);
			mkdirSync(dir, {recursive: true});
			writeFileSync(
				join(dir, 'agents.config.json'),
				JSON.stringify({nanocoder}),
				'utf-8',
			);
			process.chdir(dir);
			process.env.NANOCODER_CONFIG_DIR = join(dir, 'no-global');
			reload();
			return getAppConfig().verify;
		};

		t.is(load('unset', {}), undefined);
		t.deepEqual(load('list', {verify: {required: ['pnpm test', 'pnpm lint']}}), {
			required: ['pnpm test', 'pnpm lint'],
		});
		t.deepEqual(load('auto', {verify: {required: 'auto'}}), {required: 'auto'});
		t.is(load('string', {verify: {required: 'pnpm test'}}), undefined);
		t.is(load('number', {verify: {required: [1]}}), undefined);
		t.is(load('blank', {verify: {required: ['pnpm test', ' ']}}), undefined);
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
	}
});

// ============================================================================
// lspServers
// ============================================================================

test.serial('lspServers loads user-defined servers and drops invalid ones', async t => {
	const originalCwd = process.cwd();
	const originalEnv = process.env.NANOCODER_CONFIG_DIR;
	const dir = join(testDir, 'lsp-servers');
	mkdirSync(dir, {recursive: true});
	writeFileSync(
		join(dir, 'agents.config.json'),
		JSON.stringify({
			nanocoder: {
				lspServers: [
					{
						name: 'custom-ts',
						command: 'my-ts-server',
						args: ['--stdio'],
						languages: ['ts', 'tsx'],
					},
					{name: 'missing-command', languages: ['py']},
				],
			},
		}),
		'utf-8',
	);

	try {
		process.chdir(dir);
		process.env.NANOCODER_CONFIG_DIR = join(dir, 'nonexistent-global');
		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		reload();
		t.deepEqual(getAppConfig().lspServers, [
			{
				name: 'custom-ts',
				command: 'my-ts-server',
				args: ['--stdio'],
				languages: ['ts', 'tsx'],
				env: undefined,
			},
		]);
	} finally {
		process.chdir(originalCwd);
		if (originalEnv !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalEnv;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
		reloadAppConfig();
	}
});

// ============================================================================
// verify / ciWatch (Phase 4): project-level trust level + poll cadence
// override the preferences-backed ciWatch values.
// ============================================================================

const verifyTestDir = join(tmpdir(), `nanocoder-verify-test-${Date.now()}`);

async function withVerifyConfig(
	subdir: string,
	configBody: unknown,
	preferencesBody: unknown,
	assertion: (appConfig: AppConfig) => void,
): Promise<void> {
	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const testSubdir = join(verifyTestDir, subdir);
	const globalConfigDir = join(testSubdir, 'global-config');
	mkdirSync(testSubdir, {recursive: true});
	mkdirSync(globalConfigDir, {recursive: true});

	try {
		writeFileSync(
			join(testSubdir, 'agents.config.json'),
			JSON.stringify(configBody),
			'utf-8',
		);
		// getClosestConfigFile skips the cwd check entirely once
		// NANOCODER_CONFIG_DIR is set, so the preferences fixture must live
		// there — unlike agents.config.json's loadHierarchicalConfig, which
		// always tries cwd first regardless of this env var.
		writeFileSync(
			join(globalConfigDir, 'nanocoder-preferences.json'),
			JSON.stringify(preferencesBody),
			'utf-8',
		);
		process.chdir(testSubdir);
		process.env.NANOCODER_CONFIG_DIR = globalConfigDir;

		const {resetPreferencesCache} = await import('./preferences.js');
		resetPreferencesCache();
		const {reloadAppConfig: reload, getAppConfig} = await import('./index.js');
		reload();
		assertion(getAppConfig());
	} finally {
		clearAppConfig();
		process.chdir(originalCwd);
		if (originalConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
		const {resetPreferencesCache} = await import('./preferences.js');
		resetPreferencesCache();
	}
}

test.serial(
	'loadAppConfig reads nanocoder.verify.trustLevel/pollIntervalMs from agents.config.json',
	async t => {
		await withVerifyConfig(
			'verify-basic',
			{nanocoder: {verify: {trustLevel: 'auto-fix', pollIntervalMs: 5000}}},
			{},
			appConfig => {
				t.is(appConfig.verify?.trustLevel, 'auto-fix');
				t.is(appConfig.verify?.pollIntervalMs, 5000);
			},
		);
	},
);

test.serial(
	'loadAppConfig reads nanocoder.verify.required next to the CI-watch settings',
	async t => {
		await withVerifyConfig(
			'verify-required-with-ci-watch',
			{
				nanocoder: {
					verify: {
						trustLevel: 'auto-fix',
						pollIntervalMs: 5000,
						required: ['pnpm test'],
					},
				},
			},
			{},
			appConfig => {
				t.deepEqual(appConfig.verify, {
					trustLevel: 'auto-fix',
					pollIntervalMs: 5000,
					required: ['pnpm test'],
				});
			},
		);
	},
);

test.serial(
	'loadAppConfig ignores an invalid nanocoder.verify.trustLevel value',
	async t => {
		await withVerifyConfig(
			'verify-invalid-trust',
			{nanocoder: {verify: {trustLevel: 'yolo'}}},
			{},
			appConfig => {
				t.is(appConfig.verify?.trustLevel, undefined);
			},
		);
	},
);

test.serial(
	"ciWatch.enabled always comes from preferences, even when agents.config.json sets verify",
	async t => {
		await withVerifyConfig(
			'ciwatch-enabled-from-preferences',
			{nanocoder: {verify: {trustLevel: 'full-commit'}}},
			{ciWatch: {enabled: true}},
			appConfig => {
				t.true(appConfig.ciWatch?.enabled);
			},
		);
	},
);

test.serial(
	"ciWatch's pollIntervalMs prefers the project-level verify override over preferences",
	async t => {
		await withVerifyConfig(
			'ciwatch-poll-override',
			{nanocoder: {verify: {pollIntervalMs: 5000}}},
			{ciWatch: {enabled: true, pollIntervalMs: 60000, maxPollIntervalMs: 600000}},
			appConfig => {
				t.is(appConfig.ciWatch?.pollIntervalMs, 5000);
				// maxPollIntervalMs has no project override in this fixture, so
				// the preferences value still comes through.
				t.is(appConfig.ciWatch?.maxPollIntervalMs, 600000);
			},
		);
	},
);

test.serial('reloadAppConfig invalidates cached agents config', t => {
	const dir = join(
		tmpdir(),
		`nanocoder-config-cache-${Date.now()}`,
	);
	const configFile = join(dir, 'agents.config.json');

	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;

	try {
		mkdirSync(dir, {recursive: true});

		writeFileSync(
			configFile,
			JSON.stringify({nanocoder: {defaultMode: 'plan'}}),
		);

		process.chdir(dir);
		process.env.NANOCODER_CONFIG_DIR = join(dir, 'global');

		clearAppConfig();

		t.is(loadDefaultMode(), 'plan');
		t.is(loadDefaultMode(), 'plan');

		// Preserve the original file timestamp and size.
		const before = statSync(configFile);

		writeFileSync(
			configFile,
			JSON.stringify({nanocoder: {defaultMode: 'yolo'}}),
		);

		utimesSync(configFile, before.atime, before.mtime);

		// Explicit reload must discard cached JSON.
		reloadAppConfig();

		t.is(loadDefaultMode(), 'yolo');
	} finally {
		process.chdir(originalCwd);

		if (originalConfigDir === undefined) {
			delete process.env.NANOCODER_CONFIG_DIR;
		} else {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		}

		clearAppConfig();
		rmSync(dir, {recursive: true, force: true});
	}
});


test.serial('agents config cache detects external file modifications', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-agents-cache-'));
	const configFile = join(dir, 'agents.config.json');

	const originalCwd = process.cwd();
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;

	try {
		process.chdir(dir);
		process.env.NANOCODER_CONFIG_DIR = join(dir, 'global');

		writeFileSync(
			configFile,
			JSON.stringify({nanocoder: {defaultMode: 'plan'}}),
		);

		clearAppConfig();

		t.is(loadDefaultMode(), 'plan');

		// Simulate an external modification.
		writeFileSync(
			configFile,
			JSON.stringify({nanocoder: {defaultMode: 'yolo'}}),
		);

		// Guarantee a different modification timestamp.
		const changedTime = new Date(Date.now() + 60_000);
		utimesSync(configFile, changedTime, changedTime);

		// No reloadAppConfig() here.
		t.is(loadDefaultMode(), 'yolo');
	} finally {
		process.chdir(originalCwd);

		if (originalConfigDir === undefined) {
			delete process.env.NANOCODER_CONFIG_DIR;
		} else {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		}

		clearAppConfig();
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial(
	'loadAppConfig reads nanocoder.firewall from agents.config.json',
	async t => {
		await withVerifyConfig(
			'firewall-config',
			{
				nanocoder: {
					firewall: {
						enabled: true,
						mode: 'strict',
						protectedPatterns: ['src/**/*.test.ts'],
						rules: {
							blockAnyTypeInjection: false,
						},
					},
				},
			},
			{},
			appConfig => {
				t.is(appConfig.firewall?.enabled, true);
				t.is(appConfig.firewall?.mode, 'strict');
				t.deepEqual(appConfig.firewall?.protectedPatterns, ['src/**/*.test.ts']);
				t.is(appConfig.firewall?.rules?.blockAnyTypeInjection, false);
			},
		);
	},
);

test.serial(
	'loadAppConfig reads agents.config.json that starts with a UTF-8 BOM',
	async t => {
		const originalCwd = process.cwd();
		const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const testSubdir = join(verifyTestDir, 'bom-config');
		const globalConfigDir = join(testSubdir, 'global-config');
		mkdirSync(testSubdir, {recursive: true});
		mkdirSync(globalConfigDir, {recursive: true});

		try {
			writeFileSync(
				join(testSubdir, 'agents.config.json'),
				'\uFEFF' +
					JSON.stringify({nanocoder: {retries: {maxEmptyTurns: 7}}}),
				'utf-8',
			);
			process.chdir(testSubdir);
			process.env.NANOCODER_CONFIG_DIR = globalConfigDir;

			const {resetPreferencesCache} = await import('./preferences.js');
			resetPreferencesCache();
			const {reloadAppConfig: reload, getAppConfig} = await import(
				'./index.js'
			);
			reload();
			t.is(getAppConfig().retries?.maxEmptyTurns, 7);
		} finally {
			clearAppConfig();
			process.chdir(originalCwd);
			if (originalConfigDir !== undefined) {
				process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
			} else {
				delete process.env.NANOCODER_CONFIG_DIR;
			}
			const {resetPreferencesCache} = await import('./preferences.js');
			resetPreferencesCache();
		}
	},
);

test.serial(
	'config set round-trips an agents.config.json that starts with a UTF-8 BOM',
	t => {
		const originalCwd = process.cwd();
		const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const testSubdir = join(verifyTestDir, 'bom-config-set');
		const configFile = join(testSubdir, 'agents.config.json');
		mkdirSync(testSubdir, {recursive: true});

		try {
			writeFileSync(
				configFile,
				'\uFEFF' +
					JSON.stringify({nanocoder: {lsp: {autoDiscover: false}}}),
				'utf-8',
			);
			process.chdir(testSubdir);
			// getClosestConfigFile skips the cwd lookup once NANOCODER_CONFIG_DIR
			// is set, so the env var has to go for the project file to be the
			// active write target.
			delete process.env.NANOCODER_CONFIG_DIR;

			updateConfigNestedValue('retries', 'maxEmptyTurns', 9);

			const raw = readFileSync(configFile, 'utf-8');
			const written = JSON.parse(raw) as {
				nanocoder?: {retries?: {maxEmptyTurns?: number}; lsp?: unknown};
			};
			t.is(written.nanocoder?.retries?.maxEmptyTurns, 9);
			t.deepEqual(written.nanocoder?.lsp, {autoDiscover: false});
			// The atomic rewrite normalises the file, dropping the BOM.
			t.false(raw.startsWith('\uFEFF'));
		} finally {
			clearAppConfig();
			process.chdir(originalCwd);
			if (originalConfigDir !== undefined) {
				process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
			} else {
				delete process.env.NANOCODER_CONFIG_DIR;
			}
		}
	},
);

test.serial(
	'invalid project agents.config.json reports a single parse error and falls back to global config',
	t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-broken-config-'));
		const projectDir = join(dir, 'project');
		const globalDir = join(dir, 'global');
		mkdirSync(projectDir, {recursive: true});
		mkdirSync(globalDir, {recursive: true});

		const projectConfigFile = join(projectDir, 'agents.config.json');
		const globalConfigFile = join(globalDir, 'agents.config.json');

		// Invalid JSON with trailing comma in project file
		writeFileSync(
			projectConfigFile,
			'{"nanocoder": {"providers": [{"name":"a","models":["m"],"baseUrl":"http://x"},]}}',
			'utf-8',
		);

		// Valid global config with provider global-one
		writeFileSync(
			globalConfigFile,
			JSON.stringify({
				nanocoder: {
					providers: [
						{
							name: 'global-one',
							models: ['m-global'],
							baseUrl: 'http://global',
						},
					],
				},
			}),
			'utf-8',
		);

		const capturedMessages: Array<{type: string; message: string}> = [];

		const originalCwd = process.cwd();
		const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const originalSkipGlobal = process.env.NANOCODER_SKIP_GLOBAL_CONFIG;

		try {
			process.chdir(projectDir);
			process.env.NANOCODER_CONFIG_DIR = globalDir;
			delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;

			clearAppConfig();
			setMessageQueueSink(null);

			// First read happens before any sink is set (e.g. resolveActiveProfile at CLI startup)
			resolveActiveProfile();
			t.is(capturedMessages.length, 0, 'No error captured before sink is set');

			// Now install the sink (plain shell or TUI mounts)
			setMessageQueueSink((type, message) => {
				capturedMessages.push({type, message});
			});

			reloadAppConfig();
			const config = getAppConfig();

			// Count error messages
			const errors = capturedMessages.filter(m => m.type === 'error');
			t.is(
				errors.length,
				1,
				`Expected exactly 1 error message for broken project config, got: ${JSON.stringify(errors.map(e => e.message))}`,
			);
			t.true(
				errors[0]!.message.includes(projectConfigFile),
				'Error message should name the file',
			);
			t.regex(
				errors[0]!.message,
				/SyntaxError/i,
				'Error message should contain JSON syntax error',
			);
			t.true(
				errors[0]!.message.includes('project config skipped'),
				'Error message should say project config skipped',
			);

			// Verify fallback to global provider
			t.is(config.providers.length, 1);
			t.is(config.providers[0]?.name, 'global-one');
		} finally {
			setMessageQueueSink(null);
			process.chdir(originalCwd);

			if (originalConfigDir === undefined) {
				delete process.env.NANOCODER_CONFIG_DIR;
			} else {
				process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
			}

			if (originalSkipGlobal === undefined) {
				delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;
			} else {
				process.env.NANOCODER_SKIP_GLOBAL_CONFIG = originalSkipGlobal;
			}

			clearAppConfig();
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'invalid global agents.config.json reports a single parse error',
	t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-broken-global-'));
		const projectDir = join(dir, 'project');
		const globalDir = join(dir, 'global');
		mkdirSync(projectDir, {recursive: true});
		mkdirSync(globalDir, {recursive: true});

		const globalConfigFile = join(globalDir, 'agents.config.json');

		// Invalid JSON with trailing comma in global file
		writeFileSync(
			globalConfigFile,
			'{"nanocoder": {"providers": [{"name":"a","models":["m"],"baseUrl":"http://x"},]}}',
			'utf-8',
		);

		const capturedMessages: Array<{type: string; message: string}> = [];
		setMessageQueueSink((type, message) => {
			capturedMessages.push({type, message});
		});

		const originalCwd = process.cwd();
		const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const originalSkipGlobal = process.env.NANOCODER_SKIP_GLOBAL_CONFIG;

		try {
			process.chdir(projectDir);
			process.env.NANOCODER_CONFIG_DIR = globalDir;
			delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;

			clearAppConfig();
			reloadAppConfig();
			getAppConfig();

			// Count error messages
			const errors = capturedMessages.filter(m => m.type === 'error');
			t.is(
				errors.length,
				1,
				`Expected exactly 1 error message for broken global config, got: ${JSON.stringify(errors.map(e => e.message))}`,
			);
			t.true(
				errors[0]!.message.includes(globalConfigFile),
				'Error message should name the file',
			);
			t.regex(
				errors[0]!.message,
				/SyntaxError/i,
				'Error message should contain JSON syntax error',
			);
			t.true(
				errors[0]!.message.includes('global config skipped'),
				'Error message should say global config skipped',
			);
		} finally {
			setMessageQueueSink(null);
			process.chdir(originalCwd);

			if (originalConfigDir === undefined) {
				delete process.env.NANOCODER_CONFIG_DIR;
			} else {
				process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
			}

			if (originalSkipGlobal === undefined) {
				delete process.env.NANOCODER_SKIP_GLOBAL_CONFIG;
			} else {
				process.env.NANOCODER_SKIP_GLOBAL_CONFIG = originalSkipGlobal;
			}

			clearAppConfig();
			rmSync(dir, {recursive: true, force: true});
		}
	},
);
