/**
 * Unified model fetching for all provider types.
 *
 * Determines the right endpoint URL, auth headers, and response parsing
 * based on the API compatibility type:
 * - openai-compatible: GET {baseUrl}/models with Bearer auth
 * - ollama: GET {baseUrl}/api/tags (no auth)
 * - anthropic: GET {baseUrl}/models with X-Api-Key header
 * - google: GET {baseUrl}/models with x-goog-api-key header
 */

import type {Dispatcher} from 'undici';
import {fetch as undiciFetch} from 'undici';
import {formatError} from '@/utils/error-formatter';

export interface FetchedModel {
	id: string;
	name: string;
}

export interface FetchModelsResult {
	success: boolean;
	models: FetchedModel[];
	statusCode?: number;
	error?: string;
}

export type ApiCompatibility =
	| 'openai-compatible'
	| 'ollama'
	| 'anthropic'
	| 'google';

export interface FetchModelsOptions {
	timeoutMs?: number;
	headers?: Record<string, string>;
	dispatcher?: Dispatcher;
	signal?: AbortSignal;
	request?: (
		url: string,
		options: {
			method: 'GET';
			signal: AbortSignal;
			headers: Record<string, string>;
			dispatcher?: Dispatcher;
		},
	) => Promise<Pick<Response, 'ok' | 'status' | 'statusText' | 'json'>>;
}

const PAGE_SIZE = 1000;
const MAX_PAGES = 20;

class ServerError extends Error {}

/**
 * Build the URL of the next page of a paginated /models listing, or
 * undefined when there are no more pages.
 */
function nextPageUrl(
	endpoint: string,
	data: unknown,
	apiCompatibility: ApiCompatibility,
): string | undefined {
	if (!data || typeof data !== 'object') return undefined;

	if (apiCompatibility === 'anthropic') {
		const d = data as {has_more?: boolean; last_id?: string};
		if (d.has_more === true && typeof d.last_id === 'string' && d.last_id) {
			return `${endpoint}?limit=${PAGE_SIZE}&after_id=${encodeURIComponent(d.last_id)}`;
		}
	}

	if (apiCompatibility === 'google') {
		const d = data as {nextPageToken?: string};
		if (typeof d.nextPageToken === 'string' && d.nextPageToken) {
			return `${endpoint}?pageSize=${PAGE_SIZE}&pageToken=${encodeURIComponent(d.nextPageToken)}`;
		}
	}

	return undefined;
}

/**
 * Fetch available models from a provider.
 * @param baseUrl The provider's base URL
 * @param apiCompatibility The API type to determine endpoint/auth/parsing
 * @param apiKey Optional API key for authentication
 * @param options Optional settings
 */
export async function fetchModels(
	baseUrl: string,
	apiCompatibility: ApiCompatibility,
	apiKey?: string,
	options: FetchModelsOptions = {},
): Promise<FetchModelsResult> {
	const {timeoutMs = 5000, signal} = options;
	const request = options.request ?? (options.dispatcher ? undiciFetch : fetch);
	let statusCode: number | undefined;

	try {
		let normalizedUrl = baseUrl.trim().replace(/\/$/, '');

		// Build endpoint URL and headers based on API type
		let endpoint: string;
		const normalizedHeaders = new Headers(options.headers);
		normalizedHeaders.set('Accept', 'application/json');
		const headers = Object.fromEntries(normalizedHeaders.entries());

		switch (apiCompatibility) {
			case 'ollama': {
				// Ollama: GET /api/tags, strip /v1 if present
				normalizedUrl = normalizedUrl.replace(/\/v1$/, '');
				endpoint = `${normalizedUrl}/api/tags`;
				break;
			}
			case 'anthropic': {
				// Anthropic: GET {baseUrl}/models with X-Api-Key
				endpoint = `${normalizedUrl}/models`;
				if (apiKey) {
					headers['x-api-key'] = apiKey;
					headers['anthropic-version'] = '2023-06-01';
				}
				break;
			}
			case 'google': {
				// Google: GET {baseUrl}/models with x-goog-api-key
				endpoint = `${normalizedUrl}/models`;
				if (apiKey) {
					headers['x-goog-api-key'] = apiKey;
				}
				break;
			}
			default: {
				// OpenAI-compatible: GET {baseUrl}/models with Bearer auth
				endpoint = resolveOpenAICompatibleModelsEndpoint(normalizedUrl);
				if (apiKey) {
					headers.authorization = `Bearer ${apiKey}`;
				}
				break;
			}
		}

		const fetchPage = async (url: string): Promise<unknown> => {
			const controller = new AbortController();
			const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
			try {
				const response = await request(url, {
					method: 'GET',
					signal: signal
						? AbortSignal.any([signal, controller.signal])
						: controller.signal,
					headers,
					...(options.dispatcher ? {dispatcher: options.dispatcher} : {}),
				});
				statusCode = response.status;

				if (!response.ok) {
					throw new ServerError(
						`Server returned ${response.status}: ${response.statusText}`,
					);
				}

				return await response.json();
			} finally {
				clearTimeout(timeoutId);
			}
		};

		// Anthropic and Google paginate /models (20 and 50 per page by default),
		// so follow the cursor until the list is exhausted.
		const models: FetchedModel[] = [];
		let pageUrl: string | undefined =
			apiCompatibility === 'google'
				? `${endpoint}?pageSize=${PAGE_SIZE}`
				: endpoint;
		for (let page = 0; pageUrl && page < MAX_PAGES; page++) {
			const data = await fetchPage(pageUrl);
			const pageModels = parseModelsResponse(data, apiCompatibility);
			models.push(...pageModels);
			pageUrl = nextPageUrl(endpoint, data, apiCompatibility);
		}

		if (models.length === 0) {
			return {
				success: false,
				models: [],
				statusCode,
				error: 'No models found',
			};
		}

		models.sort((a, b) => a.name.localeCompare(b.name));

		return {success: true, models, statusCode};
	} catch (err) {
		if (err instanceof ServerError) {
			return {success: false, models: [], statusCode, error: err.message};
		}
		if (err instanceof Error && err.name === 'AbortError') {
			return {success: false, models: [], error: 'Connection timed out'};
		}
		return {
			success: false,
			models: [],
			...(statusCode !== undefined ? {statusCode} : {}),
			error: formatError(err),
		};
	}
}

/**
 * Work out the `/models` URL for an OpenAI-compatible base URL. Most base
 * URLs end in an API version segment (`/v1`, `/v4`, `/v1beta`) and list
 * models directly under it; a bare host (`http://localhost:8000`) gets `/v1`
 * added. GitHub Models serves its catalogue outside the inference path.
 */
export function resolveOpenAICompatibleModelsEndpoint(baseUrl: string): string {
	const url = baseUrl.trim().replace(/\/+$/, '');

	if (/^https?:\/\/models\.github\.ai(\/|$)/i.test(url)) {
		return 'https://models.github.ai/catalog/models';
	}

	const versionSegment = /\/v\d+(?:alpha|beta)?\d*(?=\/|$)/i;
	const match = versionSegment.exec(url);
	if (match) {
		return `${url.slice(0, match.index + match[0].length)}/models`;
	}

	return `${url}/v1/models`;
}

function parseModelsResponse(
	data: unknown,
	apiCompatibility: ApiCompatibility,
): FetchedModel[] {
	if (!data || typeof data !== 'object') return [];

	if (apiCompatibility === 'ollama') {
		const d = data as {models?: Array<{name?: string}>};
		if (!Array.isArray(d.models)) return [];
		return d.models
			.filter(
				(m): m is {name: string} =>
					!!m && typeof m.name === 'string' && !!m.name.trim(),
			)
			.map(m => ({id: m.name.trim(), name: m.name.trim()}));
	}

	if (apiCompatibility === 'google') {
		const d = data as {
			models?: Array<{name?: string; displayName?: string}>;
		};
		if (!Array.isArray(d.models)) return [];
		return d.models
			.filter(
				(m): m is {name: string; displayName?: string} =>
					!!m && typeof m.name === 'string' && !!m.name.trim(),
			)
			.map(m => {
				// Google returns "models/gemini-2.0-flash" — strip the prefix
				const id = m.name.replace(/^models\//, '').trim();
				return {id, name: m.displayName || id};
			});
	}

	// GitHub Models' catalogue is a bare array of { id, name }.
	if (Array.isArray(data)) {
		return parseIdNameList(data);
	}

	// OpenAI-compatible and Anthropic both return { data: [{ id, ... }] }
	const d = data as {
		data?: Array<{id?: string; name?: string; display_name?: string}>;
	};
	if (!Array.isArray(d.data)) return [];
	return parseIdNameList(d.data.filter(isChatCatalogEntry));
}

// OCR-only models are not usable for chat or tool calling.
const OCR_MODEL_ID = /(?:^|[-_.])ocr(?:$|[-_.])/i;

/**
 * Some OpenAI-compatible catalogues (for example mittwald AI Hosting) tag each
 * entry with a `mode`. Drop entries whose mode is not `chat` (embedding,
 * rerank, audio, ...) and OCR-only models. Entries without a `mode` pass.
 */
function isChatCatalogEntry(entry: unknown): boolean {
	if (!entry || typeof entry !== 'object') return true;
	const {id, mode} = entry as {id?: unknown; mode?: unknown};
	if (typeof mode !== 'string') return true;
	if (mode !== 'chat') return false;
	return !(typeof id === 'string' && OCR_MODEL_ID.test(id));
}

function parseIdNameList(
	list: Array<{id?: string; name?: string; display_name?: string}>,
): FetchedModel[] {
	return list
		.filter(
			(m): m is {id: string; name?: string; display_name?: string} =>
				!!m && typeof m.id === 'string' && !!m.id.trim(),
		)
		.map(m => ({
			id: m.id.trim(),
			name: m.display_name || m.name || m.id.trim(),
		}));
}
