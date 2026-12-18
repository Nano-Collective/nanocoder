import {existsSync, mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {setupProvider} from '@/acp/provider-setup';
import {loadAllProviderConfigs} from '@/config/mcp-config-loader';

const input = {
	action: 'save',
	template: 'custom',
	scope: 'project',
	answers: {
		providerName: 'Local demo',
		baseUrl: 'http://localhost:1234/v1',
		model: 'first, second',
	},
};
function fixture() {
	const root = mkdtempSync(join(tmpdir(), 'wizard-'));
	return {root, file: join(root, 'agents.config.json')};
}

test('provider setup offers the CLI templates and saves selected models in order', async t => {
	const {root, file} = fixture();
	const result = await setupProvider(root, {action: 'templates'});
	t.true(result.templates?.some(item => item.id === 'custom'));
	t.false(existsSync(file));
	const saved = await setupProvider(root, input);
	t.deepEqual(saved, {added: 'Local demo', models: ['first', 'second']});
	t.deepEqual(
		JSON.parse(readFileSync(file, 'utf8')).nanocoder.providers[0].models,
		['first', 'second'],
	);
	await t.throwsAsync(setupProvider(root, input));
});

test('provider setup rejects endpoint overrides, extra fields, variable interpolation and secret persistence', async t => {
	const {root, file} = fixture();
	for (const extra of [
		{arbitrary: 'yes'},
		{baseUrl: 'file:///tmp/a'},
		{baseUrl: 'https://user:pw@example.org'},
		{baseUrl: 'https://host/?api_key=bad'},
		{model: '$HOME'},
		{apiKey: 'do-not-write'},
		{model: ''},
	]) {
		await t.throwsAsync(
			setupProvider(root, {...input, answers: {...input.answers, ...extra}}),
		);
	}
	await t.throwsAsync(setupProvider(root, {...input, template: 'openai'}));
	t.false(existsSync(file));
});

test('pasted credentials only live in one running folder and never appear in replies', async t => {
	const {root, file} = fixture();
	const key = 'temporary-test-key';
	const result = await setupProvider(root, {
		...input,
		scope: 'session',
		answers: {...input.answers, apiKey: key},
	});
	t.false(JSON.stringify(result).includes(key));
	t.false(existsSync(file));
	t.true(loadAllProviderConfigs(root).some(p => p.apiKey === key));
	t.false(loadAllProviderConfigs(fixture().root).some(p => p.apiKey === key));
});

test('custom discovery uses a bounded model list, rejects redirects and leaves settings alone', async t => {
	const {createServer} = await import('node:http');
	const {once} = await import('node:events');
	const {root, file} = fixture();
	const hits: string[] = [];
	const server = createServer((req, res) => {
		hits.push(req.url ?? '');
		if (req.url === '/redirect/v1/models') {
			res.writeHead(302, {location: '/other'}).end();
			return;
		}
		res.writeHead(200, {'Content-Type': 'application/json'});
		res.end(
			JSON.stringify({
				data: ['first', 'first', 'bad id', 'second', 'temporary-test-key'].map(
					id => ({id}),
				),
			}),
		);
	});
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.teardown(() => {
		server.close();
		server.closeAllConnections();
	});
	const address = server.address();
	if (!address || typeof address === 'string') throw new Error('Missing port');
	const discover = (path: string) =>
		setupProvider(root, {
			...input,
			scope: 'session',
			action: 'discover',
			answers: {
				providerName: 'Local',
				apiKey: 'temporary-test-key',
				baseUrl: 'http://127.0.0.1:' + address.port + path,
			},
		});
	t.deepEqual(await discover('/v1'), {models: ['first', 'second']});
	t.deepEqual(await discover('/redirect'), {models: []});
	t.deepEqual(hits, ['/v1/models', '/redirect/v1/models']);
	t.false(existsSync(file));
});

test('a hosted template only needs a key and keeps its own endpoint and defaults', async t => {
	const {root, file} = fixture();
	const saved = await setupProvider(root, {
		action: 'save',
		template: 'openai',
		scope: 'session',
		answers: {apiKey: 'synthetic-only'},
	});
	t.is(saved.added, 'OpenAI');
	t.true(!!saved.models?.length);
	t.false(existsSync(file));
	await t.throwsAsync(
		setupProvider(root, {
			...input,
			template: 'openai',
			scope: 'session',
			answers: {apiKey: 'synthetic-only', baseUrl: 'https://wrong.invalid'},
		}),
	);
});

test('custom endpoints accept a compatible API type and refuse sign-in credentials', async t => {
	const {root, file} = fixture();
	await t.throwsAsync(
		setupProvider(root, {
			...input,
			answers: {...input.answers, sdkProvider: 'github-copilot'},
		}),
	);
	await setupProvider(root, {
		...input,
		answers: {...input.answers, sdkProvider: 'google'},
	});
	t.is(
		JSON.parse(readFileSync(file, 'utf8')).nanocoder.providers[0].sdkProvider,
		'google',
	);
});

test('every hosted key preset with a default model works without manual fields', async t => {
	const {root, file} = fixture();
	const {templates} = await setupProvider(root, {action: 'templates'});
	if (!templates) return t.fail();
	const hosted = templates.filter(
		template =>
			template.environment &&
			template.fields.some(field => field.name === 'model' && field.initial),
	);
	t.true(hosted.length > 1);
	for (const item of hosted) {
		const response = await setupProvider(root, {
			action: 'save',
			template: item.id,
			scope: 'session',
			answers: {apiKey: 'synthetic-only'},
		});
		t.truthy(response.models?.length, item.id);
	}
	t.false(existsSync(file));
});
