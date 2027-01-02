import {EventEmitter} from 'node:events';
import {chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'ava';
import {setMessageQueueSink} from '@/utils/message-queue-core';
import {
	LSPManager,
	type LSPManagerConfig,
	getLSPManager,
	normalizeUri,
	resetLSPManager,
	uncoveredDiscoveredLanguages,
} from './lsp-manager';

const FAKE_LSP_SERVER = `
let buf = '';
const reply = (id, result) => {
	const body = JSON.stringify({jsonrpc: '2.0', id, result});
	process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
};
process.stdin.on('data', chunk => {
	buf += chunk;
	for (;;) {
		const end = buf.indexOf('\\r\\n\\r\\n');
		if (end === -1) return;
		const len = Number(/Content-Length: (\\d+)/i.exec(buf.slice(0, end))[1]);
		if (buf.length < end + 4 + len) return;
		const msg = JSON.parse(buf.slice(end + 4, end + 4 + len));
		buf = buf.slice(end + 4 + len);
		if (msg.method === 'initialize') reply(msg.id, {capabilities: {}});
		else if (msg.method === 'shutdown') reply(msg.id, null);
		else if (msg.method === 'exit') process.exit(0);
	}
});
`;

console.log(`\nlsp-manager.spec.ts`);

// Reset the singleton before each test to ensure isolation
test.beforeEach(async () => {
	await resetLSPManager();
});

// Clean up after all tests
test.afterEach(async () => {
	await resetLSPManager();
});

// Constructor tests
test('LSPManager - creates with default config', t => {
	const manager = new LSPManager();
	t.truthy(manager);
	t.true(manager instanceof EventEmitter);
});

test('LSPManager - creates with custom rootUri', t => {
	const manager = new LSPManager({
		rootUri: 'file:///custom/path',
	});
	t.truthy(manager);
});

test('LSPManager - creates with servers config', t => {
	const manager = new LSPManager({
		servers: [
			{
				name: 'test-server',
				command: 'test',
				languages: ['ts'],
			},
		],
	});
	t.truthy(manager);
});

// isInitialized tests
test('LSPManager - isInitialized returns false before initialization', t => {
	const manager = new LSPManager();
	t.false(manager.isInitialized());
});

// getConnectedServers tests
test('LSPManager - getConnectedServers returns empty array initially', t => {
	const manager = new LSPManager();
	t.deepEqual(manager.getConnectedServers(), []);
});

// getSupportedLanguages tests
test('LSPManager - getSupportedLanguages returns empty array initially', t => {
	const manager = new LSPManager();
	t.deepEqual(manager.getSupportedLanguages(), []);
});

// hasLanguageSupport tests
test('LSPManager - hasLanguageSupport returns false when no servers', t => {
	const manager = new LSPManager();
	t.false(manager.hasLanguageSupport('test.ts'));
	t.false(manager.hasLanguageSupport('test.py'));
	t.false(manager.hasLanguageSupport('test.go'));
});

// getStatus tests
test('LSPManager - getStatus returns correct initial state', t => {
	const manager = new LSPManager();
	const status = manager.getStatus();

	t.false(status.initialized);
	t.deepEqual(status.servers, []);
});

// getAllDiagnostics tests
test('LSPManager - getAllDiagnostics returns empty array initially', t => {
	const manager = new LSPManager();
	t.deepEqual(manager.getAllDiagnostics(), []);
});

// getDiagnostics tests
test('LSPManager - getDiagnostics returns empty array for unknown file', async t => {
	const manager = new LSPManager();
	const result = await manager.getDiagnostics('/test/file.ts');
	t.deepEqual(result, []);
});

// getCompletions tests
test('LSPManager - getCompletions returns empty array when no client', async t => {
	const manager = new LSPManager();
	const result = await manager.getCompletions('/test/file.ts', 0, 0);
	t.deepEqual(result, []);
});

// getCodeActions tests
test('LSPManager - getCodeActions returns empty array when no client', async t => {
	const manager = new LSPManager();
	const result = await manager.getCodeActions('/test/file.ts', 0, 0, 1, 10);
	t.deepEqual(result, []);
});

test('LSPManager - getCodeActions accepts optional diagnostics', async t => {
	const manager = new LSPManager();
	const diagnostics = [
		{
			range: {
				start: {line: 0, character: 0},
				end: {line: 0, character: 5},
			},
			message: 'Test error',
		},
	];
	const result = await manager.getCodeActions(
		'/test/file.ts',
		0,
		0,
		1,
		10,
		diagnostics,
	);
	t.deepEqual(result, []);
});

// formatDocument tests
test('LSPManager - formatDocument returns empty array when no client', async t => {
	const manager = new LSPManager();
	const result = await manager.formatDocument('/test/file.ts');
	t.deepEqual(result, []);
});

test('LSPManager - formatDocument accepts options', async t => {
	const manager = new LSPManager();
	const result = await manager.formatDocument('/test/file.ts', {
		tabSize: 4,
		insertSpaces: false,
	});
	t.deepEqual(result, []);
});

// openDocument tests
test('LSPManager - openDocument returns false when no client available', async t => {
	const manager = new LSPManager();
	const result = await manager.openDocument('/test/file.ts');
	t.false(result);
});

test('LSPManager - openDocument returns false for unsupported extension', async t => {
	const manager = new LSPManager();
	const result = await manager.openDocument('/test/file.xyz');
	t.false(result);
});

// updateDocument tests
test('LSPManager - updateDocument returns false when no client available', t => {
	const manager = new LSPManager();
	const result = manager.updateDocument('/test/file.ts', 'new content');
	t.false(result);
});

// closeDocument tests
test('LSPManager - closeDocument returns false when no client available', t => {
	const manager = new LSPManager();
	const result = manager.closeDocument('/test/file.ts');
	t.false(result);
});

// shutdown tests
test('LSPManager - shutdown does not throw when not initialized', async t => {
	const manager = new LSPManager();
	await t.notThrowsAsync(async () => {
		await manager.shutdown();
	});
});

test('LSPManager - shutdown clears state', async t => {
	const manager = new LSPManager();
	await manager.shutdown();

	t.false(manager.isInitialized());
	t.deepEqual(manager.getConnectedServers(), []);
	t.deepEqual(manager.getSupportedLanguages(), []);
});

// Event emitter tests
test('LSPManager - is an EventEmitter', t => {
	const manager = new LSPManager();
	t.true(manager instanceof EventEmitter);
});

test('LSPManager - can add diagnostics listeners', t => {
	const manager = new LSPManager();
	let called = false;

	manager.on('diagnostics', () => {
		called = true;
	});

	manager.emit('diagnostics', {uri: 'test', diagnostics: []});
	t.true(called);
});

test('LSPManager - can remove listeners', t => {
	const manager = new LSPManager();
	let count = 0;

	const listener = () => count++;
	manager.on('diagnostics', listener);
	manager.emit('diagnostics', {uri: 'test', diagnostics: []});
	t.is(count, 1);

	manager.off('diagnostics', listener);
	manager.emit('diagnostics', {uri: 'test', diagnostics: []});
	t.is(count, 1);
});

// Singleton tests
test('getLSPManager - returns an LSPManager instance', async t => {
	const manager = await getLSPManager();
	t.truthy(manager);
	t.true(manager instanceof LSPManager);
});

test('getLSPManager - returns same instance on multiple calls', async t => {
	const manager1 = await getLSPManager();
	const manager2 = await getLSPManager();
	t.is(manager1, manager2);
});

test('getLSPManager - accepts config on first call', async t => {
	const manager = await getLSPManager({rootUri: 'file:///test'});
	t.truthy(manager);
});

test('getLSPManager - prevents race conditions with concurrent calls', async t => {
	await resetLSPManager();
	// Call getLSPManager multiple times concurrently
	const [manager1, manager2, manager3] = await Promise.all([
		getLSPManager(),
		getLSPManager(),
		getLSPManager(),
	]);
	// All should return the same instance
	t.is(manager1, manager2);
	t.is(manager2, manager3);
});

// resetLSPManager tests
test('resetLSPManager - creates fresh instance after reset', async t => {
	const manager1 = await getLSPManager();
	await resetLSPManager();
	const manager2 = await getLSPManager();

	t.not(manager1, manager2);
});

test('resetLSPManager - does not throw when no instance exists', async t => {
	await resetLSPManager();
	await t.notThrowsAsync(async () => {
		await resetLSPManager();
	});
});

// initialize tests
test('LSPManager - initialize returns array of results', async t => {
	const manager = new LSPManager();
	const results = await manager.initialize({
		autoDiscover: false,
		servers: [],
	});

	t.true(Array.isArray(results));
});

test('LSPManager - initialize sets initialized flag', async t => {
	const manager = new LSPManager();
	await manager.initialize({
		autoDiscover: false,
		servers: [],
	});

	t.true(manager.isInitialized());
});

test('LSPManager - initialize accepts onProgress callback', async t => {
	const manager = new LSPManager();
	const progressResults: unknown[] = [];

	await manager.initialize({
		autoDiscover: false,
		servers: [],
		onProgress: result => {
			progressResults.push(result);
		},
	});

	// With no servers, there should be no progress callbacks
	t.deepEqual(progressResults, []);
});

// Config validation
test('LSPManager - handles empty config', t => {
	const manager = new LSPManager({});
	t.truthy(manager);
});

test('LSPManager - handles config with all options', t => {
	const config: LSPManagerConfig = {
		rootUri: 'file:///workspace',
		servers: [
			{
				name: 'test',
				command: 'test',
				languages: ['ts'],
			},
		],
		autoDiscover: false,
		onProgress: () => {},
	};

	const manager = new LSPManager(config);
	t.truthy(manager);
});

// File path handling
test('LSPManager - handles absolute paths', async t => {
	const manager = new LSPManager();
	const result = await manager.openDocument('/absolute/path/file.ts');
	t.false(result); // No client, but shouldn't throw
});

test('LSPManager - handles file:// URIs', async t => {
	const manager = new LSPManager();
	const result = await manager.openDocument('file:///test/file.ts');
	t.false(result); // No client, but shouldn't throw
});

// Extension detection
test('LSPManager - hasLanguageSupport handles various extensions', t => {
	const manager = new LSPManager();

	// All should return false when no servers are connected
	t.false(manager.hasLanguageSupport('file.ts'));
	t.false(manager.hasLanguageSupport('file.tsx'));
	t.false(manager.hasLanguageSupport('file.js'));
	t.false(manager.hasLanguageSupport('file.py'));
	t.false(manager.hasLanguageSupport('file.rs'));
	t.false(manager.hasLanguageSupport('file.go'));
});

// Diagnostics result structure
test('LSPManager - getAllDiagnostics returns correct structure', t => {
	const manager = new LSPManager();
	const results = manager.getAllDiagnostics();

	t.true(Array.isArray(results));
	// Each result should have uri and diagnostics properties
	for (const result of results) {
		t.truthy(result.uri !== undefined);
		t.truthy(result.diagnostics !== undefined);
	}
});

// Status structure
test('LSPManager - getStatus returns correct structure', t => {
	const manager = new LSPManager();
	const status = manager.getStatus();

	t.true(typeof status.initialized === 'boolean');
	t.true(Array.isArray(status.servers));

	for (const server of status.servers) {
		t.truthy(server.name !== undefined);
		t.true(typeof server.ready === 'boolean');
		t.true(Array.isArray(server.languages));
	}
});

test.serial('failed startup leaves the manager uninitialized', async t => {
	const manager = new LSPManager();
	t.teardown(() => manager.shutdown());
	const results = await manager.initialize({
		autoDiscover: false,
		servers: [{
			name: 'broken',
			command: process.execPath,
			args: ['-e', 'process.exit(1)'],
			languages: ['ts'],
		}],
	});
	t.false(results[0]!.success);
	t.false(manager.isInitialized());
	t.false(manager.getStatus().initialized);
	t.regex(manager.getUnavailableReason('test.ts') ?? '', /broken/);
});

// Content parameter in openDocument
test('LSPManager - openDocument accepts optional content', async t => {
	const manager = new LSPManager();
	const result = await manager.openDocument('/test/file.ts', 'const x = 1;');
	t.false(result); // No client, but should accept content parameter
});

// Multi-line range in getCodeActions
test('LSPManager - getCodeActions handles multi-line ranges', async t => {
	const manager = new LSPManager();
	const result = await manager.getCodeActions('/test/file.ts', 0, 0, 100, 50);
	t.deepEqual(result, []);
});

// Formatting options
test('LSPManager - formatDocument with full options', async t => {
	const manager = new LSPManager();
	const result = await manager.formatDocument('/test/file.ts', {
		tabSize: 4,
		insertSpaces: false,
		trimTrailingWhitespace: true,
		insertFinalNewline: true,
		trimFinalNewlines: true,
	});
	t.deepEqual(result, []);
});

// Edge cases
test('LSPManager - handles file with no extension', async t => {
	const manager = new LSPManager();
	const result = await manager.openDocument('/test/Makefile');
	t.false(result);
});

test('LSPManager - handles hidden files', async t => {
	const manager = new LSPManager();
	const result = await manager.openDocument('/test/.gitignore');
	t.false(result);
});

test('LSPManager - getDiagnostics handles paths with spaces', async t => {
	const manager = new LSPManager();
	const result = await manager.getDiagnostics('/test/my file.ts');
	t.deepEqual(result, []);
});

test('LSPManager - getDiagnostics handles paths with special chars', async t => {
	const manager = new LSPManager();
	const result = await manager.getDiagnostics('/test/[special]/file.ts');
	t.deepEqual(result, []);
});

// Unicode file paths
test('LSPManager - handles unicode file paths', async t => {
	const manager = new LSPManager();
	const result = await manager.openDocument('/test/файл.ts');
	t.false(result);
});

// Completion position
test('LSPManager - getCompletions with various positions', async t => {
	const manager = new LSPManager();

	// Start of file
	t.deepEqual(await manager.getCompletions('/test.ts', 0, 0), []);

	// Middle of file
	t.deepEqual(await manager.getCompletions('/test.ts', 50, 25), []);

	// Large line number
	t.deepEqual(await manager.getCompletions('/test.ts', 10000, 0), []);
});

// Shutdown and reinitialize
test('LSPManager - can shutdown and reinitialize', async t => {
	const manager = new LSPManager();

	await manager.initialize({autoDiscover: false, servers: []});
	t.true(manager.isInitialized());

	await manager.shutdown();
	t.false(manager.isInitialized());

	await manager.initialize({autoDiscover: false, servers: []});
	t.true(manager.isInitialized());
});

// Event handling after shutdown
test('LSPManager - events still work after shutdown', async t => {
	const manager = new LSPManager();
	await manager.shutdown();

	let called = false;
	manager.on('diagnostics', () => {
		called = true;
	});

	manager.emit('diagnostics', {uri: 'test', diagnostics: []});
	t.true(called);
});

// fileToUri: paths must become valid, percent-encoded, absolute file URIs so
// they match the URIs language servers publish diagnostics under.
const toUri = (filePath: string): string =>
	(
		new LSPManager() as unknown as {fileToUri(p: string): string}
	).fileToUri(filePath);

const tempUri = normalizeUri(pathToFileURL(tmpdir()).href).replace(/\/$/, '');

test('fileToUri - plain absolute path', t => {
	t.is(toUri(join(tmpdir(), 'proj/src/app.ts')), `${tempUri}/proj/src/app.ts`);
});

test('fileToUri - percent-encodes spaces', t => {
	t.is(
		toUri(join(tmpdir(), 'my proj/bad file.ts')),
		`${tempUri}/my%20proj/bad%20file.ts`,
	);
});

test('fileToUri - percent-encodes non-ASCII', t => {
	t.is(
		toUri(join(tmpdir(), '中文/文件.ts')),
		`${tempUri}/%E4%B8%AD%E6%96%87/%E6%96%87%E4%BB%B6.ts`,
	);
});

test('fileToUri - encodes # and % instead of truncating', t => {
	t.is(toUri(join(tmpdir(), 'h#sh/p%ct.ts')), `${tempUri}/h%23sh/p%25ct.ts`);
});

test('fileToUri - resolves relative paths against cwd', t => {
	const original = process.cwd;
	process.cwd = () => join(tmpdir(), 'work dir');
	try {
		t.is(toUri('src/app.ts'), `${tempUri}/work%20dir/src/app.ts`);
	} finally {
		process.cwd = original;
	}
});

test('fileToUri - normalizes existing file URIs for the current platform', t => {
	t.is(
		toUri('file:///C:/src/app.ts'),
		process.platform === 'win32'
			? 'file:///c:/src/app.ts'
			: 'file:///C:/src/app.ts',
	);
});

test('normalizeUri - matches Windows drive casing and encoded colons', t => {
	t.is(
		normalizeUri('file:///C:/src/app.ts', {windows: true}),
		normalizeUri('file:///c%3A/src/app.ts', {windows: true}),
	);
	t.is(
		normalizeUri('file:///C:/Src/App.ts', {windows: true}),
		'file:///c:/Src/App.ts',
	);
});

test('normalizeUri - preserves POSIX path casing', t => {
	t.is(
		normalizeUri('file:///C:/Src/App.ts', {windows: false}),
		'file:///C:/Src/App.ts',
	);
	t.not(
		normalizeUri('file:///C:/Src/App.ts', {windows: false}),
		normalizeUri('file:///c:/src/app.ts', {windows: false}),
	);
});

test('normalizeUri - preserves non-file and unrepresentable URIs', t => {
	t.is(normalizeUri('untitled:Untitled-1'), 'untitled:Untitled-1');
	t.is(
		normalizeUri('file://server/share/app.ts', {windows: false}),
		'file://server/share/app.ts',
	);
	t.is(
		normalizeUri('file://server/share/App.ts', {windows: true}),
		'file://server/share/App.ts',
	);
});

test('uncoveredDiscoveredLanguages - keeps only languages not already covered', t => {
	const covered = new Set(['ts']);
	t.deepEqual(
		uncoveredDiscoveredLanguages(['ts', 'tsx', 'js', 'jsx'], covered),
		['tsx', 'js', 'jsx'],
	);
	t.deepEqual(uncoveredDiscoveredLanguages(['ts'], covered), []);
	t.deepEqual(uncoveredDiscoveredLanguages(['py'], covered), ['py']);
});

test.serial(
	'initialize keeps configured ts and leaves remaining languages to discovery',
	async t => {
		const originalPath = process.env.PATH;
		const originalPathExt = process.env.PATHEXT;
		const fixtureDir = mkdtempSync(join(tmpdir(), 'nanocoder-lsp-claim-'));
		const binDirectory = join(fixtureDir, 'bin');
		mkdirSync(binDirectory);
		const script = join(fixtureDir, 'fake-lsp.js');
		writeFileSync(script, FAKE_LSP_SERVER);
		const discoveredBin = join(binDirectory, 'typescript-language-server');
		writeFileSync(
			discoveredBin,
			`#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nexec "${process.execPath}" "${script}" "$@"\n`,
			'utf-8',
		);
		chmodSync(discoveredBin, 0o755);

		const manager = new LSPManager({
			rootUri: pathToFileURL(fixtureDir).href,
		});

		try {
			process.env.PATH = binDirectory;
			process.env.PATHEXT = originalPathExt;

			await manager.initialize({
				autoDiscover: true,
				servers: [
					{
						name: 'configured-ts',
						command: process.execPath,
						args: [script],
						languages: ['ts'],
					},
				],
			});

			const status = manager.getStatus();
			const configured = status.servers.find(s => s.name === 'configured-ts');
			const discovered = status.servers.find(
				s => s.name === 'typescript-language-server',
			);

			t.truthy(configured);
			t.truthy(discovered);
			t.deepEqual(configured!.languages.sort(), ['ts']);
			t.false(discovered!.languages.includes('ts'));
			t.true(discovered!.languages.includes('tsx'));
			t.true(discovered!.languages.includes('js'));
		} finally {
			await manager.shutdown();
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
			if (originalPathExt === undefined) delete process.env.PATHEXT;
			else process.env.PATHEXT = originalPathExt;
			rmSync(fixtureDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'initialize lets discovery claim ts when the configured server fails',
	async t => {
		const originalPath = process.env.PATH;
		const originalPathExt = process.env.PATHEXT;
		const fixtureDir = mkdtempSync(join(tmpdir(), 'nanocoder-lsp-fallback-'));
		const binDirectory = join(fixtureDir, 'bin');
		mkdirSync(binDirectory);
		const script = join(fixtureDir, 'fake-lsp.js');
		writeFileSync(script, FAKE_LSP_SERVER);
		const discoveredBin = join(binDirectory, 'typescript-language-server');
		writeFileSync(
			discoveredBin,
			`#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nexec "${process.execPath}" "${script}" "$@"\n`,
			'utf-8',
		);
		chmodSync(discoveredBin, 0o755);

		const manager = new LSPManager({
			rootUri: pathToFileURL(fixtureDir).href,
		});

		try {
			process.env.PATH = binDirectory;
			process.env.PATHEXT = originalPathExt;

			await manager.initialize({
				autoDiscover: true,
				servers: [
					{
						name: 'configured-ts',
						command: process.execPath,
						args: ['-e', 'process.exit(1)'],
						languages: ['ts'],
					},
				],
			});

			t.false(manager.isInitialized());
			t.true(manager.hasLanguageSupport('test.ts'));
			const status = manager.getStatus();
			t.falsy(status.servers.find(s => s.name === 'configured-ts'));
			const discovered = status.servers.find(
				s => s.name === 'typescript-language-server',
			);
			t.truthy(discovered);
			t.true(discovered!.languages.includes('ts'));
		} finally {
			await manager.shutdown();
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
			if (originalPathExt === undefined) delete process.env.PATHEXT;
			else process.env.PATHEXT = originalPathExt;
			rmSync(fixtureDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'initialize registers overlapping configured languages in config order',
	async t => {
		const fixtureDir = mkdtempSync(join(tmpdir(), 'nanocoder-lsp-order-'));
		const script = join(fixtureDir, 'fake-lsp.js');
		writeFileSync(script, FAKE_LSP_SERVER);
		const manager = new LSPManager({
			rootUri: pathToFileURL(fixtureDir).href,
		});

		const messages: string[] = [];
		setMessageQueueSink((_type, message) => messages.push(message));
		t.teardown(() => setMessageQueueSink(null));

		try {
			await manager.initialize({
				autoDiscover: false,
				servers: [
					{
						name: 'first-ts',
						command: process.execPath,
						args: [script],
						languages: ['ts'],
					},
					{
						name: 'second-ts',
						command: process.execPath,
						args: [script],
						languages: ['ts', 'tsx'],
					},
				],
			});

			t.true(manager.isInitialized());
			t.true(messages.some(message => message.includes('first-ts') &&
				message.includes('second-ts') && message.includes('.ts')));
			const status = manager.getStatus();
			const first = status.servers.find(s => s.name === 'first-ts');
			const second = status.servers.find(s => s.name === 'second-ts');
			t.deepEqual(first!.languages.sort(), ['ts']);
			t.deepEqual(second!.languages.sort(), ['tsx']);
		} finally {
			await manager.shutdown();
			rmSync(fixtureDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'initialize stops a discovered server that claims no languages',
	async t => {
		const originalPath = process.env.PATH;
		const originalPathExt = process.env.PATHEXT;
		const fixtureDir = mkdtempSync(join(tmpdir(), 'nanocoder-lsp-idle-'));
		const binDirectory = join(fixtureDir, 'bin');
		mkdirSync(binDirectory);
		const script = join(fixtureDir, 'fake-lsp.js');
		writeFileSync(script, FAKE_LSP_SERVER);
		const discoveredBin = join(binDirectory, 'typescript-language-server');
		writeFileSync(
			discoveredBin,
			`#!/bin/sh\nif [ "$1" = "--version" ]; then exit 0; fi\nexec "${process.execPath}" "${script}" "$@"\n`,
			'utf-8',
		);
		chmodSync(discoveredBin, 0o755);

		const manager = new LSPManager({
			rootUri: pathToFileURL(fixtureDir).href,
		});

		try {
			process.env.PATH = binDirectory;
			process.env.PATHEXT = originalPathExt;

			await manager.initialize({
				autoDiscover: true,
				servers: [
					{
						name: 'configured-ts',
						command: process.execPath,
						args: [script],
						languages: ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'],
					},
				],
			});

			const status = manager.getStatus();
			const configured = status.servers.find(s => s.name === 'configured-ts');
			t.truthy(configured);
			t.deepEqual(
				configured!.languages.sort(),
				['cjs', 'js', 'jsx', 'mjs', 'ts', 'tsx'],
			);
			t.falsy(
				status.servers.find(s => s.name === 'typescript-language-server'),
			);
		} finally {
			await manager.shutdown();
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
			if (originalPathExt === undefined) delete process.env.PATHEXT;
			else process.env.PATHEXT = originalPathExt;
			rmSync(fixtureDir, {recursive: true, force: true});
		}
	},
);
