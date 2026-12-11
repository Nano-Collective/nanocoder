import {createServer, type Server} from 'node:http';
import test from 'ava';
import {AISDKClient} from '@/ai-sdk-client';
import {resetServerContextProbeCache} from '@/models/server-context-probe';
import type {AIProviderConfig} from '@/types/config';

// Ollama only reports the window it serves once the model is loaded, so the
// probe run from the client constructor misses. The client must pick the value
// up after the first chat response instead of keeping the catalogue figure.

const MODEL = 'zz-refresh-test:1b';

function startOllamaLikeServer(): Promise<{
	server: Server;
	port: number;
	state: {loaded: boolean; psCalls: number};
}> {
	const state = {loaded: false, psCalls: 0};
	const server = createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			if (req.url === '/api/show') {
				res.writeHead(200, {'Content-Type': 'application/json'});
				res.end(JSON.stringify({parameters: 'stop "<|eot|>"'}));
				return;
			}
			if (req.url === '/api/ps') {
				state.psCalls += 1;
				res.writeHead(200, {'Content-Type': 'application/json'});
				res.end(
					JSON.stringify({
						models: state.loaded
							? [{name: MODEL, model: MODEL, context_length: 4096}]
							: [],
					}),
				);
				return;
			}
			if (req.url?.endsWith('/chat/completions')) {
				// The chat request is what loads the model.
				state.loaded = true;
				res.writeHead(200, {'Content-Type': 'text/event-stream'});
				const base = {
					id: 'x',
					object: 'chat.completion.chunk',
					created: 0,
					model: MODEL,
				};
				res.write(
					`data: ${JSON.stringify({...base, choices: [{index: 0, delta: {role: 'assistant', content: 'ok'}, finish_reason: null}]})}\n\n`,
				);
				res.write(
					`data: ${JSON.stringify({...base, choices: [{index: 0, delta: {}, finish_reason: 'stop'}]})}\n\n`,
				);
				res.end('data: [DONE]\n\n');
				return;
			}
			res.writeHead(404);
			res.end();
		});
	});
	return new Promise(resolve => {
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			const port = typeof address === 'object' && address ? address.port : 0;
			resolve({server, port, state});
		});
	});
}

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
	const start = Date.now();
	while (!check() && Date.now() - start < ms) {
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

test.serial(
	'the client re-resolves its context size after the first response when startup could not see the window',
	async t => {
		resetServerContextProbeCache();
		const {server, port, state} = await startOllamaLikeServer();
		try {
			const config: AIProviderConfig = {
				name: 'Ollama',
				type: 'openai-compatible',
				models: [MODEL],
				config: {baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'x'},
			};
			const client = await AISDKClient.create(config);

			// Startup probe ran before the model was loaded and found nothing.
			await waitFor(() => state.psCalls >= 1);
			await new Promise(resolve => setTimeout(resolve, 50));
			t.not(client.getContextSize(), 4096);

			await client.chat([{role: 'user', content: 'hi'}], {}, {});
			await waitFor(() => client.getContextSize() === 4096);
			t.is(client.getContextSize(), 4096);

			// A successful probe settles the value: later responses do not probe again.
			const psCalls = state.psCalls;
			await client.chat([{role: 'user', content: 'hi again'}], {}, {});
			await new Promise(resolve => setTimeout(resolve, 100));
			t.is(state.psCalls, psCalls);
			t.is(client.getContextSize(), 4096);
		} finally {
			server.close();
			resetServerContextProbeCache();
		}
	},
);

test.serial(
	'a failed context lookup resets the cached size to 0 and keeps it improvable',
	async t => {
		let poisoned = false;
		const config = {
			name: 'Poison',
			type: 'openai-compatible',
			models: ['zz-poison:1b', 'zz-poison:2b'],
			contextWindow: 5000,
			config: {baseURL: 'https://api.example.com/v1', apiKey: 'x'},
		} as AIProviderConfig;
		// Reading the per-model table throws something String() cannot format, so
		// the error escapes the resolver's own handler and reaches the client's.
		Object.defineProperty(config, 'contextWindows', {
			get() {
				if (poisoned) {
					throw {
						toString() {
							throw new Error('unformattable');
						},
					};
				}
				return undefined;
			},
		});
		const client = await AISDKClient.create(config);
		await waitFor(() => client.getContextSize() === 5000);
		t.is(client.getContextSize(), 5000);

		poisoned = true;
		client.setModel('zz-poison:2b');
		await waitFor(() => client.getContextSize() === 0);
		t.is(client.getContextSize(), 0);
	},
);
