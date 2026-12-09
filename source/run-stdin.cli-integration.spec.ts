import {spawn, spawnSync} from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'ava';
import {stripTurnContext} from '@/utils/turn-context';

const cliPath = fileURLToPath(new URL('./cli.tsx', import.meta.url));

const USAGE_ERROR = '`nanocoder run` needs a prompt';
// With an empty config dir the run gets as far as looking for a provider and
// stops there. Reaching that message means the prompt was accepted, which is
// what these tests need to know without calling a model.
const PAST_PROMPT_CHECK = 'No providers configured';

// `input` is what gets piped to stdin; undefined closes stdin empty, like
// CI with stdin on /dev/null.
function runCli(args: string[], input?: string) {
	const configDir = mkdtempSync(join(tmpdir(), 'nanocoder-stdin-'));
	try {
		return spawnSync(
			process.execPath,
			['--import=tsx', cliPath, '--trust-directory', ...args],
			{
				encoding: 'utf8',
				timeout: 30_000,
				input: input ?? '',
				env: {
					...process.env,
					NANOCODER_CONFIG_DIR: configDir,
					NODE_DISABLE_COMPILE_CACHE: '1',
					TSX_DISABLE_CACHE: '1',
				},
			},
		);
	} finally {
		rmSync(configDir, {recursive: true, force: true});
	}
}

test('run with no prompt and nothing piped is still a usage error', t => {
	const result = runCli(['run']);
	t.is(result.status, 1, result.stderr);
	t.true(result.stderr.includes(USAGE_ERROR), result.stderr);
	// The message now tells people about the pipe.
	t.true(result.stderr.includes('pipe one in'), result.stderr);
});

test('run with whitespace-only stdin and no prompt is still a usage error', t => {
	const result = runCli(['run'], ' \n\n');
	t.is(result.status, 1, result.stderr);
	t.true(result.stderr.includes(USAGE_ERROR), result.stderr);
});

test('piped stdin alone is accepted as the prompt', t => {
	const result = runCli(['run'], 'why did this fail\n');
	t.false(result.stderr.includes(USAGE_ERROR), result.stderr);
	t.true(result.stderr.includes(PAST_PROMPT_CHECK), result.stderr);
});

test('piped stdin alongside a positional prompt is accepted', t => {
	const result = runCli(['run', 'write a commit message'], 'diff --git a b\n');
	t.false(result.stderr.includes(USAGE_ERROR), result.stderr);
	t.true(result.stderr.includes(PAST_PROMPT_CHECK), result.stderr);
});

test('--prompt-file - reads the prompt from stdin', t => {
	const result = runCli(['run', '--prompt-file', '-'], 'summarize this\n');
	t.false(result.stderr.includes(USAGE_ERROR), result.stderr);
	t.false(result.stderr.includes('Could not read'), result.stderr);
	t.true(result.stderr.includes(PAST_PROMPT_CHECK), result.stderr);
});

test('--prompt-file - with an empty pipe has no prompt to run', t => {
	const result = runCli(['run', '--prompt-file', '-']);
	t.is(result.status, 1, result.stderr);
	t.true(result.stderr.includes(USAGE_ERROR), result.stderr);
});

test('--prompt-file <file> still takes stdin as extra input', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-stdin-file-'));
	try {
		const file = join(dir, 'prompt.txt');
		writeFileSync(file, 'summarize the log');
		const result = runCli(['run', '--prompt-file', file], 'ERROR: boom\n');
		t.false(result.stderr.includes(USAGE_ERROR), result.stderr);
		t.true(result.stderr.includes(PAST_PROMPT_CHECK), result.stderr);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('an oversized pipe is read without failing the run', t => {
	// Well past MAX_STDIN_PROMPT_CHARS. Stopping early closes the pipe on the
	// writer, which must not turn into a crash here.
	const result = runCli(['run', 'summarize'], 'z'.repeat(500_000));
	t.false(result.stderr.includes(USAGE_ERROR), result.stderr);
	t.false(result.stderr.includes('Could not read stdin'), result.stderr);
	t.true(result.stderr.includes(PAST_PROMPT_CHECK), result.stderr);
});

test('--help documents piping and --prompt-file -', t => {
	const result = runCli(['--help']);
	t.is(result.status, 0, result.stderr);
	t.true(result.stdout.includes('Use "-" to read the prompt from stdin'));
	t.true(result.stdout.includes('git diff | nanocoder run'));
});

// The prompt that actually reaches the model, captured through a
// user-prompt-submit hook. Everything above tests the pieces; this tests that
// the piped text, the wrapper and the cut note survive the whole run.
const isWindows = process.platform === 'win32';

(isWindows ? test.skip : test)(
	'the prompt the model receives carries the stdin block and the cut note',
	async t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-stdin-e2e-'));
		const configDir = join(dir, 'cfg');
		mkdirSync(configDir);
		const requests: Array<{
			path: string | undefined;
			messages?: Array<{role?: string; content?: string}>;
		}> = [];
		const server = createServer((req, res) => {
			let raw = '';
			req.on('data', chunk => {
				raw += chunk;
			});
			req.on('end', () => {
				if (req.method !== 'POST') {
					res.writeHead(200).end('{}');
					return;
				}
				requests.push({
					path: req.url,
					...JSON.parse(raw),
				});
				res.writeHead(200, {'Content-Type': 'text/event-stream'});
				const base = {
					id: 'stdin-test',
					object: 'chat.completion.chunk',
					created: 0,
					model: 'm',
				};
				res.write(
					`data: ${JSON.stringify({...base, choices: [{index: 0, delta: {role: 'assistant', content: 'ok'}, finish_reason: null}]})}\n\n`,
				);
				res.write(
					`data: ${JSON.stringify({...base, choices: [{index: 0, delta: {}, finish_reason: 'stop'}]})}\n\n`,
				);
				res.end('data: [DONE]\n\n');
			});
		});
		try {
			await new Promise<void>((resolve, reject) => {
				server.once('error', reject);
				server.listen(0, '127.0.0.1', resolve);
			});
			const address = server.address();
			if (!address || typeof address === 'string') {
				throw new Error('The mock model server did not bind to a TCP port');
			}
			writeFileSync(
				join(configDir, 'agents.config.json'),
				JSON.stringify({
					nanocoder: {
						hooks: {
							'user-prompt-submit': [{command: 'true'}],
						},
					},
				}),
			);

			const result = await new Promise<{status: number | null; stderr: string}>(
				(resolve, reject) => {
					const child = spawn(
						process.execPath,
						[
							'--import=tsx',
							cliPath,
							'--trust-directory',
							'--plain',
							'run',
							'summarize the log',
						],
						{
							stdio: ['pipe', 'ignore', 'pipe'],
							timeout: 60_000,
							env: {
								...process.env,
								NANOCODER_CONFIG_DIR: configDir,
								NANOCODER_PROVIDERS: JSON.stringify([
									{
										name: 'local',
										baseUrl: `http://127.0.0.1:${address.port}/v1`,
										apiKey: 'k',
										models: ['m'],
									},
								]),
								NODE_DISABLE_COMPILE_CACHE: '1',
								TSX_DISABLE_CACHE: '1',
							},
						},
					);
					let stderr = '';
					child.stderr.setEncoding('utf8');
					child.stderr.on('data', chunk => {
						stderr += chunk;
					});
					child.once('error', reject);
					child.once('close', status => resolve({status, stderr}));
					child.stdin.on('error', error => {
						// The CLI intentionally stops reading after the stdin cap, so
						// a larger test payload can close the pipe before this write ends.
						if ((error as NodeJS.ErrnoException).code !== 'EPIPE') {
							reject(error);
						}
					});
					child.stdin.end('x'.repeat(150_000));
				},
			);
			t.is(result.status, 0, result.stderr);
			t.is(requests.length, 1, result.stderr);
			t.is(requests[0]?.path, '/v1/chat/completions');
			const raw = requests[0]?.messages?.find(
				message =>
					message.role === 'user' &&
					typeof message.content === 'string' &&
					message.content.includes('<stdin>'),
			)?.content;
			const prompt = raw === undefined ? undefined : stripTurnContext(raw);
			t.truthy(prompt, 'the user prompt reaches the local provider');
			if (!prompt) return;
			t.true(
				prompt.startsWith('summarize the log'),
				`prompt did not start with the positional prompt: ${prompt.slice(0, 80)}`,
			);
			t.regex(prompt, /\n\n<stdin>\n/);
			t.regex(prompt, /\n<\/stdin>$/);
			t.true(
				prompt.includes('[stdin truncated - kept the first 100000 characters]'),
				'the cut note did not reach the model prompt',
			);

			// The piped text itself is capped, so a huge pipe cannot fill the
			// context window.
			const start = prompt.indexOf('<stdin>\n') + '<stdin>\n'.length;
			const body = prompt.slice(start, prompt.indexOf('\n\n[stdin truncated'));
			t.is(body.length, 100_000, result.stderr);
		} finally {
			await new Promise<void>(resolve => server.close(() => resolve()));
			rmSync(dir, {recursive: true, force: true});
		}
	},
);
