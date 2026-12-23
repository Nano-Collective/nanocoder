import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import test from 'ava';
import type {EvaluationRun} from './history';

const repoRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	'../..',
);


test('runner preserves a regressed result and exits with status 2', async t => {
	const digest = 'a'.repeat(64);
	const model = 'fixture-model:1';
	const server = createServer((request, response) => {
		response.setHeader('content-type', 'application/json');
		if (request.url === '/api/version') response.end(JSON.stringify({version: '0.1.0'}));
		else if (request.url === '/api/tags') response.end(JSON.stringify({models: [{name: model, digest}]}));
		else if (request.url === '/api/ps') response.end(JSON.stringify({
			models: [{name: model, digest, context_length: 8192}],
		}));
		else if (request.url === '/v1/chat/completions') {
			request.resume();
			request.on('end', () => response.end('{}'));
		} else response.writeHead(404).end();
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('No mock Ollama address');

	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-eval-compare-'));
	try {
		const cli = path.join(dir, 'stub-cli.mjs');
		const resultsFile = path.join(dir, 'results.json');
		const historyFile = path.join(dir, 'history.json');
		await fs.writeFile(cli, `
			import {readFile} from 'node:fs/promises';
			import {join} from 'node:path';
			const config = JSON.parse(await readFile(join(process.env.NANOCODER_CONFIG_DIR, 'agents.config.json'), 'utf8'));
			const provider = config.nanocoder.providers[0];
			const response = await fetch(provider.baseUrl + '/chat/completions', {
				method: 'POST', body: JSON.stringify({model: provider.models[0], ...provider.extraBody}),
			});
			if (!response.ok) process.exit(1);
			console.log(JSON.stringify({kind: 'success', exitCode: 0, finalText: '', steps: 1}));
		`);

		const args = [
			'--import=tsx', path.join(repoRoot, 'benchmarks/agent/run.ts'), '--cli', cli,
			'--commit', 'a'.repeat(40), '--model', model, '--model-digest', digest,
			'--ollama-url', `http://127.0.0.1:${address.port}`, '--ollama-version', '0.1.0',
			'--seed', '3', '--temperature', '0', '--fixture', 'single-file-edit',
			'--runs', '1', '--out', resultsFile,
		];
		const run = (...extra: string[]) => promisify(execFile)(process.execPath, [...args, ...extra], {cwd: repoRoot});
		await run();
		const result = JSON.parse(await fs.readFile(resultsFile, 'utf8')) as EvaluationRun;
		t.is(result.passRate, 0);
		t.is(result.ollamaContextLength, 8192);
		await fs.writeFile(historyFile, JSON.stringify({schemaVersion: 1, runs: [{
			...result, passed: 1, passRate: 1, accepted: true, tasks: [{...result.tasks[0], passed: 1}],
		}]}));
		const error = await t.throwsAsync(run('--compare', historyFile, '--tolerance', '0'));
		t.is((error as {code?: number})?.code, 2);
		t.is((JSON.parse(await fs.readFile(resultsFile, 'utf8')) as EvaluationRun).passRate, 0);
	} finally {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
		await fs.rm(dir, {recursive: true, force: true});
	}
});

for (const [signal, exitCode] of [
	['SIGINT', 130],
	['SIGTERM', 143],
	['SIGHUP', 129],
] as const) {
	test.serial(`runner cleans its workspace on ${signal}`, async t => {
		const tempRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), 'agent-eval-runner-signal-'),
		);
		const startedPath = path.join(tempRoot, 'started');
		const cliPath = path.join(tempRoot, 'stub-cli.js');
		await fs.writeFile(
			cliPath,
			`import {writeFileSync} from 'node:fs';
writeFileSync(process.env.AGENT_EVAL_RUN_MARKER, process.cwd());
setInterval(() => {}, 1000);
`,
		);

		const runner = spawn(
			process.execPath,
			[
				'--import=tsx',
				path.join(repoRoot, 'benchmarks/agent/run.ts'),
				'--cli',
				cliPath,
				'--fixture',
				'single-file-edit',
				'--runs',
				'1',
				'--out',
				path.join(tempRoot, 'results.json'),
			],
			{
				cwd: repoRoot,
				env: {
					PATH: process.env.PATH,
					HOME: tempRoot,
					TMPDIR: os.tmpdir(),
					NODE_ENV: 'test',
					AGENT_EVAL_RUN_MARKER: startedPath,
				},
				stdio: ['ignore', 'ignore', 'pipe'],
			},
		);
		let stderr = '';
		runner.stderr?.setEncoding('utf8').on('data', chunk => {
			stderr += chunk;
		});
		const exited = new Promise<{
			code: number | null;
			signal: NodeJS.Signals | null;
		}>((resolve, reject) => {
			runner.once('error', reject);
			runner.once('exit', (code, signal) => resolve({code, signal}));
		});

		let workspace: string | undefined;
		try {
			const deadline = Date.now() + 10_000;
			while (!workspace && Date.now() < deadline) {
				try {
					workspace = await fs.readFile(startedPath, 'utf8');
				} catch {
					if (runner.exitCode !== null) {
						throw new Error(
							`runner exited before the stub CLI started (${runner.exitCode}): ${stderr}`,
						);
					}
					await new Promise(resolve => setTimeout(resolve, 20));
				}
			}
			t.truthy(workspace, 'the stub CLI started');
			runner.kill(signal);
			const result = await exited;

			t.is(result.code, exitCode, stderr);
			t.truthy(workspace);
			if (workspace) {
				const removedWorkspace = workspace;
				await t.throwsAsync(() => fs.stat(removedWorkspace), {code: 'ENOENT'});
			}
		} finally {
			if (runner.exitCode === null) {
				runner.kill('SIGKILL');
				await exited;
			}
			if (workspace) {
				await fs.rm(workspace, {recursive: true, force: true});
			}
			await fs.rm(tempRoot, {recursive: true, force: true});
		}
	});
}
