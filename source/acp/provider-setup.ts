import {join} from 'node:path';
import {type Dispatcher, fetch as directFetch} from 'undici';
import {appendConfiguredProvider} from '@/acp/add-provider';
import {
	type VerificationError,
	verifyProviderKey,
} from '@/acp/verify-provider-key';
import {
	addTemporaryProvider,
	loadAllProviderConfigs,
} from '@/config/mcp-config-loader';
import {getConfigPath} from '@/config/paths';
import {createDispatcher} from '@/utils/proxy-dispatcher';
import {
	PROVIDER_TEMPLATES,
	type ProviderTemplate,
} from '@/wizards/templates/provider-templates';
import {fetchModels} from '@/wizards/utils/fetch-models';

function describe(template: ProviderTemplate) {
	const config = template.buildConfig({});
	const environment =
		template.fields.some(field => field.name === 'apiKey') &&
		template.id !== 'custom'
			? (template.id === 'gemini'
					? 'GEMINI'
					: template.id.toUpperCase().replaceAll('-', '_')) + '_API_KEY'
			: undefined;
	return {
		id: template.id,
		name: template.name,
		endpoint: config.baseUrl ?? '',
		login: template.fields.every(
			field => field.name === 'providerName' || field.name === 'model',
		),
		...(environment
			? {environment, available: !!process.env[environment]}
			: {}),
		fields: template.fields.map(field => ({
			name: field.name,
			prompt: field.prompt.split(' \u2014 ')[0],
			required: !!field.required,
			initial: field.sensitive ? '' : (field.default ?? ''),
			type: field.type ?? 'string',
		})),
	};
}
type Response =
	| {
			templates: ReturnType<typeof describe>[];
			keyVerification: true;
			models?: never;
			added?: never;
	  }
	| {
			verificationError: VerificationError;
			templates?: never;
			models?: never;
			added?: never;
	  }
	| {models: string[]; added?: string; templates?: never};
const safeModel = /^[a-zA-Z0-9][a-zA-Z0-9._:+/@-]{0,199}$/;
function invalid(): never {
	throw new Error('Invalid provider settings');
}

export async function setupProvider(
	root: string,
	request: Record<string, unknown>,
	options: {dispatcher?: Dispatcher; beforeSave?: () => Promise<void>} = {},
): Promise<Response> {
	const {action, template: id, answers: raw, scope} = request;
	if (action === 'templates' && Object.keys(request).length === 1)
		return {templates: PROVIDER_TEMPLATES.map(describe), keyVerification: true};
	const template = PROVIDER_TEMPLATES.find(t => t.id === id);
	if (
		!template ||
		!raw ||
		typeof raw !== 'object' ||
		Array.isArray(raw) ||
		Object.keys(request).some(
			k => !['action', 'scope', 'template', 'answers', 'verifyKey'].includes(k),
		) ||
		(action !== 'discover' && action !== 'save') ||
		(scope !== 'user' && scope !== 'project' && scope !== 'session')
	)
		invalid();
	const info = describe(template);
	const answers: Record<string, string> = Object.fromEntries(
		info.fields.map(f => [f.name, f.initial]),
	);
	const sdk =
		template.id === 'custom' && 'sdkProvider' in raw
			? raw.sdkProvider
			: undefined;
	if (
		sdk !== undefined &&
		sdk !== 'openai-compatible' &&
		sdk !== 'google' &&
		sdk !== 'anthropic'
	)
		invalid();
	for (const [key, value] of Object.entries(raw)) {
		if (key === 'sdkProvider' && sdk) continue;
		if (
			!template.fields.some(field => field.name === key) ||
			typeof value !== 'string' ||
			value.length > (key === 'model' ? 20100 : 4096) ||
			/[\x00-\x1f\x7f]/.test(value)
		)
			invalid();
		if (
			value.includes('$') &&
			!(
				key === 'apiKey' &&
				info.environment &&
				value === '$' + info.environment
			)
		)
			invalid();
		answers[key] = value.trim();
	}
	for (const field of template.fields) {
		if (field.name === 'model' && action === 'discover') continue;
		const value = answers[field.name] ?? '';
		if (
			(field.required && !value) ||
			field.validator?.(value) ||
			(field.type === 'boolean' && value && !['true', 'false'].includes(value))
		)
			invalid();
	}
	if (
		!/^[\p{L}\p{N}][\p{L}\p{N} _./():+@-]{0,79}$/u.test(
			answers.providerName ?? '',
		)
	)
		invalid();
	const config = template.buildConfig(answers);
	if (sdk) config.sdkProvider = sdk;
	const key = config.apiKey;
	const reference = key?.startsWith('$');
	const verify = action === 'save' && !!key;
	if (request.verifyKey !== (verify ? true : undefined)) invalid();
	if ('apiKey' in raw && raw.apiKey && !key) invalid();
	if (key && !reference && scope !== 'session') invalid();
	const credential = reference && key ? process.env[key.slice(1)] : key;
	if (key && !credential?.trim()) return {verificationError: 'credentials'};
	if (!config.baseUrl) invalid();
	const url = URL.parse(config.baseUrl);
	if (!url) invalid();
	const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
	if (
		(url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	)
		invalid();
	if (
		config.requestTimeout !== undefined &&
		(!Number.isSafeInteger(config.requestTimeout) ||
			config.requestTimeout > 3600000)
	)
		invalid();
	if (action === 'discover') {
		if (info.login) return {models: []};
		const api =
			template.id === 'ollama'
				? 'ollama'
				: config.sdkProvider === 'google' || config.sdkProvider === 'anthropic'
					? config.sdkProvider
					: 'openai-compatible';
		const dispatcher = createDispatcher({maxResponseSize: 2 * 1024 * 1024});
		const result = await fetchModels(config.baseUrl, api, credential, {
			signal: AbortSignal.timeout(12000),
			request: (endpoint, {method, headers, signal}) =>
				directFetch(endpoint, {
					method,
					headers,
					signal,
					dispatcher,
					redirect: 'error',
				}),
		}).finally(() => dispatcher.destroy());
		if (!result.success) return {models: []};
		return {
			models: [
				...new Set(
					result.models
						.map(m => m.id)
						.filter(
							id =>
								typeof id === 'string' &&
								safeModel.test(id) &&
								(!credential || !id.includes(credential)),
						),
				),
			].slice(0, 2000),
		};
	}
	if (
		!config.models?.length ||
		config.models.length > 100 ||
		config.models.some(m => !safeModel.test(m)) ||
		new Set(config.models).size !== config.models.length
	)
		invalid();
	function assertUnique() {
		if (
			loadAllProviderConfigs(root).some(
				p => p.name.toLowerCase() === config.name.toLowerCase(),
			)
		)
			throw new Error('Provider already configured');
	}
	assertUnique();
	if (credential) {
		const verificationError = await verifyProviderKey(
			config,
			credential,
			options.dispatcher,
		);
		if (verificationError) return {verificationError};
		await options.beforeSave?.();
		if (reference && key && process.env[key.slice(1)] !== credential)
			return {verificationError: 'credentials'};
		assertUnique();
	}
	if (scope === 'session') addTemporaryProvider(root, config);
	else
		appendConfiguredProvider(
			join(scope === 'project' ? root : getConfigPath(), 'agents.config.json'),
			config,
		);
	return {added: config.name, models: config.models};
}
