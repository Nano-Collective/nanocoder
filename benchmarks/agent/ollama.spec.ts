import {once} from 'node:events';
import * as fs from 'node:fs/promises';
import {createServer} from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import test from 'ava';
import {loadFixtures, runOnce} from './harness';
import {startOllamaRelay} from './ollama';

test('the real CLI recovers from invalid tool JSON before reporting the depot', async t => {
	const model = 'fixture-model:1';
	const digest = 'a'.repeat(64);
	let contextLength = 8192;
	const modelRequests: Array<{messages: unknown[]}> = [];
	const server = createServer(async (request, response) => {
		response.setHeader('content-type', 'application/json');
		switch (request.url) {
			case '/api/version':
				response.end(JSON.stringify({version: '0.1.0'}));
				return;
			case '/api/tags':
				response.end(JSON.stringify({models: [{name: model, digest}]}));
				return;
			case '/api/ps':
				response.end(JSON.stringify({
					models: [{name: model, digest, context_length: contextLength}],
				}));
				return;
		}
		if (request.url !== '/v1/chat/completions') {
			response.writeHead(404).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk);
		modelRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
		const retry = modelRequests.length === 1;
		const delta = retry
			? {role: 'assistant', tool_calls: [{
					index: 0, id: 'read-depot', type: 'function',
					function: {name: 'read_file', arguments: '{"path":"depot.txt"}'},
				}]}
			: {role: 'assistant', content: 'The active depot is DEPOT-K7Q.'};
		const base = {id: 'fixture-reply', object: 'chat.completion.chunk', created: 0, model};
		response.setHeader('content-type', 'text/event-stream');
		for (const choice of [
			{index: 0, delta, finish_reason: null},
			{index: 0, delta: {}, finish_reason: retry ? 'tool_calls' : 'stop'},
		]) {
			response.write('data: ' + JSON.stringify({...base, choices: [choice]}) + '\n\n');
		}
		response.end('data: [DONE]\n\n');
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('No mock Ollama address');

	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-eval-malformed-tool-'));
	const root = fileURLToPath(new URL('../../', import.meta.url));
	const fixtures = await loadFixtures(path.join(root, 'benchmarks/agent/fixtures'));
	const fixture = fixtures.find(item => item.name === 'tool-call-recovery');
	if (!fixture?.malformedToolCall) throw new Error('Missing parse-recovery fixture');
	const relay = await startOllamaRelay({
		url: 'http://127.0.0.1:' + address.port,
		version: '0.1.0',
		modelDigest: digest,
		temperature: 0,
		seed: 42,
	}, model, AbortSignal.timeout(60_000));
	try {
		const cliPath = path.join(dir, 'cli.mjs');
		await fs.writeFile(cliPath, [
			'import {register} from ' + JSON.stringify(import.meta.resolve('tsx/esm/api')) + ';',
			'register({tsconfig: ' + JSON.stringify(path.join(root, 'tsconfig.json')) + '});',
			'await import(' + JSON.stringify(pathToFileURL(path.join(root, 'source/cli.tsx')).href) + ');',
		].join('\n'));
		const count = relay.beginRun(fixture.malformedToolCall);
		const result = await runOnce({
			cliPath, fixture, model, provider: relay.provider.name, isolatedProvider: relay.provider,
		});
		t.true(result.pass, result.failure);
		t.deepEqual(await relay.verifyRun(count), {contextLength: 8192, sawParseError: true});
		t.is(modelRequests.length, 2);
		t.true(JSON.stringify(modelRequests[0].messages).includes('not valid JSON'));
		t.true(JSON.stringify(modelRequests[1].messages).includes('Active depot: DEPOT-K7Q'));
		contextLength = 16384;
		await t.throwsAsync(relay.verifyRun(count), {message: /context length changed/});
	} finally {
		await relay.close();
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
		await fs.rm(dir, {recursive: true, force: true});
	}
});
