import {existsSync, mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {MockAgent} from 'undici';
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

function acceptedKey() {
	const dispatcher = new MockAgent();
	dispatcher.disableNetConnect();
	dispatcher
		.get(/.*/)
		.intercept({method: 'POST', path: /.*/})
		.reply(200, {
			choices: [{message: {role: 'assistant', content: 'OK'}}],
			candidates: [{content: {parts: [{text: 'OK'}]}}],
			type: 'message',
			content: [{type: 'text', text: 'OK'}],
		})
		.persist();
	return dispatcher;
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
	const dispatcher = acceptedKey();
	t.teardown(() => dispatcher.close());
	const key = 'temporary-test-key';
	const result = await setupProvider(
		root,
		{
			verifyKey: true,
			...input,
			scope: 'session',
			answers: {...input.answers, apiKey: key},
		},
		{dispatcher},
	);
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
	const dispatcher = acceptedKey();
	t.teardown(() => dispatcher.close());
	const saved = await setupProvider(
		root,
		{
			verifyKey: true,
			action: 'save',
			template: 'openai',
			scope: 'session',
			answers: {apiKey: 'synthetic-only'},
		},
		{dispatcher},
	);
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
	const dispatcher = acceptedKey();
	t.teardown(() => dispatcher.close());
	const {templates} = await setupProvider(root, {action: 'templates'});
	if (!templates) return t.fail();
	const hosted = templates.filter(
		template =>
			template.environment &&
			template.fields.some(field => field.name === 'model' && field.initial),
	);
	t.true(hosted.length > 1);
	for (const item of hosted) {
		const response = await setupProvider(
			root,
			{
				verifyKey: true,
				action: 'save',
				template: item.id,
				scope: 'session',
				answers: {apiKey: 'synthetic-only'},
			},
			{dispatcher},
		);
		t.truthy(response.models?.length, item.id);
	}
	t.false(existsSync(file));
});

test('a failed final credential check leaves the provider available for retry', async t => {
	const {createServer} = await import('node:http');
	const {once} = await import('node:events');
	const {root, file} = fixture();
	const attempts: unknown[] = [];
	const server = createServer(async (req, res) => {
		let body = '';
		for await (const part of req) body += part;
		attempts.push([req.url, JSON.parse(body).model]);
		if (req.headers.authorization !== 'Bearer accepted') {
			res.writeHead(401).end('Do not echo ' + req.headers.authorization);
			return;
		}
		res.end(
			JSON.stringify({
				choices: [{message: {role: 'assistant', content: 'OK'}}],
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
	const save = (apiKey: string) =>
		setupProvider(root, {
			...input,
			scope: 'session',
			verifyKey: true,
			answers: {
				...input.answers,
				apiKey,
				baseUrl: 'http://127.0.0.1:' + address.port + '/v1/',
			},
		});
	t.deepEqual(await save('rejected'), {verificationError: 'credentials'});
	t.false(loadAllProviderConfigs(root).some(p => p.name === 'Local demo'));
	t.deepEqual(await save('accepted'), {
		added: 'Local demo',
		models: ['first', 'second'],
	});
	t.deepEqual(attempts, Array(2).fill(['/v1/chat/completions', 'first']));
	t.false(existsSync(file));
});

test('verification needs consent and keeps a failed environment credential out of settings', async t => {
	const {root, file} = fixture();
	const dispatcher = new MockAgent();
	dispatcher.disableNetConnect();
	t.teardown(() => dispatcher.close());
	const previous = process.env.OPENAI_API_KEY;
	process.env.OPENAI_API_KEY = 'only-in-the-environment';
	t.teardown(() => {
		if (previous === undefined) delete process.env.OPENAI_API_KEY;
		else process.env.OPENAI_API_KEY = previous;
	});
	const entry = {
		action: 'save',
		scope: 'project',
		template: 'openai',
		answers: {
			apiKey: '$OPENAI_API_KEY',
			model: 'first, second',
			organizationId: 'team',
		},
	};
	const check = () =>
		dispatcher.get('https://api.openai.com').intercept({
			method: 'POST',
			path: '/v1/chat/completions',
			headers: {
				authorization: 'Bearer only-in-the-environment',
				'openai-organization': 'team',
			},
			body: value => {
				const body = JSON.parse(value);
				return (
					body.model === 'first' &&
					body.max_completion_tokens === 8 &&
					body.messages.length === 1 &&
					body.messages[0].content === 'Reply OK' &&
					!body.tools
				);
			},
		});
	check().reply(401, {error: {message: 'only-in-the-environment'}});
	await t.throwsAsync(setupProvider(root, entry, {dispatcher}));
	const confirmed = {...entry, verifyKey: true};
	t.deepEqual(await setupProvider(root, confirmed, {dispatcher}), {
		verificationError: 'credentials',
	});
	t.false(existsSync(file));
	check().reply(200, {
		choices: [{message: {role: 'assistant', content: 'OK'}}],
	});
	const result = await setupProvider(root, confirmed, {dispatcher});
	t.is(result.added, 'OpenAI');
	dispatcher.assertNoPendingInterceptors();
	const contents = readFileSync(file, 'utf8');
	t.false(contents.includes('only-in-the-environment'));
	t.true(contents.includes('$OPENAI_API_KEY'));
});

test('verification honours the API type, credential header and first model', async t => {
	const dispatcher = new MockAgent();
	dispatcher.disableNetConnect();
	t.teardown(() => dispatcher.close());
	const endpoint = dispatcher.get('http://localhost:1234');
	for (const sdkProvider of ['anthropic', 'google']) {
		const google = sdkProvider === 'google';
		const {root} = fixture();
		endpoint
			.intercept({
				method: 'POST',
				path: google ? '/v1/models/first:generateContent' : '/v1/messages',
				headers: google
					? {'x-goog-api-key': 'sample'}
					: {'x-api-key': 'sample', 'anthropic-version': '2023-06-01'},
				body: value => {
					const body = JSON.parse(value);
					return google
						? body.generationConfig.maxOutputTokens === 8
						: body.model === 'first' && body.max_tokens === 8;
				},
			})
			.reply(
				200,
				google
					? {candidates: [{content: {parts: [{text: 'OK'}]}}]}
					: {type: 'message', content: [{type: 'text', text: 'OK'}]},
			);
		t.is(
			(
				await setupProvider(
					root,
					{
						...input,
						scope: 'session',
						verifyKey: true,
						answers: {...input.answers, sdkProvider, apiKey: 'sample'},
					},
					{dispatcher},
				)
			).added,
			'Local demo',
		);
	}
	dispatcher.assertNoPendingInterceptors();
});

test('a redirect, error, unexpected response or loss of trust cannot add a provider', async t => {
	const {root, file} = fixture();
	const dispatcher = new MockAgent();
	dispatcher.disableNetConnect();
	t.teardown(() => dispatcher.close());
	const save = (sdkProvider = 'openai-compatible') =>
		setupProvider(
			root,
			{
				...input,
				scope: 'session',
				verifyKey: true,
				answers: {...input.answers, sdkProvider, apiKey: 'sample'},
			},
			{
				dispatcher,
				beforeSave: async () => {
					throw new Error('Trust changed');
				},
			},
		);
	const endpoint = dispatcher.get('http://localhost:1234');
	const check = () =>
		endpoint.intercept({method: 'POST', path: '/v1/chat/completions'});
	for (const [status, reason] of [
		[403, 'permission'],
		[429, 'quota'],
		[402, 'quota'],
		[404, 'model'],
		[503, 'connection'],
		[302, 'connection'],
		[200, 'response'],
	] as const) {
		check().reply(status, {error: 'sample'}, {headers: {location: '/other'}});
		t.deepEqual(await save(), {verificationError: reason});
	}
	check().reply(200, '<html>sample</html>');
	t.deepEqual(await save(), {verificationError: 'response'});
	check().replyWithError(new Error('sample'));
	t.deepEqual(await save(), {verificationError: 'connection'});
	endpoint
		.intercept({method: 'POST', path: '/v1/models/first:generateContent'})
		.reply(400, {error: {details: [{reason: 'API_KEY_INVALID'}]}});
	t.deepEqual(await save('google'), {verificationError: 'credentials'});
	check().reply(200, {
		choices: [{message: {role: 'assistant', content: 'OK'}}],
	});
	await t.throwsAsync(save(), {message: 'Trust changed'});
	dispatcher.assertNoPendingInterceptors();
	t.false(loadAllProviderConfigs(root).some(p => p.name === 'Local demo'));
	t.false(existsSync(file));
});
