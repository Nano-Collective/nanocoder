import test from 'ava';
import {createServer} from 'node:http';
import {createDispatcher} from '@/utils/proxy-dispatcher';
import type {Dispatcher} from 'undici';
import {
	fetchModels,
	resolveOpenAICompatibleModelsEndpoint,
} from './fetch-models.js';

test('fetchModels returns HTTP status and applies provider headers', async t => {
	const originalFetch = globalThis.fetch;
	let requestHeaders: Headers | undefined;
	globalThis.fetch = async (_input, init) => {
		requestHeaders = new Headers(init?.headers);
		return new Response(JSON.stringify({data: [{id: 'gpt-test'}]}), {
			status: 200,
			statusText: 'OK',
			headers: {'content-type': 'application/json'},
		});
	};
	try {
		const result = await fetchModels(
			'https://provider.example/v1',
			'openai-compatible',
			'test-key',
			{headers: {'X-Tenant': 'tenant-1'}},
		);
		t.deepEqual(result, {
			success: true,
			statusCode: 200,
			models: [{id: 'gpt-test', name: 'gpt-test'}],
		});
		t.is(requestHeaders?.get('Authorization'), 'Bearer test-key');
		t.is(requestHeaders?.get('X-Tenant'), 'tenant-1');
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('fetchModels forwards a custom dispatcher to fetch', async t => {
	const originalFetch = globalThis.fetch;
	const dispatcher = {} as Dispatcher;
	let requestDispatcher: Dispatcher | undefined;
	globalThis.fetch = async (_input, init) => {
		requestDispatcher = init?.dispatcher;
		return new Response(JSON.stringify({data: [{id: 'gpt-test'}]}), {
			status: 200,
			headers: {'content-type': 'application/json'},
		});
	};
	try {
		const result = await fetchModels(
			'https://provider.example/v1',
			'openai-compatible',
			undefined,
			{dispatcher, request: globalThis.fetch},
		);
		t.true(result.success);
		t.is(requestDispatcher, dispatcher);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('fetchModels pairs a real dispatcher with undici fetch by default', async t => {
	const server = createServer((_request, response) => {
		response.writeHead(200, {'content-type': 'application/json'});
		response.end(JSON.stringify({data: [{id: 'local-model'}]}));
	});
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
	t.teardown(() => {
		server.closeAllConnections();
		server.close();
	});
	const address = server.address();
	if (!address || typeof address === 'string')
		throw new Error('Expected a TCP server');

	const dispatcher = createDispatcher();
	try {
		const result = await fetchModels(
			`http://127.0.0.1:${address.port}`,
			'openai-compatible',
			undefined,
			{dispatcher},
		);
		t.deepEqual(result, {
			success: true,
			statusCode: 200,
			models: [{id: 'local-model', name: 'local-model'}],
		});
	} finally {
		await dispatcher.close();
	}
});

test('fetchModels exposes auth rejection status without parsing an error body', async t => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () =>
		new Response('do not surface provider response body', {
			status: 403,
			statusText: 'Forbidden',
		});
	try {
		const result = await fetchModels(
			'https://provider.example/v1',
			'openai-compatible',
			'test-key',
		);
		t.is(result.statusCode, 403);
		t.notRegex(result.error ?? '', /do not surface/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('fetchModels keeps successful HTTP status when the body is malformed', async t => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () =>
		new Response('not json', {
			status: 200,
			headers: {'content-type': 'application/json'},
		});
	try {
		const result = await fetchModels(
			'https://provider.example/v1',
			'openai-compatible',
			'test-key',
		);
		t.is(result.statusCode, 200);
		t.is(result.success, false);
	} finally {
		globalThis.fetch = originalFetch;
	}
});

test('appends /models to a /v1 base URL', t => {
	t.is(
		resolveOpenAICompatibleModelsEndpoint('https://openrouter.ai/api/v1'),
		'https://openrouter.ai/api/v1/models',
	);
});

test('keeps non-v1 version segments (z.ai /v4)', t => {
	t.is(
		resolveOpenAICompatibleModelsEndpoint('https://api.z.ai/api/paas/v4/'),
		'https://api.z.ai/api/paas/v4/models',
	);
	t.is(
		resolveOpenAICompatibleModelsEndpoint(
			'https://api.z.ai/api/coding/paas/v4/',
		),
		'https://api.z.ai/api/coding/paas/v4/models',
	);
});

test('truncates a path after the version segment', t => {
	t.is(
		resolveOpenAICompatibleModelsEndpoint(
			'http://localhost:8000/v1/chat/completions',
		),
		'http://localhost:8000/v1/models',
	);
});

test('adds /v1 to a bare host', t => {
	t.is(
		resolveOpenAICompatibleModelsEndpoint('http://localhost:8000'),
		'http://localhost:8000/v1/models',
	);
});

test('uses the GitHub Models catalogue endpoint', t => {
	t.is(
		resolveOpenAICompatibleModelsEndpoint('https://models.github.ai/inference'),
		'https://models.github.ai/catalog/models',
	);
});

function pagedRequest(pages: unknown[]) {
	const urls: string[] = [];
	const request = async (url: string) => {
		urls.push(url);
		const body = pages[urls.length - 1];
		return {
			ok: true,
			status: 200,
			statusText: 'OK',
			json: async () => body,
		};
	};
	return {urls, request};
}

test('follows Anthropic after_id pagination', async t => {
	const {urls, request} = pagedRequest([
		{data: [{id: 'claude-b'}], has_more: true, last_id: 'claude-b'},
		{data: [{id: 'claude-a'}], has_more: false, last_id: 'claude-a'},
	]);
	const result = await fetchModels(
		'https://api.anthropic.com/v1',
		'anthropic',
		'key',
		{request},
	);
	t.true(result.success);
	t.deepEqual(
		result.models.map(m => m.id),
		['claude-a', 'claude-b'],
	);
	t.is(urls.length, 2);
	t.false(urls[0].includes('?'));
	t.true(urls[1].includes('after_id=claude-b'));
});

test('follows Google nextPageToken pagination', async t => {
	const {urls, request} = pagedRequest([
		{models: [{name: 'models/gemini-a'}], nextPageToken: 'tok'},
		{models: [{name: 'models/gemini-b'}]},
	]);
	const result = await fetchModels(
		'https://generativelanguage.googleapis.com/v1beta',
		'google',
		'key',
		{request},
	);
	t.deepEqual(
		result.models.map(m => m.id),
		['gemini-a', 'gemini-b'],
	);
	t.is(urls.length, 2);
	t.true(urls[1].includes('pageToken=tok'));
});

test('fetchModels keeps only chat-mode catalogue entries and drops OCR models', async t => {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () =>
		new Response(
			JSON.stringify({
				data: [
					{id: 'DeepSeek-V4.1-Flash-1214', mode: 'chat'},
					{id: 'Qwen3-Embedding-8B', mode: 'embedding'},
					{id: 'GLM-OCR', mode: 'chat'},
					{id: 'gpt-oss-120b', mode: 'chat'},
					{id: 'untagged-model'},
				],
			}),
			{status: 200, headers: {'content-type': 'application/json'}},
		);
	try {
		const result = await fetchModels(
			'https://llm.aihosting.mittwald.de/v1',
			'openai-compatible',
			'test-key',
		);
		t.deepEqual(
			result.models.map(m => m.id),
			['DeepSeek-V4.1-Flash-1214', 'gpt-oss-120b', 'untagged-model'],
		);
	} finally {
		globalThis.fetch = originalFetch;
	}
});
