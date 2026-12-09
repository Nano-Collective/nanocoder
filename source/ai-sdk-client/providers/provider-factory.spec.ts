import test from 'ava';
import {createServer, type ServerResponse} from 'node:http';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {AIProviderConfig} from '@/types/index';
import {Agent, MockAgent} from 'undici';
import {
	createProvider,
	createReasoningItemNormalizer,
	createStreamOptionsFallbackFetch,
	createUndiciFetch,
} from './provider-factory.js';

test('createProvider creates provider with basic config', async t => {
	const config: AIProviderConfig = {
		name: 'TestProvider',
		type: 'openai',
		models: ['test-model'],
		config: {
			baseURL: 'https://api.test.com',
			apiKey: 'test-key',
			headers: {
				'Custom-Header': 'CustomValue',
			},
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
	t.is(typeof provider.provider, 'function');
	t.is(typeof provider.kind, 'string');
});

test('createProvider adds OpenRouter headers for openrouter provider', async t => {
	const config: AIProviderConfig = {
		name: 'OpenRouter',
		type: 'openai',
		models: ['test-model'],
		config: {
			baseURL: 'https://openrouter.ai/api/v1',
			apiKey: 'test-key',
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
});

test('createProvider adds Requesty headers for requesty provider', async t => {
	const config: AIProviderConfig = {
		name: 'Requesty',
		type: 'openai',
		models: ['openai/gpt-4o-mini'],
		config: {
			baseURL: 'https://router.requesty.ai/v1',
			apiKey: 'test-key',
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
	t.is(provider.kind, 'openai-compatible');
});

test('createProvider handles provider with no API key', async t => {
	const config: AIProviderConfig = {
		name: 'TestProvider',
		type: 'openai',
		models: ['test-model'],
		config: {
			baseURL: 'https://api.test.com',
			headers: {
				'Custom-Header': 'CustomValue',
			},
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
});

test('createProvider handles provider with no baseURL', async t => {
	const config: AIProviderConfig = {
		name: 'TestProvider',
		type: 'openai',
		models: ['test-model'],
		config: {
			apiKey: 'test-key',
			headers: {
				'Custom-Header': 'CustomValue',
			},
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
});

test('createProvider handles provider with no custom headers', async t => {
	const config: AIProviderConfig = {
		name: 'TestProvider',
		type: 'openai',
		models: ['test-model'],
		config: {
			baseURL: 'https://api.test.com',
			apiKey: 'test-key',
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
});

test('createProvider uses @ai-sdk/google when sdkProvider is google', async t => {
	const config: AIProviderConfig = {
		name: 'Gemini',
		type: 'openai',
		models: ['gemini-2.5-flash'],
		sdkProvider: 'google',
		config: {
			apiKey: 'test-key',
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
	t.is(typeof provider.provider, 'function');
	t.is(typeof provider.kind, 'string');
});

test('createProvider uses @ai-sdk/anthropic when sdkProvider is anthropic', async t => {
	const config: AIProviderConfig = {
		name: 'Anthropic',
		type: 'openai',
		models: ['claude-sonnet-4-5-20250929'],
		sdkProvider: 'anthropic',
		config: {
			apiKey: 'test-key',
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
	t.is(typeof provider.provider, 'function');
	t.is(typeof provider.kind, 'string');
});

test('createProvider anthropic provider works without baseURL', async t => {
	const config: AIProviderConfig = {
		name: 'Anthropic',
		type: 'openai',
		models: ['claude-sonnet-4-5-20250929'],
		sdkProvider: 'anthropic',
		config: {
			apiKey: 'test-key',
			// No baseURL - @ai-sdk/anthropic handles this internally
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
});

test('createProvider uses openai-compatible by default when sdkProvider not set', async t => {
	const config: AIProviderConfig = {
		name: 'CustomProvider',
		type: 'openai',
		models: ['test-model'],
		config: {
			baseURL: 'https://api.example.com',
			apiKey: 'test-key',
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
	t.is(typeof provider.provider, 'function');
	t.is(typeof provider.kind, 'string');
});

test('createProvider uses openai-compatible when sdkProvider is explicitly openai-compatible', async t => {
	const config: AIProviderConfig = {
		name: 'ExplicitOpenAI',
		type: 'openai',
		models: ['test-model'],
		sdkProvider: 'openai-compatible',
		config: {
			baseURL: 'https://api.example.com',
			apiKey: 'test-key',
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
	t.is(typeof provider.provider, 'function');
	t.is(typeof provider.kind, 'string');
});

test('createProvider enables streaming usage by default for openai-compatible', async t => {
	let capturedBody: any = null;
	const http = await import('node:http');
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', chunk => {
			raw += chunk;
		});
		req.on('end', () => {
			capturedBody = JSON.parse(raw);
			res.writeHead(200, {'Content-Type': 'text/event-stream'});
			res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
			res.end('data: [DONE]\n\n');
		});
	});

	await new Promise<void>(resolve => server.listen(0, resolve));
	const port = (server.address() as any).port;

	try {
		const config: AIProviderConfig = {
			name: 'Ollama',
			type: 'openai',
			models: ['llama3:8b'],
			config: {
				baseURL: `http://127.0.0.1:${port}/v1`,
				apiKey: 'test-key',
			},
		};

		const agent = new Agent();
		const provider = await createProvider(config, agent);
		const model = (provider.provider as any)('llama3:8b');

		const streamResult = await model.doStream({
			prompt: [{role: 'user', content: [{type: 'text', text: 'hi'}]}],
		});
		for await (const _ of streamResult.stream) {
			// consume stream
		}

		t.truthy(capturedBody);
		t.deepEqual(capturedBody.stream_options, {include_usage: true});
	} finally {
		server.close();
	}
});

test('createProvider respects includeUsage: false for openai-compatible', async t => {
	let capturedBody: any = null;
	const http = await import('node:http');
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', chunk => {
			raw += chunk;
		});
		req.on('end', () => {
			capturedBody = JSON.parse(raw);
			res.writeHead(200, {'Content-Type': 'text/event-stream'});
			res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
			res.end('data: [DONE]\n\n');
		});
	});

	await new Promise<void>(resolve => server.listen(0, resolve));
	const port = (server.address() as any).port;

	try {
		const config: AIProviderConfig = {
			name: 'CustomProvider',
			type: 'openai',
			models: ['custom-model'],
			config: {
				baseURL: `http://127.0.0.1:${port}/v1`,
				apiKey: 'test-key',
				includeUsage: false,
			},
		};

		const agent = new Agent();
		const provider = await createProvider(config, agent);
		const model = (provider.provider as any)('custom-model');

		const streamResult = await model.doStream({
			prompt: [{role: 'user', content: [{type: 'text', text: 'hi'}]}],
		});
		for await (const _ of streamResult.stream) {
			// consume stream
		}

		t.truthy(capturedBody);
		t.is(capturedBody.stream_options, undefined);
	} finally {
		server.close();
	}
});

test('createProvider google provider works without baseURL', async t => {
	const config: AIProviderConfig = {
		name: 'Gemini',
		type: 'openai',
		models: ['gemini-3-flash-preview'],
		sdkProvider: 'google',
		config: {
			apiKey: 'test-key',
			// No baseURL - @ai-sdk/google handles this internally
		},
	};

	const agent = new Agent();
	const provider = await createProvider(config, agent);

	t.truthy(provider);
});

test('createProvider anthropic provider accepts caCertPath without throwing', async t => {
	// Regression: anthropic must wire a custom fetch through the undici Agent
	// so the caCertPath TLS bundle is honored. Without it, requests bypass the
	// dispatcher and the configured CA is silently ignored.
	const tmpDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'nanocoder-anthropic-ca-'),
	);
	const caPath = path.join(tmpDir, 'ca.pem');
	fs.writeFileSync(caPath, 'fake-bundle');

	const config: AIProviderConfig = {
		name: 'Anthropic',
		type: 'openai',
		models: ['claude-sonnet-4-5-20250929'],
		sdkProvider: 'anthropic',
		config: {
			apiKey: 'test-key',
			caCertPath: caPath,
		},
	};

	try {
		const agent = new Agent();
		const provider = await createProvider(config, agent);
		t.truthy(provider);
	} finally {
		fs.rmSync(tmpDir, {recursive: true, force: true});
	}
});

test('createProvider google provider accepts caCertPath without throwing', async t => {
	const tmpDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'nanocoder-google-ca-'),
	);
	const caPath = path.join(tmpDir, 'ca.pem');
	fs.writeFileSync(caPath, 'fake-bundle');

	const config: AIProviderConfig = {
		name: 'Gemini',
		type: 'openai',
		models: ['gemini-2.5-flash'],
		sdkProvider: 'google',
		config: {
			apiKey: 'test-key',
			caCertPath: caPath,
		},
	};

	try {
		const agent = new Agent();
		const provider = await createProvider(config, agent);
		t.truthy(provider);
	} finally {
		fs.rmSync(tmpDir, {recursive: true, force: true});
	}
});

test.serial('createProvider throws when chatgpt-codex has no stored credential', async t => {
	const config: AIProviderConfig = {
		name: 'ChatGPT / Codex',
		type: 'openai',
		models: ['gpt-5.4'],
		sdkProvider: 'chatgpt-codex',
		config: {
			baseURL: 'https://chatgpt.com/backend-api/codex',
			apiKey: '',
		},
	};

	const tmpDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'nanocoder-codex-test-'),
	);
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = tmpDir;
	try {
		const agent = new Agent();
		await t.throwsAsync(
			() => createProvider(config, agent),
			{message: /No Codex credentials/},
		);
	} finally {
		if (originalConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
		fs.rmSync(tmpDir, {recursive: true, force: true});
	}
});

async function withCodexConfigDir<T>(
	initialCredential: Record<string, unknown>,
	fn: (credFile: string) => Promise<T>,
): Promise<T> {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nanocoder-codex-'));
	const credFile = path.join(tmpDir, 'codex-credentials.json');
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = tmpDir;
	try {
		fs.writeFileSync(
			credFile,
			JSON.stringify({'ChatGPT / Codex': initialCredential}),
			{encoding: 'utf-8', mode: 0o600},
		);
		return await fn(credFile);
	} finally {
		if (originalConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
		fs.rmSync(tmpDir, {recursive: true, force: true});
	}
}

test.serial('createProvider creates chatgpt-codex provider with stored credential', async t => {
	await withCodexConfigDir(
		{
			accessToken: 'test-token',
			refreshToken: 'test-refresh',
			expiresAt: Date.now() + 3600000,
			accountId: 'acc-1',
		},
		async () => {
			const config: AIProviderConfig = {
				name: 'ChatGPT / Codex',
				type: 'openai',
				models: ['gpt-5.4'],
				sdkProvider: 'chatgpt-codex',
				config: {baseURL: 'https://chatgpt.com/backend-api/codex', apiKey: ''},
			};
			const provider = await createProvider(config, new Agent());
			t.truthy(provider);
		},
	);
});

test.serial('createProvider chatgpt-codex reloads credential from disk after invalid_grant refresh failure', async t => {
	let capturedAuth: string | undefined;
	const server = createServer((req, res) => {
		capturedAuth = req.headers.authorization;
		res.writeHead(200, {'Content-Type': 'application/json'});
		res.end(JSON.stringify({id: 'resp_1', choices: []}));
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (!address || typeof address === 'string') {
		throw new Error('Missing server port');
	}

	const originalFetch = globalThis.fetch;
	const agent = new Agent();
	try {
		await withCodexConfigDir(
			{
				accessToken: 'stale-access',
				refreshToken: 'provider-stale-rt',
				expiresAt: Date.now() - 1000,
				accountId: 'acc-reload',
			},
			async credFile => {
				const created = await createProvider(
					{
						name: 'ChatGPT / Codex',
						type: 'openai',
						models: ['gpt-5.4'],
						sdkProvider: 'chatgpt-codex',
						config: {baseURL: `http://127.0.0.1:${address.port}`, apiKey: ''},
					},
					agent,
				);

				// Simulate another process rotating the credential on disk
				fs.writeFileSync(
					credFile,
					JSON.stringify({
						'ChatGPT / Codex': {
							accessToken: 'fresh-disk-access',
							refreshToken: 'provider-fresh-rt',
							expiresAt: Date.now() + 3600000,
							accountId: 'acc-reload',
						},
					}),
					{encoding: 'utf-8', mode: 0o600},
				);

				let refreshRequests = 0;
				globalThis.fetch = (async () => {
					refreshRequests++;
					return {
						ok: false,
						status: 400,
						text: async () => JSON.stringify({error: 'invalid_grant'}),
					} as Response;
				}) as typeof fetch;

				const model = (
					created.provider as unknown as {
						chat: (id: string) => {
							doGenerate: (opts: unknown) => Promise<unknown>;
						};
					}
				).chat('gpt-5.4');
				try {
					await model.doGenerate({
						prompt: [{role: 'user', content: [{type: 'text', text: 'hello'}]}],
					});
				} catch {
					// Response parsing is irrelevant; assert on outgoing auth header
				}

				t.is(refreshRequests, 1);
				t.is(capturedAuth, 'Bearer fresh-disk-access');
			},
		);
	} finally {
		globalThis.fetch = originalFetch;
		await agent.destroy();
		await new Promise<void>(resolve => server.close(() => resolve()));
	}
});

test.serial('createProvider throws when github-copilot has no stored credential', async t => {
	const config: AIProviderConfig = {
		name: 'GitHub Copilot',
		type: 'openai',
		models: ['gpt-4o'],
		sdkProvider: 'github-copilot',
		config: {
			baseURL: 'https://api.githubcopilot.com',
			apiKey: '',
		},
	};

	const tmpDir = fs.mkdtempSync(
		path.join(os.tmpdir(), 'nanocoder-copilot-test-'),
	);
	const originalConfigDir = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = tmpDir;
	try {
		const agent = new Agent();
		await t.throwsAsync(
			() => createProvider(config, agent),
			{message: /No Copilot credentials/},
		);
	} finally {
		if (originalConfigDir !== undefined) {
			process.env.NANOCODER_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.NANOCODER_CONFIG_DIR;
		}
		fs.rmSync(tmpDir, {recursive: true, force: true});
	}
});

test('createUndiciFetch forwards a complete event before the next chunk', async t => {
	const event = 'data: {"content":"first"}\n\n';
	let stream: ServerResponse | undefined;
	const server = createServer((_req, res) => {
		stream = res;
		res.writeHead(200, {'Content-Type': 'text/event-stream'});
		res.write(event);
	});
	const agent = new Agent();
	t.teardown(async () => {
		stream?.end();
		await agent.destroy();
		await new Promise<void>(resolve => server.close(() => resolve()));
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Missing port');
	const response = await createUndiciFetch(agent)(`http://127.0.0.1:${address.port}`);
	const reader = response.body!.getReader();
	let received = '';
	const firstEvent = async () => {
		while (!received.includes('\n\n')) {
			const {value, done} = await reader.read();
			if (done) break;
			received += new TextDecoder().decode(value);
		}
		return received;
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const result = await Promise.race([
			firstEvent(),
			new Promise<string>(resolve => {timer = setTimeout(() => resolve('event stalled'), 1000);}),
		]);
		t.is(result, event);
	} finally {
		clearTimeout(timer);
		await reader.cancel();
	}
});

test('createUndiciFetch repairs a DONE marker delivered one character at a time', async t => {
	const input = 'data:  [DONE]\n\n';
	const server = createServer(async (_req, res) => {
		res.writeHead(200, {'Content-Type': 'text/event-stream'});
		for (const char of input) {
			res.write(char);
			await new Promise(resolve => setTimeout(resolve, 2));
		}
		res.end();
	});
	const agent = new Agent();
	t.teardown(async () => {
		await agent.destroy();
		await new Promise<void>(resolve => server.close(() => resolve()));
	});
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Missing port');
	const response = await createUndiciFetch(agent)(`http://127.0.0.1:${address.port}`);
	t.is(await response.text(), 'data: [DONE]\n\n');
});

test('createUndiciFetch patches double spaces in SSE data: [DONE]', async t => {
	const mockAgent = new MockAgent();
	mockAgent.disableNetConnect();

	const mockPool = mockAgent.get('https://api.atlascloud.ai');
	mockPool.intercept({
		path: '/v1/chat/completions',
		method: 'POST',
	}).reply(200, 'data:  [DONE]', {
		headers: {'content-type': 'text/event-stream'},
	});

	const fetchFn = createUndiciFetch(mockAgent as unknown as Agent);
	const response = await fetchFn('https://api.atlascloud.ai/v1/chat/completions', {
		method: 'POST',
	});

	const text = await response.text();
	t.is(text, 'data: [DONE]');
});

test('createUndiciFetch patches double spaces when data: [DONE] is split across chunks', async t => {
	const http = await import('node:http');
	const server = http.createServer((req, res) => {
		res.writeHead(200, {'Content-Type': 'text/event-stream'});
		res.write('data:');
		setTimeout(() => {
			res.write('  ');
			setTimeout(() => {
				res.end('[DONE]');
			}, 10);
		}, 10);
	});

	await new Promise<void>((resolve) => server.listen(0, resolve));
	const port = (server.address() as any).port;

	const agent = new Agent();
	const fetchFn = createUndiciFetch(agent);
	const response = await fetchFn(`http://localhost:${port}/v1/chat/completions`, {
		method: 'POST',
	});

	const text = await response.text();
	server.close();
	t.is(text, 'data: [DONE]');
});

test('createUndiciFetch does not corrupt multi-byte characters split across chunks', async t => {
	const http = await import('node:http');
	const emojiBytes = new TextEncoder().encode('👋');
	const firstHalf = emojiBytes.subarray(0, 2);
	const secondHalf = emojiBytes.subarray(2, 4);

	const server = http.createServer((req, res) => {
		res.writeHead(200, {'Content-Type': 'text/event-stream'});
		res.write('data: ');
		res.write(firstHalf);
		setTimeout(() => {
			res.write(secondHalf);
			setTimeout(() => {
				res.end('\n\ndata:  [DONE]');
			}, 10);
		}, 10);
	});

	await new Promise<void>((resolve) => server.listen(0, resolve));
	const port = (server.address() as any).port;

	const agent = new Agent();
	const fetchFn = createUndiciFetch(agent);
	const response = await fetchFn(`http://localhost:${port}/v1/chat/completions`, {
		method: 'POST',
	});

	const text = await response.text();
	server.close();
	t.is(text, 'data: 👋\n\ndata: [DONE]');
});

function sseEvent(value: unknown): string {
	return `data: ${JSON.stringify(value)}\n\n`;
}

async function runNormalizer(chunks: string[]): Promise<string> {
	const encoder = new TextEncoder();
	const source = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});

	const reader = source
		.pipeThrough(createReasoningItemNormalizer())
		.getReader();
	const decoder = new TextDecoder();
	let output = '';
	for (;;) {
		const {done, value} = await reader.read();
		if (done) {
			break;
		}
		output += decoder.decode(value, {stream: true});
	}
	return output + decoder.decode();
}

function eventSummary(sse: string): string[] {
	return sse
		.split('\n\n')
		.filter(block => block.startsWith('data: '))
		.map(block => block.slice(6))
		.filter(payload => payload !== '[DONE]')
		.map(payload => {
			const value = JSON.parse(payload);
			return `${value.type}:${value.item?.id ?? value.item_id}`;
		});
}

test('createReasoningItemNormalizer maps a rotated item_id back to the item at that output_index', async t => {
	const output = await runNormalizer([
		sseEvent({
			type: 'response.output_item.added',
			output_index: 0,
			item: {id: 'rs_A', type: 'reasoning', encrypted_content: null},
		}),
		sseEvent({
			type: 'response.reasoning_summary_part.added',
			item_id: 'rs_B',
			output_index: 0,
			summary_index: 1,
		}),
		sseEvent({
			type: 'response.output_item.done',
			output_index: 0,
			item: {id: 'rs_C', type: 'reasoning', encrypted_content: null},
		}),
	]);

	t.deepEqual(eventSummary(output), [
		'response.output_item.added:rs_A',
		'response.reasoning_summary_part.added:rs_A',
		'response.output_item.done:rs_A',
	]);
});

test('createReasoningItemNormalizer keeps rotated ids on separate output_index values apart', async t => {
	const output = await runNormalizer([
		sseEvent({
			type: 'response.output_item.added',
			output_index: 0,
			item: {id: 'rs_A', type: 'reasoning', encrypted_content: null},
		}),
		sseEvent({
			type: 'response.output_item.added',
			output_index: 1,
			item: {id: 'rs_B', type: 'reasoning', encrypted_content: null},
		}),
		sseEvent({
			type: 'response.reasoning_summary_part.added',
			item_id: 'rs_rotated',
			output_index: 1,
			summary_index: 1,
		}),
	]);

	t.deepEqual(eventSummary(output), [
		'response.output_item.added:rs_A',
		'response.output_item.added:rs_B',
		'response.reasoning_summary_part.added:rs_B',
	]);
});

test('createReasoningItemNormalizer announces reasoning items that were never added', async t => {
	const output = await runNormalizer([
		sseEvent({
			type: 'response.reasoning_summary_part.done',
			item_id: 'rs_1',
			output_index: 0,
			summary_index: 0,
			part: {type: 'summary_text', text: 'thinking'},
		}),
		sseEvent({
			type: 'response.output_item.done',
			output_index: 1,
			item: {id: 'rs_2', type: 'reasoning', encrypted_content: null},
		}),
	]);

	t.deepEqual(eventSummary(output), [
		'response.output_item.added:rs_1',
		'response.reasoning_summary_part.done:rs_1',
		'response.output_item.added:rs_2',
		'response.output_item.done:rs_2',
	]);
});

test('createReasoningItemNormalizer leaves well-formed streams unchanged', async t => {
	const stream = [
		sseEvent({
			type: 'response.output_item.added',
			output_index: 0,
			item: {id: 'rs_1', type: 'reasoning', encrypted_content: null},
		}),
		sseEvent({
			type: 'response.reasoning_summary_part.added',
			item_id: 'rs_1',
			output_index: 0,
			summary_index: 1,
		}),
		sseEvent({
			type: 'response.output_item.done',
			output_index: 0,
			item: {id: 'rs_1', type: 'reasoning', encrypted_content: null},
		}),
		'data: [DONE]\n\n',
	];

	const output = await runNormalizer(stream);

	t.is(output, stream.join(''));
});

test('createReasoningItemNormalizer normalizes events split across chunks', async t => {
	const event = sseEvent({
		type: 'response.reasoning_summary_part.added',
		item_id: 'rs_1',
		output_index: 0,
		summary_index: 1,
	});
	const chunks: string[] = [];
	for (let i = 0; i < event.length; i += 7) {
		chunks.push(event.slice(i, i + 7));
	}

	const output = await runNormalizer(chunks);

	t.deepEqual(eventSummary(output), [
		'response.output_item.added:rs_1',
		'response.reasoning_summary_part.added:rs_1',
	]);
});

function framedEvent(value: {type: string}, eol: string): string {
	return `event: ${value.type}${eol}data: ${JSON.stringify(value)}${eol}${eol}`;
}

async function runNormalizerChunks(chunks: string[]): Promise<string[]> {
	const encoder = new TextEncoder();
	const source = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(encoder.encode(chunk));
			}
			controller.close();
		},
	});

	const reader = source
		.pipeThrough(createReasoningItemNormalizer())
		.getReader();
	const decoder = new TextDecoder();
	const output: string[] = [];
	for (;;) {
		const {done, value} = await reader.read();
		if (done) {
			break;
		}
		output.push(decoder.decode(value, {stream: true}));
	}
	return output;
}

/** Framing-agnostic view of the output, so assertions don't assume LF or bare `data:`. */
function framedSummary(sse: string): string[] {
	return sse
		.split(/\r\n\r\n|\n\n|\r\r/)
		.map(block =>
			block
				.split(/\r\n|\n|\r/)
				.filter(line => line.startsWith('data:'))
				.map(line => line.slice(5).trim())
				.join(''),
		)
		.filter(payload => payload.length > 0 && payload !== '[DONE]')
		.map(payload => {
			const value = JSON.parse(payload);
			return `${value.type}:${value.item?.id ?? value.item_id}`;
		});
}

const ADDED_RS_A = {
	type: 'response.output_item.added',
	output_index: 0,
	item: {id: 'rs_A', type: 'reasoning'},
};

const SUMMARY_RS_B = {
	type: 'response.reasoning_summary_part.added',
	output_index: 0,
	item_id: 'rs_B',
};

test('createReasoningItemNormalizer rewrites rotated ids in event: framed streams', async t => {
	const output = await runNormalizer([
		framedEvent(ADDED_RS_A, '\n'),
		framedEvent(SUMMARY_RS_B, '\n'),
	]);

	t.deepEqual(framedSummary(output), [
		'response.output_item.added:rs_A',
		'response.reasoning_summary_part.added:rs_A',
	]);
	// The `event:` line has to survive the rewrite.
	t.true(output.includes('event: response.reasoning_summary_part.added'));
});

test('createReasoningItemNormalizer announces never-added items in event: framed streams', async t => {
	const output = await runNormalizer([framedEvent(SUMMARY_RS_B, '\n')]);

	t.deepEqual(framedSummary(output), [
		'response.output_item.added:rs_B',
		'response.reasoning_summary_part.added:rs_B',
	]);
});

test('createReasoningItemNormalizer normalizes CRLF framed streams', async t => {
	const output = await runNormalizer([
		framedEvent(ADDED_RS_A, '\r\n'),
		framedEvent(SUMMARY_RS_B, '\r\n'),
	]);

	t.deepEqual(framedSummary(output), [
		'response.output_item.added:rs_A',
		'response.reasoning_summary_part.added:rs_A',
	]);
	t.true(output.includes('\r\n\r\n'));
});

test('createReasoningItemNormalizer emits CRLF events as they arrive', async t => {
	const chunks = await runNormalizerChunks([
		framedEvent(ADDED_RS_A, '\r\n'),
		framedEvent(SUMMARY_RS_B, '\r\n'),
	]);

	// Both events must land before close; buffering the whole body until
	// flush() would stall streaming output.
	t.true(chunks.length >= 2);
});

test('createReasoningItemNormalizer normalizes a trailing event with no separator', async t => {
	const output = await runNormalizer([
		`data: ${JSON.stringify(SUMMARY_RS_B)}`,
	]);

	t.deepEqual(framedSummary(output), [
		'response.output_item.added:rs_B',
		'response.reasoning_summary_part.added:rs_B',
	]);
});

test('createReasoningItemNormalizer leaves unannounced events without an output_index alone', async t => {
	const input = sseEvent({
		type: 'response.reasoning_summary_part.added',
		item_id: 'rs_B',
	});

	// A synthetic announcement needs output_index to pass the SDK's schema;
	// without one, passing the event through is the only safe move.
	t.is(await runNormalizer([input]), input);
});

test('createReasoningItemNormalizer handles a CRLF separator split across chunks', async t => {
	const stream =
		framedEvent(ADDED_RS_A, '\r\n') + framedEvent(SUMMARY_RS_B, '\r\n');
	// Cut mid-separator, so one chunk ends on "\r\n\r" and the next opens "\n".
	const cut = stream.indexOf('\r\n\r\n') + 3;
	const output = await runNormalizer([
		stream.slice(0, cut),
		stream.slice(cut),
	]);

	t.deepEqual(framedSummary(output), [
		'response.output_item.added:rs_A',
		'response.reasoning_summary_part.added:rs_A',
	]);
	t.true(output.includes('\r\n\r\n'));
});

test('createProvider google provider honours baseURL and headers', async t => {
	const mockAgent = new MockAgent();
	mockAgent.disableNetConnect();
	let seenHeaders: Record<string, string> = {};
	mockAgent
		.get('https://gemini-proxy.example.com')
		.intercept({
			path: '/v1beta/models/gemini-2.5-flash:generateContent',
			method: 'POST',
		})
		.reply(opts => {
			seenHeaders = opts.headers as Record<string, string>;
			return {
				statusCode: 200,
				data: JSON.stringify({
					candidates: [
						{content: {parts: [{text: 'ok'}], role: 'model'}, finishReason: 'STOP'},
					],
				}),
				responseOptions: {headers: {'content-type': 'application/json'}},
			};
		});

	const {kind, provider} = await createProvider(
		{
			name: 'Gemini',
			type: 'openai',
			models: ['gemini-2.5-flash'],
			sdkProvider: 'google',
			config: {
				apiKey: 'test-key',
				baseURL: 'https://gemini-proxy.example.com/v1beta',
				headers: {'X-Proxy-Token': 'secret'},
			},
		},
		mockAgent as unknown as Agent,
	);
	t.is(kind, 'google');

	const {generateText} = await import('ai');
	const result = await generateText({
		model: (provider as (id: string) => Parameters<typeof generateText>[0]['model'])(
			'gemini-2.5-flash',
		),
		prompt: 'hi',
	});
	t.is(result.text, 'ok');
	t.is(seenHeaders['x-proxy-token'], 'secret');
});

async function startStrictServer(errorStatus: number, errorBody: string) {
	const bodies: any[] = [];
	const http = await import('node:http');
	const server = http.createServer((req, res) => {
		let raw = '';
		req.on('data', chunk => {
			raw += chunk;
		});
		req.on('end', () => {
			const body = JSON.parse(raw);
			bodies.push(body);
			if (body.stream_options) {
				res.writeHead(errorStatus, {'Content-Type': 'application/json'});
				res.end(errorBody);
				return;
			}
			res.writeHead(200, {'Content-Type': 'text/event-stream'});
			res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n');
			res.end('data: [DONE]\n\n');
		});
	});
	await new Promise<void>(resolve => server.listen(0, resolve));
	const port = (server.address() as any).port;
	return {server, port, bodies};
}

async function streamOnce(port: number, includeUsage?: boolean) {
	const config: AIProviderConfig = {
		name: 'Strict Proxy',
		type: 'openai',
		models: ['m'],
		config: {
			baseURL: `http://127.0.0.1:${port}/v1`,
			apiKey: 'test-key',
			...(includeUsage === undefined ? {} : {includeUsage}),
		},
	};
	const provider = await createProvider(config, new Agent());
	const model = (provider.provider as any)('m');
	const run = async () => {
		const result = await model.doStream({
			prompt: [{role: 'user', content: [{type: 'text', text: 'hi'}]}],
		});
		for await (const _ of result.stream) {
			// consume stream
		}
	};
	await run();
	await run();
}

test('createProvider retries once without stream_options when a strict endpoint rejects it', async t => {
	const {server, port, bodies} = await startStrictServer(
		400,
		'{"error":{"message":"Unrecognized request argument supplied: stream_options"}}',
	);
	try {
		await streamOnce(port);
		// First turn: rejected, then retried without the option. Second turn:
		// sent without it up front, so no further 400s.
		t.is(bodies.length, 3);
		t.deepEqual(bodies[0].stream_options, {include_usage: true});
		t.is(bodies[1].stream_options, undefined);
		t.is(bodies[2].stream_options, undefined);
		t.is(bodies[1].messages[0].content, 'hi');
	} finally {
		server.close();
	}
});

test('createStreamOptionsFallbackFetch leaves unrelated 400s alone', async t => {
	let calls = 0;
	const fetchStub = async () => {
		calls++;
		return new Response('{"error":"model not found"}', {status: 400});
	};
	const wrapped = createStreamOptionsFallbackFetch(fetchStub, 'p');
	const response = await wrapped('http://x', {
		method: 'POST',
		body: JSON.stringify({model: 'm', stream_options: {include_usage: true}}),
	});
	t.is(response.status, 400);
	t.is(calls, 1);
	t.is(await response.text(), '{"error":"model not found"}');
});

test('createStreamOptionsFallbackFetch retries a 422 naming include_usage', async t => {
	const sent: string[] = [];
	const fetchStub = async (_url: unknown, options?: RequestInit) => {
		sent.push(String(options?.body));
		return sent.length === 1
			? new Response('{"detail":"extra field include_usage"}', {status: 422})
			: new Response('ok', {status: 200});
	};
	const wrapped = createStreamOptionsFallbackFetch(fetchStub, 'p');
	const response = await wrapped('http://x', {
		method: 'POST',
		body: JSON.stringify({model: 'm', stream_options: {include_usage: true}}),
	});
	t.is(response.status, 200);
	t.deepEqual(JSON.parse(sent[1]), {model: 'm'});
});

test('createProvider does not retry when includeUsage is set explicitly', async t => {
	const {server, port, bodies} = await startStrictServer(
		400,
		'{"error":{"message":"stream_options is not supported"}}',
	);
	try {
		await t.throwsAsync(streamOnce(port, true));
		t.is(bodies.length, 1);
	} finally {
		server.close();
	}
});

test('discoverCodexModels returns no models when the provider has no stored credential', async t => {
	const {discoverCodexModels} = await import('./provider-factory.js');
	const models = await discoverCodexModels({
		name: 'NoSuchCodexProvider',
		type: 'openai',
		models: [],
		sdkProvider: 'chatgpt-codex',
		config: {},
	} as AIProviderConfig);
	t.deepEqual(models, []);
});
