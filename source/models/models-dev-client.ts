/**
 * API client for models.dev
 * Fetches and caches model metadata
 */

import {request} from 'undici';
import {TIMEOUT_HTTP_BODY_MS, TIMEOUT_HTTP_HEADERS_MS} from '@/constants';
import {defineSessionValue} from '@/services/session-context';
import type {
	AIProviderConfig,
	ModelPricingConfig,
	ProviderConfig,
} from '@/types/config';
import {formatError} from '@/utils/error-formatter';
import {getLogger} from '@/utils/logging';
import {parseContextLimit} from '@/utils/parse-context-limit';
import {readCache, writeCache} from './models-cache.js';
import type {
	ModelInfo,
	ModelsDevDatabase,
	ModelsDevModel,
	ModelsDevProvider,
} from './models-types.js';

const MODELS_DEV_API_URL = 'https://models.dev/api.json';

/**
 * Fallback context limits for common Ollama model architectures
 * Used when models.dev doesn't have the model data
 */
const OLLAMA_MODEL_CONTEXT_LIMITS: Record<string, number> = {
	// Llama 3.2 models (not on models.dev)
	'llama3.2': 128000,
	'llama3.2:1b': 128000,
	'llama3.2:3b': 128000,

	// Llama 3.1 models (base matches wrong model on models.dev)
	'llama3.1': 128000,
	'llama3.1:8b': 128000,
	'llama3.1:70b': 128000,
	'llama3.1:405b': 128000,

	// Llama 3 models (size variants not on models.dev)
	'llama3:8b': 8192,
	'llama3:70b': 8192,

	// Llama 2 models (not on models.dev)
	llama2: 4096,
	'llama2:7b': 4096,
	'llama2:13b': 4096,
	'llama2:70b': 4096,

	// Mistral models (base matches wrong model on models.dev)
	mistral: 32000,
	'mistral:7b': 32000,
	'mixtral:8x7b': 32000,
	'mixtral:8x22b': 64000,
	'ministral:3b': 256000,
	'ministral:8b': 256000,

	// Qwen models (base names match wrong models on models.dev)
	qwen: 32000,
	'qwen:7b': 32000,
	'qwen:14b': 32000,
	qwen2: 32000,
	'qwen2:7b': 32000,
	'qwen2.5': 128000,
	'qwen2.5:7b': 128000,
	qwen3: 128000,
	'qwen3:7b': 128000,
	'qwen3:14b': 128000,
	'qwen3:32b': 128000,

	// Gemma models (base matches wrong model on models.dev)
	gemma: 8192,
	'gemma:2b': 8192,
	'gemma:7b': 8192,
	'gemma2:9b': 8192,
	'gemma2:27b': 8192,
	gemma4: 128000,
	'gemma4:e2b': 128000,
	'gemma4:e4b': 128000,
	'gemma4:26b': 256000,
	'gemma4:31b': 256000,

	// DeepSeek models (base matches wrong model on models.dev)
	'deepseek-coder': 16000,
	'deepseek-coder-v2': 128000,
	'deepseek-v3.1': 128000,

	// Phi models (not on models.dev)
	phi3: 128000,
	'phi3:mini': 128000,
	'phi3:medium': 128000,

	// Moonshot AI models (kimi-for-coding is a provider, not a model ID)
	'kimi-k2': 128000,
	'kimi-for-coding': 256000,

	// Mistral cloud aliases
	'devstral-small-2': 128000,
};

/**
 * Extract base model architecture from Ollama model name
 * e.g., "llama3.1:8b-instruct-q4_0" -> "llama3.1:8b"
 */
function extractOllamaModelBase(modelName: string): string | null {
	const lower = modelName.toLowerCase();

	// Sort keys by length descending so longer/more specific keys match first
	// e.g., "qwen3-coder:480b" matches before "qwen3", "mixtral:8x22b" before "mixtral"
	const sortedKeys = Object.keys(OLLAMA_MODEL_CONTEXT_LIMITS).sort(
		(a, b) => b.length - a.length,
	);

	// Try exact and prefix matches
	for (const key of sortedKeys) {
		if (
			lower === key ||
			lower.startsWith(`${key}-`) ||
			lower.startsWith(`${key}:`)
		) {
			return key;
		}
	}

	// Try to match base architecture (also sorted by specificity)
	for (const key of sortedKeys) {
		if (lower.includes(key)) {
			return key;
		}
	}

	return null;
}

/**
 * Get fallback context limit for Ollama models
 */
function getOllamaFallbackContextLimit(modelName: string): number | null {
	const baseModel = extractOllamaModelBase(modelName);
	if (!baseModel) {
		return null;
	}

	return OLLAMA_MODEL_CONTEXT_LIMITS[baseModel] || null;
}

/** Fetch the models data from the models.dev API; null when it can't. */
async function fetchModelsData(): Promise<ModelsDevDatabase | null> {
	try {
		const response = await request(MODELS_DEV_API_URL, {
			method: 'GET',
			headersTimeout: TIMEOUT_HTTP_HEADERS_MS,
			bodyTimeout: TIMEOUT_HTTP_BODY_MS,
			// The two timeouts above start once connected; a proxy or network
			// that swallows the connection would otherwise wait for ever.
			signal: AbortSignal.timeout(TIMEOUT_HTTP_BODY_MS),
		});

		if (response.statusCode !== 200) {
			throw new Error(
				`Failed to fetch models data: HTTP ${response.statusCode}`,
			);
		}

		const body = await response.body.json();
		const data = body as ModelsDevDatabase;

		// Cache the successful response
		await writeCache(data);

		return data;
	} catch (error) {
		getLogger().warn(
			{error: formatError(error)},
			'Failed to fetch from models.dev',
		);
		return null;
	}
}

/**
 * In-process memo of the parsed models.dev database. The payload is ~3.5MB,
 * so re-reading and JSON.parsing it from disk on every lookup costs ~13ms a
 * call — and the per-response usage indicator made that a per-message tax.
 * The in-flight promise is shared so concurrent lookups don't stampede, and
 * negative results (no cache, fetch failed) are memoized too: an offline
 * session pays the fetch timeout once per process, not once per response.
 */
let modelsDataMemo: Promise<LoadedModelsData> | undefined;

interface LoadedModelsData {
	/** What is known without waiting for the network. */
	ready: ModelsDevDatabase | null;
	/** The download, when there was no cached copy to use. */
	download?: Promise<ModelsDevDatabase | null>;
}

function loadModelsData(): Promise<LoadedModelsData> {
	modelsDataMemo ??= (async () => {
		// An expired copy is used at once and refreshed in the background.
		const cached = await readCache({allowExpired: true});
		const data: LoadedModelsData = {ready: cached?.data ?? null};
		if (!cached || Date.now() > cached.expiresAt) {
			const download = fetchModelsData().then(fetched => {
				if (fetched) {
					data.ready = fetched;
					pricingMemo.clear();
				}
				return data.ready;
			});
			if (!cached) data.download = download;
		}
		return data;
	})();
	return modelsDataMemo;
}

/**
 * How a lookup treats a catalogue that is still downloading. A model turn
 * passes `wait: false` and goes without the answer: a first launch offline, or
 * behind a proxy that swallows the request, must not hold it up.
 */
interface CatalogueWait {
	wait?: boolean;
}

/**
 * Get models data, preferring the cache
 */
async function getModelsData({
	wait = true,
}: CatalogueWait = {}): Promise<ModelsDevDatabase | null> {
	const data = await loadModelsData();
	return data.ready ?? (wait ? ((await data.download) ?? null) : null);
}

/**
 * Project a models.dev model + its provider into our ModelInfo shape.
 */
function createModelInfo(
	model: ModelsDevModel,
	provider: ModelsDevProvider,
): ModelInfo {
	return {
		id: model.id,
		name: model.name,
		provider: provider.name,
		contextLimit: model.limit?.context ?? null,
		outputLimit: model.limit?.output ?? null,
		supportsToolCalls: model.tool_call ?? false,
		cost: createModelCost(model),
	};
}

function createModelCost(model: ModelsDevModel): ModelInfo['cost'] {
	return {
		input: model.cost?.input ?? 0,
		output: model.cost?.output ?? 0,
		// Left undefined rather than zeroed when models.dev omits them:
		// pricing falls back to the input rate, and a 0 would price cache
		// hits as free.
		...(model.cost?.cache_read != null
			? {cache_read: model.cost.cache_read}
			: {}),
		...(model.cost?.cache_write != null
			? {cache_write: model.cost.cache_write}
			: {}),
	};
}

/**
 * Find a model by ID across all providers
 * Returns the model info and provider name
 */
async function findModelById(
	modelId: string,
	options: CatalogueWait = {},
): Promise<ModelInfo | null> {
	const data = await getModelsData(options);
	if (!data) {
		return null;
	}

	let bestMatch: ModelInfo | null = null;

	// Search through all providers, picking the match with highest context limit
	for (const [_providerId, provider] of Object.entries(data)) {
		// Skip malformed provider entries
		if (!provider || typeof provider !== 'object' || !provider.models) {
			continue;
		}
		const model = provider.models[modelId];
		if (model) {
			const contextLimit = model.limit?.context ?? null;
			if (
				!bestMatch ||
				(contextLimit !== null &&
					(bestMatch.contextLimit === null ||
						contextLimit > bestMatch.contextLimit))
			) {
				bestMatch = createModelInfo(model, provider);
			}
		}
	}

	return bestMatch;
}

/**
 * Find a model by partial name match
 * Useful for local models where exact ID might not match
 */
async function findModelByName(
	modelName: string,
	options: CatalogueWait = {},
): Promise<ModelInfo | null> {
	// Empty string matches everything with .includes(), so return null early
	if (!modelName) {
		return null;
	}

	const data = await getModelsData(options);
	if (!data) {
		return null;
	}

	const lowerName = modelName.toLowerCase();

	let bestMatch: ModelInfo | null = null;
	let bestScore = 0;

	// Search through all providers with scored matching
	for (const [_providerId, provider] of Object.entries(data)) {
		// Skip malformed provider entries
		if (!provider || typeof provider !== 'object' || !provider.models) {
			continue;
		}
		for (const [_modelId, model] of Object.entries(provider.models)) {
			// Skip malformed model entries
			if (!model || typeof model !== 'object') {
				continue;
			}

			const modelIdLower = model.id?.toLowerCase() ?? '';
			const modelNameLower = model.name?.toLowerCase() ?? '';

			let score = 0;

			// Exact ID match → return immediately
			if (modelIdLower === lowerName) {
				return createModelInfo(model, provider);
			}

			// ID starts with search term → high score
			if (modelIdLower.startsWith(lowerName)) {
				score = 3;
			}
			// Name starts with search term → medium score
			else if (modelNameLower.startsWith(lowerName)) {
				score = 2;
			}
			// ID or Name contains search term → low score
			else if (
				modelIdLower.includes(lowerName) ||
				modelNameLower.includes(lowerName)
			) {
				score = 1;
			}

			if (score > bestScore) {
				bestScore = score;
				bestMatch = createModelInfo(model, provider);
			}
		}
	}

	return bestMatch;
}

/**
 * The provider and model a context limit applies to. A field left undefined
 * matches anything.
 */
interface ContextLimitScope {
	provider?: string;
	model?: string;
}

interface SessionContextOverride extends ContextLimitScope {
	limit: number;
}

/**
 * Session-level context limit override.
 * Allows users to manually set a context limit via /context-max command.
 * Non-positive values collapse back to null (no override).
 *
 * The override remembers the provider and model it was set for, so switching
 * either (`/model`, `/retry --model`, `modeProviders`, a profile, `/resume`)
 * stops it applying to a model with a different window. An override with no
 * scope (the `--context-max` flag before a client exists, a one-shot
 * `?context-max=`) applies to every model.
 */
const contextLimitSession = defineSessionValue<SessionContextOverride>(
	override => (override !== null && override.limit > 0 ? override : null),
);

function overrideAppliesTo(
	override: SessionContextOverride,
	active?: ContextLimitScope,
): boolean {
	if (!active) return true;
	if (
		override.model !== undefined &&
		active.model !== undefined &&
		override.model !== active.model
	) {
		return false;
	}
	return !(
		override.provider !== undefined &&
		active.provider !== undefined &&
		override.provider !== active.provider
	);
}

export function setSessionContextLimit(
	limit: number | null,
	scope: ContextLimitScope = {},
): void {
	contextLimitSession.set(limit === null ? null : {limit, ...scope});
}

/**
 * The override, or null when none is set. Pass the active provider and model
 * to get null for an override that was set for a different one; without
 * `active` the stored limit is returned whatever it was set for.
 */
export function getSessionContextLimit(
	active?: ContextLimitScope,
): number | null {
	const override = contextLimitSession.get();
	return override && overrideAppliesTo(override, active)
		? override.limit
		: null;
}

/** The stored override with its scope, for restoring it later. */
export function getSessionContextOverride(): SessionContextOverride | null {
	return contextLimitSession.get();
}

export function restoreSessionContextOverride(
	override: SessionContextOverride | null,
): void {
	if (override) {
		contextLimitSession.set(override);
	} else {
		contextLimitSession.reset();
	}
}

/**
 * Tie an unscoped override (from `--context-max`) to the provider and model
 * the session started on. Does nothing when there is no override or it
 * already has a scope.
 */
export function bindSessionContextLimit(scope: ContextLimitScope): void {
	const override = contextLimitSession.get();
	if (
		override &&
		override.provider === undefined &&
		override.model === undefined
	) {
		contextLimitSession.set({...override, ...scope});
	}
}

export function resetSessionContextLimit(): void {
	contextLimitSession.reset();
}

export type ContextLimitSource =
	| 'session'
	| 'provider-model-config'
	| 'provider-config'
	| 'env'
	| 'model-lookup'
	| 'unknown';

export interface ModelContextLimitOptions extends CatalogueWait {
	providerConfig?: AIProviderConfig | ProviderConfig;
}

export interface ResolvedContextLimit {
	limit: number | null;
	source: ContextLimitSource;
}

function getProviderConfiguredContextLimit(
	modelId: string,
	providerConfig?: AIProviderConfig | ProviderConfig,
): ResolvedContextLimit | null {
	if (!providerConfig) {
		return null;
	}

	const normalizedModelId = modelId.toLowerCase();
	const contextWindows = providerConfig.contextWindows;
	if (contextWindows) {
		for (const [configuredModel, configuredLimit] of Object.entries(
			contextWindows,
		)) {
			if (
				configuredModel.toLowerCase() === normalizedModelId &&
				typeof configuredLimit === 'number' &&
				configuredLimit > 0
			) {
				return {
					limit: configuredLimit,
					source: 'provider-model-config',
				};
			}
		}
	}

	if (
		typeof providerConfig.contextWindow === 'number' &&
		providerConfig.contextWindow > 0
	) {
		return {
			limit: providerConfig.contextWindow,
			source: 'provider-config',
		};
	}

	return null;
}

/**
 * Get context limit for a model.
 * Resolution order:
 * 1. Session override (from /context-max command), only for the provider
 *    and model it was set for
 * 2. Provider model config override
 * 3. Provider default context window
 * 4. NANOCODER_CONTEXT_LIMIT env variable
 * 5. models.dev lookup / hardcoded Ollama defaults
 * 6. null (unknown)
 */
export async function resolveModelContextLimit(
	modelId: string,
	options: ModelContextLimitOptions = {},
): Promise<ResolvedContextLimit> {
	try {
		// Check session override first (highest priority), unless it was set
		// for a different provider or model.
		const sessionLimit = getSessionContextLimit({
			provider: options.providerConfig?.name,
			model: modelId,
		});
		if (sessionLimit !== null) {
			return {limit: sessionLimit, source: 'session'};
		}

		const providerConfiguredLimit = getProviderConfiguredContextLimit(
			modelId,
			options.providerConfig,
		);
		if (providerConfiguredLimit) {
			return providerConfiguredLimit;
		}

		// Check environment variable fallback
		const envLimit = process.env.NANOCODER_CONTEXT_LIMIT;
		if (envLimit) {
			const parsed = parseContextLimit(envLimit);
			if (parsed !== null) {
				return {limit: parsed, source: 'env'};
			}
		}

		// Strip :cloud or -cloud suffix if present (Ollama cloud models)
		const normalizedModelId =
			modelId.endsWith(':cloud') || modelId.endsWith('-cloud')
				? modelId.slice(0, -6)
				: modelId;

		// Try models.dev exact ID match first (primary source)
		let modelInfo = await findModelById(normalizedModelId, options);

		// Try models.dev partial name match if exact match fails
		if (!modelInfo) {
			modelInfo = await findModelByName(normalizedModelId, options);
		}

		// If found in models.dev, return that
		if (modelInfo) {
			return {limit: modelInfo.contextLimit, source: 'model-lookup'};
		}

		// Fall back to hardcoded Ollama model defaults (offline fallback)
		const ollamaLimitOriginal = getOllamaFallbackContextLimit(modelId);
		if (ollamaLimitOriginal) {
			return {limit: ollamaLimitOriginal, source: 'model-lookup'};
		}

		const ollamaLimit = getOllamaFallbackContextLimit(normalizedModelId);
		if (ollamaLimit) {
			return {limit: ollamaLimit, source: 'model-lookup'};
		}

		return {limit: null, source: 'unknown'};
	} catch (error) {
		const logger = getLogger();
		logger.error(
			{error: formatError(error), modelId},
			'Error getting model context limit',
		);
		return {limit: null, source: 'unknown'};
	}
}

export async function getModelContextLimit(
	modelId: string,
	options: ModelContextLimitOptions = {},
): Promise<number | null> {
	const resolved = await resolveModelContextLimit(modelId, options);
	return resolved.limit;
}

/**
 * Whether models.dev lists image input for this exact model id. Providers
 * can disagree, so any listing with image input wins. null when the model is
 * not listed (most local models), so callers can still try.
 */
export async function getModelAcceptsImages(
	modelId: string,
	options: CatalogueWait = {},
): Promise<boolean | null> {
	let listed = false;
	try {
		const data = await getModelsData(options);
		for (const provider of Object.values(data ?? {})) {
			const input = provider?.models?.[modelId]?.modalities?.input;
			if (input?.includes('image')) {
				return true;
			}
			listed ||= !!input;
		}
	} catch {
		// Lookup failure is the same as an unlisted model.
	}
	return listed ? false : null;
}

export async function getModelSupportsReasoning(
	modelId: string,
): Promise<boolean | null> {
	let listed = false;
	try {
		const data = await getModelsData();
		for (const provider of Object.values(data ?? {})) {
			const reasoning = provider?.models?.[modelId]?.reasoning;
			if (reasoning === true) {
				return true;
			}
			listed ||= reasoning === false;
		}
	} catch {
		// Lookup failure is the same as an unlisted model.
	}
	return listed ? false : null;
}

/**
 * Per-model pricing memo. The lookup below scans the whole database, so the
 * result (including the negative one for local models that will never be on
 * models.dev) is cached for the process.
 */
const pricingMemo = new Map<string, ModelInfo['cost'] | null>();

export function isValidModelPricingOverride(
	pricing: ModelPricingConfig | undefined,
): pricing is ModelPricingConfig {
	return Boolean(
		pricing &&
			(pricing.currency === undefined || pricing.currency === 'USD') &&
			Number.isFinite(pricing.input) &&
			pricing.input >= 0 &&
			Number.isFinite(pricing.output) &&
			pricing.output >= 0 &&
			(pricing.cacheRead === undefined ||
				(Number.isFinite(pricing.cacheRead) && pricing.cacheRead >= 0)) &&
			(pricing.cacheWrite === undefined ||
				(Number.isFinite(pricing.cacheWrite) && pricing.cacheWrite >= 0)),
	);
}

/** The provider a price is wanted for, as configured. */
export interface PricedProvider {
	name?: string;
	baseURL?: string;
}

/**
 * API hosts of providers models.dev lists without an `api` URL (they have an
 * SDK package of their own). Everything else is matched by its listed URL.
 */
const PROVIDER_IDS_BY_HOST: Record<string, string> = {
	'api.anthropic.com': 'anthropic',
	'api.openai.com': 'openai',
	'chatgpt.com': 'openai',
	'generativelanguage.googleapis.com': 'google',
	'api.groq.com': 'groq',
	'api.mistral.ai': 'mistral',
	'api.x.ai': 'xai',
	'api.together.ai': 'togetherai',
	'api.together.xyz': 'togetherai',
	'api.cerebras.ai': 'cerebras',
	'api.deepinfra.com': 'deepinfra',
	'api.perplexity.ai': 'perplexity',
	'ai-gateway.vercel.sh': 'vercel',
};

function parseHost(url: string | undefined): string | undefined {
	return url ? URL.parse(url)?.host : undefined;
}

/**
 * The models.dev providers a configured one could be, best match first: the
 * same URL, the same host, then the same name.
 */
function matchCatalogueProviders(
	data: ModelsDevDatabase,
	{name, baseURL}: PricedProvider,
): ModelsDevProvider[] {
	const url = baseURL?.replace(/\/+$/, '');
	const host = parseHost(url);
	const lowerName = name?.toLowerCase();
	const entries = Object.entries(data).filter(
		([, provider]) => provider && typeof provider === 'object',
	);
	const tests: Array<(id: string, provider: ModelsDevProvider) => boolean> = [
		(_id, provider) =>
			url !== undefined && provider.api?.replace(/\/+$/, '') === url,
		(id, provider) =>
			host !== undefined &&
			(PROVIDER_IDS_BY_HOST[host] === id || parseHost(provider.api) === host),
		(id, provider) =>
			lowerName !== undefined &&
			(id === lowerName || provider.name?.toLowerCase() === lowerName),
	];
	return tests.flatMap(test =>
		entries
			.filter(([id, provider]) => test(id, provider))
			.map(([, provider]) => provider),
	);
}

function modelInProvider(
	provider: ModelsDevProvider,
	modelId: string,
): ModelsDevModel | undefined {
	const lowerId = modelId.toLowerCase();
	return (
		provider.models?.[modelId] ??
		Object.entries(provider.models ?? {}).find(
			([id]) => id.toLowerCase() === lowerId,
		)?.[1]
	);
}

/**
 * The listing whose price applies: the configured provider's own, else that of
 * the company that makes the model, else the one with the largest context.
 * Resellers and flat-rate plans list the same id at anything from $0 to a
 * mark-up, so any other listing is a guess.
 */
function findPricedModel(
	data: ModelsDevDatabase,
	modelId: string,
	provider: PricedProvider,
): ModelsDevModel | undefined {
	for (const candidate of matchCatalogueProviders(data, provider)) {
		const model = modelInProvider(candidate, modelId);
		if (model) return model;
	}
	const listings = Object.values(data)
		.filter(entry => entry && typeof entry === 'object')
		.flatMap(entry => modelInProvider(entry, modelId) ?? []);
	for (const listing of listings) {
		const maker = listing.canonical_model_id?.split('/')[0];
		const own = maker && data[maker] && modelInProvider(data[maker], modelId);
		if (own) return own;
	}
	return listings.reduce<ModelsDevModel | undefined>(
		(best, listing) =>
			!best || (listing.limit?.context ?? 0) > (best.limit?.context ?? 0)
				? listing
				: best,
		undefined,
	);
}

/**
 * Get pricing for a model in USD per 1M tokens, at the configured provider's
 * rate when models.dev lists it. Returns null when the model isn't found
 * (local model, no pricing data), or with `wait: false` when the catalogue is
 * still downloading.
 */
export async function getModelPricing(
	modelId: string,
	configuredPricing?: ModelPricingConfig,
	{provider = {}, wait}: CatalogueWait & {provider?: PricedProvider} = {},
): Promise<ModelInfo['cost'] | null> {
	if (isValidModelPricingOverride(configuredPricing)) {
		return {
			input: configuredPricing.input,
			output: configuredPricing.output,
			...(configuredPricing.cacheRead !== undefined
				? {cache_read: configuredPricing.cacheRead}
				: {}),
			...(configuredPricing.cacheWrite !== undefined
				? {cache_write: configuredPricing.cacheWrite}
				: {}),
		};
	}
	const memoKey = JSON.stringify([modelId, provider.name, provider.baseURL]);
	const memoized = pricingMemo.get(memoKey);
	if (memoized !== undefined) {
		return memoized;
	}
	try {
		const data = await getModelsData({wait});
		if (!data) return null;
		// Exact id (in any case) only: unlike context limits, a price borrowed
		// from a similarly named model is wrong (e.g. a free local `llama3`
		// billed as Groq's `llama3-70b-8192`). Local providers are skipped
		// before this lookup, by base URL, in buildResponseUsage and /usage.
		const model = findPricedModel(data, modelId, provider);
		const pricing = model ? createModelCost(model) : null;
		pricingMemo.set(memoKey, pricing);
		return pricing;
	} catch {
		return null;
	}
}
