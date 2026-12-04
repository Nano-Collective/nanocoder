import {spawn} from 'node:child_process';
import test from 'ava';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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

const CHILD_COUNT = 12;

/**
 * Child script: signals readiness once its module graph is loaded, sleeps on
 * a barrier file, then saves one credential. The sleeping poll (not a tight
 * spin) keeps the children from saturating the CPU while their siblings are
 * still booting.
 */
const CHILD_SCRIPT = `
import {existsSync, writeFileSync} from 'node:fs';
import {saveMCPOAuthCredential} from '@/config/mcp-oauth-credentials.js';
const [ready, barrier, url, token] = process.argv.slice(2);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
writeFileSync(ready, 'ready');
const deadline = Date.now() + 30_000;
while (!existsSync(barrier)) {
	if (Date.now() > deadline) process.exit(1);
	await sleep(2);
}
await saveMCPOAuthCredential(url, {
	tokens: {access_token: token, token_type: 'Bearer'},
});
`;

test.serial(
	'concurrent processes each keep their saved entry',
	async t => {
		t.timeout(120_000);
		const repoRoot = process.cwd();
		const fixtureDir = path.join(repoRoot, '.test-temp');
		fs.mkdirSync(fixtureDir, {recursive: true});
		const fixturePath = path.join(fixtureDir, 'mcp-oauth-child.mts');
		fs.writeFileSync(fixturePath, CHILD_SCRIPT);
		const barrierPath = path.join(fixtureDir, 'mcp-oauth-barrier');
		try {
			fs.rmSync(barrierPath, {force: true});
			for (let i = 0; i < CHILD_COUNT; i++) {
				fs.rmSync(path.join(fixtureDir, `mcp-oauth-ready-${i}`), {
					force: true,
				});
			}

			const children = Array.from({length: CHILD_COUNT}, (_, i) => {
				const child = spawn(
					process.execPath,
					[
						'--import',
						'tsx',
						fixturePath,
						path.join(fixtureDir, `mcp-oauth-ready-${i}`),
						barrierPath,
						`https://child-${i}.example.com/mcp`,
						`token-${i}`,
					],
					{
						cwd: repoRoot,
						env: {...process.env, NANOCODER_CONFIG_DIR: testConfigDir},
						// Keep stderr so a failed child explains itself; stdout
						// would only be noise.
						stdio: ['ignore', 'ignore', 'pipe'],
					},
				);
				let stderr = '';
				child.stderr?.on('data', chunk => {
					stderr += String(chunk);
				});
				t.teardown(() => {
					child.kill();
				});
				return {child, stderrOf: () => stderr};
			});

			// Wait until every child has loaded its module graph, so the
			// barrier below actually synchronizes the saves instead of
			// releasing children that have not booted yet.
			const readyDeadline = Date.now() + 30_000;
			while (true) {
				const allReady = Array.from(
					{length: CHILD_COUNT},
					(_, i) =>
						fs.existsSync(
							path.join(fixtureDir, `mcp-oauth-ready-${i}`),
						),
				).every(Boolean);
				if (allReady) break;
				if (Date.now() > readyDeadline) {
					t.fail('children did not report readiness in time');
					return;
				}
				await new Promise(resolve => setTimeout(resolve, 10));
			}

			// Release every child at once, mirroring the synchronized burst
			// from the issue report.
			fs.writeFileSync(barrierPath, 'go');

			const exits = await Promise.all(
				children.map(
					({child, stderrOf}) =>
						new Promise<number | null>((resolve, reject) => {
							child.on('error', reject);
							child.on('exit', code => {
								if (code === 0) {
									resolve(code);
								} else {
									reject(
										new Error(
											`child exited with code ${code}: ${stderrOf()}`,
										),
									);
								}
							});
						}),
				),
			);
			t.deepEqual(exits, Array(CHILD_COUNT).fill(0));

			const store = JSON.parse(
				fs.readFileSync(
					path.join(testConfigDir, 'mcp-oauth-credentials.json'),
					'utf-8',
				),
			) as Record<string, unknown>;
			t.is(Object.keys(store).length, CHILD_COUNT);
			for (let i = 0; i < CHILD_COUNT; i++) {
				t.is(
					(
						store[`https://child-${i}.example.com/mcp`] as {
							tokens?: {access_token?: string};
						}
					)?.tokens?.access_token,
					`token-${i}`,
				);
			}
		} finally {
			fs.rmSync(barrierPath, {force: true});
			fs.rmSync(fixturePath, {force: true});
			for (let i = 0; i < CHILD_COUNT; i++) {
				fs.rmSync(path.join(fixtureDir, `mcp-oauth-ready-${i}`), {
					force: true,
				});
			}
			try {
				fs.rmdirSync(fixtureDir);
			} catch {
				// Leave .test-temp if another test placed files in it.
			}
		}
	},
);
