import {lstatSync, readFileSync} from 'node:fs';
import type {ProviderConfig} from '@/types/config';
import {atomicWritePrivateJson} from '@/utils/fs/atomic-write';

const presets = new Map<
	string,
	{baseUrl: string; key: string; sdkProvider?: 'anthropic' | 'google'}
>([
	[
		'Google',
		{
			baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
			key: 'GEMINI_API_KEY',
			sdkProvider: 'google',
		},
	],
	[
		'Anthropic',
		{
			baseUrl: 'https://api.anthropic.com/v1',
			key: 'ANTHROPIC_API_KEY',
			sdkProvider: 'anthropic',
		},
	],
	['Ollama', {baseUrl: 'http://127.0.0.1:11434/v1', key: ''}],
	['LM Studio', {baseUrl: 'http://127.0.0.1:1234/v1', key: ''}],
	['OpenAI', {baseUrl: 'https://api.openai.com/v1', key: 'OPENAI_API_KEY'}],
	[
		'OpenRouter',
		{baseUrl: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY'},
	],
]);

export function appendProvider(file: string, input: Record<string, unknown>) {
	const {preset, model} = input;
	const template = typeof preset === 'string' && presets.get(preset);
	if (
		!template ||
		Object.keys(input).some(k => k !== 'preset' && k !== 'model') ||
		typeof model !== 'string' ||
		!/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,199}$/.test(model)
	)
		throw new Error('Invalid provider or model');
	if (template.key && !process.env[template.key])
		throw new Error('Missing provider credentials');
	appendConfiguredProvider(file, {
		name: preset,
		baseUrl: template.baseUrl,
		models: [model],
		sdkProvider: template.sdkProvider ?? 'openai-compatible',
		...(template.key ? {apiKey: '$' + template.key} : {}),
	});
}

export function appendConfiguredProvider(
	file: string,
	provider: ProviderConfig,
) {
	const existing = lstatSync(file, {throwIfNoEntry: false});
	if (existing && !existing.isFile())
		throw new Error('Expected a regular settings file');
	const data = existing
		? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
		: {};
	const record = (value: unknown) =>
		!!value && typeof value === 'object' && !Array.isArray(value);
	if (!record(data) || ('nanocoder' in data && !record(data.nanocoder)))
		throw new Error('Invalid settings');
	const settings =
		!data.nanocoder?.providers && 'providers' in data
			? data
			: (data.nanocoder ??= {});
	if ('providers' in settings && !Array.isArray(settings.providers))
		throw new Error('Invalid providers');
	const providers = (settings.providers ??= []);
	if (
		providers.some(
			(p: {name: string}) =>
				p.name.toLowerCase() === provider.name.toLowerCase(),
		)
	)
		throw new Error('Provider already configured');
	providers.push(provider);
	atomicWritePrivateJson(file, data);
}
