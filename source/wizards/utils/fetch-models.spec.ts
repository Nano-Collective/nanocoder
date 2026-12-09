import test from 'ava';
import {
	fetchModels,
	resolveOpenAICompatibleModelsEndpoint,
} from './fetch-models.js';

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
