import test from 'ava';
import {
	fetchCodexModels,
	mergeCodexModels,
	parseCodexModels,
} from './codex-models';

const payload = {
	models: [
		{slug: 'gpt-b', visibility: 'list', priority: 2},
		{slug: 'gpt-hidden', visibility: 'hide', priority: 1},
		{slug: 'gpt-a', visibility: 'list', priority: 1},
		{slug: 'gpt-c', visibility: 'list'},
		{visibility: 'list', priority: 4},
	],
};

test('parseCodexModels keeps listed models ordered by priority', t => {
	t.deepEqual(parseCodexModels(payload), ['gpt-a', 'gpt-b', 'gpt-c']);
});

test('parseCodexModels returns an empty list for unexpected shapes', t => {
	t.deepEqual(parseCodexModels(null), []);
	t.deepEqual(parseCodexModels({models: 'nope'}), []);
	t.deepEqual(parseCodexModels({}), []);
});

test('mergeCodexModels keeps configured models first and adds new ones once', t => {
	t.deepEqual(mergeCodexModels(['gpt-b', 'custom'], ['gpt-a', 'gpt-b']), [
		'gpt-b',
		'custom',
		'gpt-a',
	]);
});

test('fetchCodexModels sends the account headers and parses the answer', async t => {
	let seen: {url: string; headers: Record<string, string>} | undefined;
	const fetchFn = (async (url: string, init: RequestInit) => {
		seen = {url, headers: init.headers as Record<string, string>};
		return {ok: true, json: async () => payload} as Response;
	}) as unknown as typeof fetch;

	const models = await fetchCodexModels({
		baseURL: 'https://chatgpt.com/backend-api/codex/',
		accessToken: 'tok',
		accountId: 'acct',
		fetchFn,
	});

	t.deepEqual(models, ['gpt-a', 'gpt-b', 'gpt-c']);
	t.truthy(seen);
	t.regex(
		seen?.url ?? '',
		/^https:\/\/chatgpt\.com\/backend-api\/codex\/models\?client_version=/,
	);
	t.is(seen?.headers.Authorization, 'Bearer tok');
	t.is(seen?.headers['ChatGPT-Account-Id'], 'acct');
});

test('fetchCodexModels returns an empty list on HTTP errors and network failures', async t => {
	const notOk = (async () => ({ok: false, status: 400}) as Response) as unknown as typeof fetch;
	const boom = (async () => {
		throw new Error('offline');
	}) as unknown as typeof fetch;
	const args = {baseURL: 'https://x', accessToken: 't', accountId: 'a'};
	t.deepEqual(await fetchCodexModels({...args, fetchFn: notOk}), []);
	t.deepEqual(await fetchCodexModels({...args, fetchFn: boom}), []);
});
