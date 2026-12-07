import {spawn} from 'node:child_process';
import test from 'ava';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import {
	loadMCPOAuthCredential,
	mcpOAuthCredentialKey,
	removeMCPOAuthCredential,
	saveMCPOAuthCredential,
} from './mcp-oauth-credentials.js';

console.log(`\nmcp-oauth-credentials.spec.ts`);

let testConfigDir: string;
let originalConfigDir: string | undefined;

test.before(() => {
	testConfigDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'nanocoder-mcp-oauth-credentials-'),
	);
	originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = testConfigDir;
});

test.afterEach(() => {
	const credentialsPath = path.join(
		testConfigDir,
		'mcp-oauth-credentials.json',
	);
	if (fs.existsSync(credentialsPath)) {
		fs.unlinkSync(credentialsPath);
	}
});

test.after.always(() => {
	if (testConfigDir && fs.existsSync(testConfigDir)) {
		fs.rmSync(testConfigDir, {recursive: true, force: true});
	}
	if (originalConfigDir !== undefined) {
		process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
	} else {
		delete process.env.NANOCODER_CONFIG_DIR;
	}
});

const SERVER = 'https://mcp.example.com/mcp';

test.serial('mcpOAuthCredentialKey normalizes equivalent URLs', t => {
	t.is(
		mcpOAuthCredentialKey('https://MCP.Example.com/mcp#x'),
		'https://mcp.example.com/mcp',
	);
	t.is(
		mcpOAuthCredentialKey('https://mcp.example.com/'),
		'https://mcp.example.com',
	);
	t.is(
		mcpOAuthCredentialKey('https://mcp.example.com'),
		'https://mcp.example.com',
	);
	t.is(
		mcpOAuthCredentialKey('https://mcp.example.com/#section'),
		'https://mcp.example.com',
	);
	t.is(mcpOAuthCredentialKey('not a url'), 'not a url');
});

test.serial(
	'mcpOAuthCredentialKey preserves trailing slash in root-path query values',
	t => {
		const withSlash = mcpOAuthCredentialKey('https://example.com/?tenant=a/');
		const withoutSlash = mcpOAuthCredentialKey('https://example.com/?tenant=a');

		t.is(withSlash, 'https://example.com/?tenant=a/');
		t.is(withoutSlash, 'https://example.com/?tenant=a');
		t.not(withSlash, withoutSlash);

		// Same endpoint with or without explicit root slash before `?` or with a hash.
		t.is(
			mcpOAuthCredentialKey('https://example.com?tenant=a/'),
			'https://example.com/?tenant=a/',
		);
		t.is(
			mcpOAuthCredentialKey('https://example.com/?tenant=a/#frag'),
			'https://example.com/?tenant=a/',
		);
		t.is(
			mcpOAuthCredentialKey('https://example.com/?/'),
			'https://example.com/?/',
		);
	},
);

test.serial(
	'credentials for root-path URLs differing only by trailing query slash stay isolated',
	async t => {
		const urlWithSlash = 'https://example.com/?tenant=a/';
		const urlWithoutSlash = 'https://example.com/?tenant=a';

		await saveMCPOAuthCredential(urlWithSlash, {
			tokens: {access_token: 'tok-with-slash', token_type: 'Bearer'},
		});

		t.is(loadMCPOAuthCredential(urlWithoutSlash), null);
		t.is(
			loadMCPOAuthCredential(urlWithSlash)?.tokens?.access_token,
			'tok-with-slash',
		);

		await saveMCPOAuthCredential(urlWithoutSlash, {
			tokens: {access_token: 'tok-without-slash', token_type: 'Bearer'},
		});

		t.is(
			loadMCPOAuthCredential(urlWithSlash)?.tokens?.access_token,
			'tok-with-slash',
		);
		t.is(
			loadMCPOAuthCredential(urlWithoutSlash)?.tokens?.access_token,
			'tok-without-slash',
		);

		t.true(await removeMCPOAuthCredential(urlWithSlash));
		t.is(loadMCPOAuthCredential(urlWithSlash), null);
		t.is(
			loadMCPOAuthCredential(urlWithoutSlash)?.tokens?.access_token,
			'tok-without-slash',
		);
	},
);

test.serial('returns null when nothing is stored', t => {
	t.is(loadMCPOAuthCredential(SERVER), null);
});

test.serial('save merges tokens and client information', async t => {
	await saveMCPOAuthCredential(SERVER, {
		clientInformation: {client_id: 'abc'},
	});
	await saveMCPOAuthCredential(SERVER, {
		tokens: {access_token: 'tok', token_type: 'Bearer', expires_in: 3600},
		tokensSavedAt: 1234,
	});
	const loaded = loadMCPOAuthCredential(SERVER);
	t.is(loaded?.clientInformation?.client_id, 'abc');
	t.is(loaded?.tokens?.access_token, 'tok');
	t.is(loaded?.tokensSavedAt, 1234);
	// Two spellings of the same endpoint share one entry.
	t.is(
		loadMCPOAuthCredential('https://MCP.EXAMPLE.COM/mcp')?.tokens?.access_token,
		'tok',
	);
});

test.serial('credentials file is owner-only', async t => {
	await saveMCPOAuthCredential(SERVER, {
		tokens: {access_token: 'tok', token_type: 'Bearer'},
	});
	const credentialsPath = path.join(
		testConfigDir,
		'mcp-oauth-credentials.json',
	);
	t.true(fs.existsSync(credentialsPath));
	if (process.platform !== 'win32') {
		t.is(fs.statSync(credentialsPath).mode & 0o777, 0o600);
	}
});

test.serial('remove supports tokens-only, client-only and all scopes', async t => {
	await saveMCPOAuthCredential(SERVER, {
		clientInformation: {client_id: 'abc'},
		tokens: {access_token: 'tok', token_type: 'Bearer'},
		tokensSavedAt: 1,
	});

	t.true(await removeMCPOAuthCredential(SERVER, 'tokens'));
	let loaded = loadMCPOAuthCredential(SERVER);
	t.is(loaded?.tokens, undefined);
	t.is(loaded?.tokensSavedAt, undefined);
	t.is(loaded?.clientInformation?.client_id, 'abc');

	t.true(await removeMCPOAuthCredential(SERVER, 'client'));
	loaded = loadMCPOAuthCredential(SERVER);
	t.is(loaded?.clientInformation, undefined);

	t.true(await removeMCPOAuthCredential(SERVER));
	t.is(loadMCPOAuthCredential(SERVER), null);
	t.false(await removeMCPOAuthCredential(SERVER));
});

test.serial('other servers are untouched by a removal', async t => {
	await saveMCPOAuthCredential(SERVER, {
		tokens: {access_token: 'a', token_type: 'Bearer'},
	});
	await saveMCPOAuthCredential('https://other.example.com/mcp', {
		tokens: {access_token: 'b', token_type: 'Bearer'},
	});
	await removeMCPOAuthCredential(SERVER);
	t.is(
		loadMCPOAuthCredential('https://other.example.com/mcp')?.tokens
			?.access_token,
		'b',
	);
});

const WRITER_COUNT = 2;
const ENTRIES_PER_WRITER = 40;

/**
 * Child script: imports the built module before signalling readiness, waits on
 * a shared barrier, then saves a distinct batch of credentials concurrently.
 */
const CHILD_SCRIPT = `
import {existsSync, writeFileSync} from 'node:fs';
const [moduleUrl, readyPath, barrierPath, prefix, countText] = process.argv.slice(2);
const {saveMCPOAuthCredential} = await import(moduleUrl);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
writeFileSync(readyPath, 'ready');
const deadline = Date.now() + 30_000;
while (!existsSync(barrierPath)) {
	if (Date.now() > deadline) process.exit(1);
	await sleep(2);
}
await Promise.all(Array.from({length: Number(countText)}, (_, i) =>
	saveMCPOAuthCredential('https://' + prefix + '-' + i + '.example.com/mcp', {
		tokens: {access_token: prefix + '-token-' + i, token_type: 'Bearer'},
	}),
));
`;

test.serial(
	'two independent processes preserve every credential entry',
	async t => {
		t.timeout(120_000);
		const repoRoot = process.cwd();
		const builtModulePath = path.join(
			repoRoot,
			'dist',
			'config',
			'mcp-oauth-credentials.js',
		);
		if (!fs.existsSync(builtModulePath)) {
			t.fail('Built module is missing; run `pnpm run build` before this spec');
			return;
		}

		const fixtureDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'nanocoder-mcp-oauth-process-'),
		);
		const fixturePath = path.join(fixtureDir, 'child.mjs');
		const barrierPath = path.join(fixtureDir, 'go');
		fs.writeFileSync(fixturePath, CHILD_SCRIPT);
		try {
			const children = Array.from({length: WRITER_COUNT}, (_, writer) => {
				const readyPath = path.join(fixtureDir, `writer-${writer}.ready`);
				const prefix = `writer-${writer}`;
				const child = spawn(
					process.execPath,
					[
						fixturePath,
						pathToFileURL(builtModulePath).href,
						readyPath,
						barrierPath,
						prefix,
						String(ENTRIES_PER_WRITER),
					],
					{
						cwd: repoRoot,
						env: {...process.env, NANOCODER_CONFIG_DIR: testConfigDir},
						stdio: ['ignore', 'ignore', 'pipe'],
					},
				);
				let stderr = '';
				child.stderr?.on('data', chunk => {
					stderr += String(chunk);
				});
				let exitCode: number | null | undefined;
				const exited = new Promise<number | null>(resolveExit => {
					const finish = (code: number | null) => {
						exitCode = code;
						resolveExit(code);
					};
					child.on('error', () => finish(null));
					child.on('exit', finish);
				});
				t.teardown(() => child.kill());
				return {child, readyPath, exited, exitCode: () => exitCode, stderr: () => stderr};
			});

			const readyDeadline = Date.now() + 30_000;
			while (!children.every(({readyPath}) => fs.existsSync(readyPath))) {
				const failed = children.find(
					({readyPath, exitCode}) =>
						exitCode() !== undefined && !fs.existsSync(readyPath),
				);
				if (failed) {
					t.fail(`child failed before ready: ${failed.stderr()}`);
					return;
				}
				if (Date.now() > readyDeadline) {
					t.fail('children did not report readiness in time');
					return;
				}
				await new Promise(resolveWait => setTimeout(resolveWait, 10));
			}

			fs.writeFileSync(barrierPath, 'go');
			const exits = await Promise.all(children.map(({exited}) => exited));
			for (const [index, code] of exits.entries()) {
				t.is(code, 0, `writer ${index} failed: ${children[index]?.stderr()}`);
			}
			if (exits.some(code => code !== 0)) return;

			type StoredCredential = {tokens?: {access_token?: string}};
			const store = JSON.parse(
				fs.readFileSync(
					path.join(testConfigDir, 'mcp-oauth-credentials.json'),
					'utf-8',
				),
			) as Record<string, StoredCredential>;
			const expectedCount = WRITER_COUNT * ENTRIES_PER_WRITER;
			t.is(Object.keys(store).length, expectedCount);
			for (let writer = 0; writer < WRITER_COUNT; writer++) {
				for (let i = 0; i < ENTRIES_PER_WRITER; i++) {
					const prefix = `writer-${writer}`;
					t.is(
						store[`https://${prefix}-${i}.example.com/mcp`]?.tokens
							?.access_token,
						`${prefix}-token-${i}`,
					);
				}
			}
		} finally {
			fs.rmSync(fixtureDir, {recursive: true, force: true});
		}
	},
);
