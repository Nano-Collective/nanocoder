import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {appendProvider} from '@/acp/add-provider';

test('providers/add preserves settings and refuses duplicates and arbitrary endpoints', t => {
	const file = join(
		mkdtempSync(join(tmpdir(), 'provider-')),
		'agents.config.json',
	);
	const entry = {preset: 'Ollama', model: 'qwen:7b'};
	writeFileSync(
		file,
		JSON.stringify({nanocoder: {other: true, providers: [{name: 'old'}]}}),
	);
	appendProvider(file, entry);
	const saved = readFileSync(file, 'utf8');
	const config = JSON.parse(saved).nanocoder;
	t.true(config.other);
	t.is(config.providers[0].name, 'old');
	t.is(config.providers[1].baseUrl, 'http://127.0.0.1:11434/v1');
	t.throws(() => appendProvider(file, entry));
	t.throws(() => appendProvider(file, {preset: 'LM Studio', model: '$KEY'}));
	t.throws(() =>
		appendProvider(file, {
			preset: 'LM Studio',
			model: 'x',
			baseUrl: 'https://example.org',
		}),
	);
	t.is(readFileSync(file, 'utf8'), saved);
	writeFileSync(file, '{');
	t.throws(() => appendProvider(file, entry));
	t.is(readFileSync(file, 'utf8'), '{');
});

test('providers/add keeps a legacy provider list active', t => {
	const file = join(
		mkdtempSync(join(tmpdir(), 'provider-')),
		'agents.config.json',
	);
	writeFileSync(file, JSON.stringify({providers: [{name: 'first'}]}));
	appendProvider(file, {preset: 'LM Studio', model: 'test'});
	t.deepEqual(
		JSON.parse(readFileSync(file, 'utf8')).providers.map(
			(p: {name: string}) => p.name,
		),
		['first', 'LM Studio'],
	);
});

test.serial(
	'providers/add saves only environment references for hosted presets',
	t => {
		const file = join(
			mkdtempSync(join(tmpdir(), 'provider-')),
			'agents.config.json',
		);
		for (const [preset, key, sdk] of [
			['Google', 'GEMINI_API_KEY', 'google'],
			['Anthropic', 'ANTHROPIC_API_KEY', 'anthropic'],
			['OpenRouter', 'OPENROUTER_API_KEY', 'openai-compatible'],
			['OpenAI', 'OPENAI_API_KEY', 'openai-compatible'],
		] as const) {
			const previous = process.env[key];
			try {
				delete process.env[key];
				t.throws(() => appendProvider(file, {preset, model: 'example'}));
				process.env[key] = 'fixture-secret';
				appendProvider(file, {preset, model: 'example'});
				const raw = readFileSync(file, 'utf8');
				t.false(raw.includes('fixture-secret'));
				const added = JSON.parse(raw).nanocoder.providers.at(-1);
				t.is(added.apiKey, '$' + key);
				t.is(added.sdkProvider, sdk);
			} finally {
				if (previous === undefined) delete process.env[key];
				else process.env[key] = previous;
			}
		}
	},
);
