import {type Dispatcher, request} from 'undici';
import {normalizeModelIdForRequest} from '@/ai-sdk-client/model-id';
import type {ProviderConfig} from '@/types/config';
import {createDispatcher} from '@/utils/proxy-dispatcher';

export type VerificationError =
	| 'credentials'
	| 'permission'
	| 'quota'
	| 'model'
	| 'connection'
	| 'response';

function probe(config: ProviderConfig, credential: string) {
	if (!config.baseUrl) return;
	const base = config.baseUrl.replace(/\/+$/, '');
	const model = normalizeModelIdForRequest(base, config.models[0]);
	const text = 'Reply OK';
	const messages = [{role: 'user', content: text}];
	if (config.sdkProvider === 'google') {
		const path = model.includes('/') ? model : 'models/' + model;
		if (path.split('/').some(p => !p || p === '.' || p === '..')) return;
		return {
			url: base + '/' + path + ':generateContent',
			headers: {'x-goog-api-key': credential},
			body: {
				contents: [{role: 'user', parts: [{text}]}],
				generationConfig: {maxOutputTokens: 8},
			},
		};
	}
	if (config.sdkProvider === 'anthropic') {
		return {
			url: base + '/messages',
			headers: {'x-api-key': credential, 'anthropic-version': '2023-06-01'},
			body: {model, messages, max_tokens: 8},
		};
	}
	const completionLimit = ['api.openai.com', 'models.github.ai'].includes(
		new URL(base).hostname,
	);
	return {
		url: base + '/chat/completions',
		headers: {
			authorization: 'Bearer ' + credential,
			...(config.organizationId
				? {'OpenAI-Organization': config.organizationId}
				: {}),
		},
		body: {
			model,
			messages,
			stream: false,
			...(completionLimit ? {max_completion_tokens: 8} : {max_tokens: 8}),
		},
	};
}

function validReply(sdk: ProviderConfig['sdkProvider'], body: unknown) {
	if (!body || typeof body !== 'object' || 'error' in body) return false;
	if (sdk === 'google')
		return (
			'candidates' in body &&
			Array.isArray(body.candidates) &&
			!!body.candidates[0]?.content
		);
	if (sdk === 'anthropic')
		return (
			'type' in body &&
			body.type === 'message' &&
			'content' in body &&
			Array.isArray(body.content)
		);
	return (
		'choices' in body &&
		Array.isArray(body.choices) &&
		body.choices[0]?.message?.role === 'assistant'
	);
}

export async function verifyProviderKey(
	config: ProviderConfig,
	credential: string,
	dispatcher?: Dispatcher,
): Promise<VerificationError | undefined> {
	const check = probe(config, credential);
	if (!check) return 'model';
	const client = dispatcher ?? createDispatcher({maxResponseSize: 64 * 1024});
	try {
		const {statusCode, body} = await request(check.url, {
			dispatcher: client,
			method: 'POST',
			headers: {'content-type': 'application/json', ...check.headers},
			body: JSON.stringify(check.body),
			signal: AbortSignal.timeout(12000),
		});
		const reply = await body.json().catch(() => null);
		if (statusCode === 401) return 'credentials';
		if (statusCode === 403) return 'permission';
		if (statusCode === 402 || statusCode === 429) return 'quota';
		if (statusCode === 400 && config.sdkProvider === 'google') {
			const error = reply as {error?: {details?: {reason?: string}[]}} | null;
			const details = error?.error?.details;
			if (
				Array.isArray(details) &&
				details.some(d => d?.reason === 'API_KEY_INVALID')
			)
				return 'credentials';
		}
		if ([400, 404, 422].includes(statusCode)) return 'model';
		if (statusCode !== 200) return 'connection';
		if (!validReply(config.sdkProvider, reply)) return 'response';
	} catch {
		return 'connection';
	} finally {
		if (!dispatcher) await client.destroy();
	}
}
