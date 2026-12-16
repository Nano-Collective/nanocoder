import type {AIProviderConfig, ModelParameters} from '@/types/index';
import {isOpenRouterProvider} from '../providers/openrouter.js';
import {toResponseFormat} from '../tools/structured-tool-output.js';

/**
 * Provider-scoped extras forwarded to streamText/generateText via
 * `providerOptions`. The outer key is the provider id (e.g. "openai" for the
 * OpenAI Responses API, or the provider name for openai-compatible providers
 * like OpenRouter). The inner shape depends on the provider.
 *
 * Kept loose on purpose — the AI SDK's exact type lives in
 * `@ai-sdk/provider-utils`, which we don't depend on directly. The chat
 * handler casts the return value to the SDK's narrower type at the call
 * site, where it spreads into `streamText`.
 */
export type ProviderOptions = Record<string, Record<string, unknown>>;

// The OpenAI-compatible SDK sets these from the active chat request.
const CHAT_REQUEST_FIELDS = new Set(['model', 'messages', 'tools', 'stream']);

function safeExtraBody(
	extraBody: Record<string, unknown> | undefined,
): Record<string, unknown> {
	if (!extraBody || typeof extraBody !== 'object' || Array.isArray(extraBody)) {
		return {};
	}
	return Object.fromEntries(
		Object.entries(extraBody).filter(([key]) => !CHAT_REQUEST_FIELDS.has(key)),
	);
}

/**
 * Whether to mark this provider's requests with Anthropic cache breakpoints.
 *
 * Anthropic-only and on by default there. `promptCaching: true` on any other
 * SDK provider is deliberately inert rather than an error: OpenAI and
 * OpenRouter prefix-cache on their own, and local models have no cache.
 */
export function isPromptCachingEnabled(
	providerConfig: AIProviderConfig,
): boolean {
	return (
		providerConfig.sdkProvider === 'anthropic' &&
		providerConfig.promptCaching !== false
	);
}

/**
 * Whether the provider's SDK forwards unknown provider-option keys into the
 * request body. This is how `response_format` reaches an OpenAI-compatible
 * server; the other SDKs ignore it.
 */
export function forwardsRequestBodyExtras(
	providerConfig: AIProviderConfig,
): boolean {
	return (
		providerConfig.sdkProvider === undefined ||
		providerConfig.sdkProvider === 'openai-compatible'
	);
}

/**
 * Build the `providerOptions` value for a streamText/generateText call.
 *
 * Currently handles provider-specific options for:
 *   - anthropic, google, github-copilot and plain openai-compatible
 *     providers: the top-level `reasoningEffort` is mapped to each SDK's own
 *     field, and nothing is sent when it is unset.
 *   - chatgpt-codex: requires `instructions`, `store: false`, and reasoning
 *     controls under the `openai` provider key (Responses API).
 *   - openrouter: forwards `provider`, `reasoning`, `plugins`, `models`,
 *     `service_tier`, `route`, and `user` into the request body, keyed by
 *     the provider's configured name (see openAICompatibleOptionsKey). The top-level `reasoningEffort` (from
 *     ModelParameters / `/tune`) is mapped to `reasoning.effort` when the
 *     user has not provided a more specific `openrouter.reasoning` block.
 *
 * OpenRouter options come from `providerConfig.openrouter` (always-on, set
 * in agents.config.json) — not from tune, so they aren't dropped when the
 * user toggles tune off.
 *
 * Returns `undefined` when no provider-specific options apply, so the SDK
 * call site can spread it without producing an empty `providerOptions: {}`.
 *
 * `structuredOutputSchema` is set only for the JSON tool-call fallback when
 * the provider opts in with `structuredToolOutput: 'json_schema'`. It is
 * forwarded as `response_format` because @ai-sdk/openai-compatible only
 * turns a schema into `response_format` when the provider was created with
 * `supportsStructuredOutputs`, which local servers do not reliably advertise.
 */
export function buildProviderOptions(
	providerConfig: AIProviderConfig,
	systemContent: string,
	modelParameters: ModelParameters | undefined,
	modelId?: string,
	structuredOutputSchema?: Record<string, unknown>,
): ProviderOptions | undefined {
	const effort = modelParameters?.reasoningEffort;
	if (providerConfig.sdkProvider === 'chatgpt-codex') {
		return {
			openai: {
				...(systemContent ? {instructions: systemContent} : {}),
				store: false,
				reasoningEffort: modelParameters?.reasoningEffort ?? 'medium',
				reasoningSummary: modelParameters?.reasoningSummary ?? 'auto',
			},
		};
	}

	if (providerConfig.sdkProvider === 'anthropic') {
		if (!effort) return undefined;
		// Anthropic's effort scale starts at low.
		return {anthropic: {effort: effort === 'minimal' ? 'low' : effort}};
	}

	if (providerConfig.sdkProvider === 'google') {
		if (!effort) return undefined;
		return {google: {thinkingConfig: googleThinking(effort, modelId)}};
	}

	if (providerConfig.sdkProvider === 'github-copilot') {
		if (!effort) return undefined;
		return {openai: {reasoningEffort: effort}};
	}

	// The OpenAI-compatible SDK drops its own `topK` setting, so it travels in the
	// request body instead.
	const topK =
		modelParameters?.topK === undefined ? {} : {top_k: modelParameters.topK};

	const usesOpenAICompatible = forwardsRequestBodyExtras(providerConfig);

	if (isOpenRouterProvider(providerConfig.name)) {
		const openrouter = providerConfig.openrouter;
		const reasoning = buildOpenRouterReasoning(openrouter, modelParameters);

		const payload: Record<string, unknown> = {
			...safeExtraBody(
				usesOpenAICompatible ? providerConfig.extraBody : undefined,
			),
			...safeExtraBody(openrouter?.extraBody),
			...(usesOpenAICompatible ? topK : {}),
			...(structuredOutputSchema
				? {response_format: toResponseFormat(structuredOutputSchema)}
				: {}),
		};
		if (openrouter?.provider !== undefined) {
			payload['provider'] = openrouter.provider;
		}
		if (reasoning !== undefined) {
			payload['reasoning'] = reasoning;
		}
		if (openrouter?.plugins !== undefined) {
			payload['plugins'] = openrouter.plugins;
		}
		if (openrouter?.models !== undefined) {
			payload['models'] = openrouter.models;
		}
		if (openrouter?.service_tier !== undefined) {
			payload['service_tier'] = openrouter.service_tier;
		}
		if (openrouter?.route !== undefined) {
			payload['route'] = openrouter.route;
		}
		if (openrouter?.user !== undefined) {
			payload['user'] = openrouter.user;
		}

		if (Object.keys(payload).length === 0) {
			return undefined;
		}
		return {[openAICompatibleOptionsKey(providerConfig.name)]: payload};
	}

	if (usesOpenAICompatible) {
		const payload: Record<string, unknown> = {
			...safeExtraBody(providerConfig.extraBody),
			...topK,
			...(structuredOutputSchema
				? {response_format: toResponseFormat(structuredOutputSchema)}
				: {}),
			...(effort ? {reasoningEffort: effort} : {}),
		};
		if (Object.keys(payload).length > 0) {
			return {[openAICompatibleOptionsKey(providerConfig.name)]: payload};
		}
	}

	return undefined;
}

const GEMINI_THINKING_BUDGET: Record<
	NonNullable<ModelParameters['reasoningEffort']>,
	number
> = {
	minimal: 512,
	low: 1024,
	medium: 8192,
	high: 24576,
};

// Gemini 3 takes a thinking level; earlier Gemini models take a token budget.
function googleThinking(
	effort: NonNullable<ModelParameters['reasoningEffort']>,
	modelId: string | undefined,
): Record<string, unknown> {
	if (modelId?.startsWith('gemini-3')) return {thinkingLevel: effort};
	return {thinkingBudget: GEMINI_THINKING_BUDGET[effort]};
}

/**
 * The `providerOptions` key `@ai-sdk/openai-compatible` reads for a provider
 * created with `createOpenAICompatible({name})`. The SDK uses the exact
 * provider name (up to the first dot, trimmed), not a lowercased id, so a
 * provider named "OpenRouter" must receive its options under "OpenRouter".
 */
function openAICompatibleOptionsKey(providerName: string): string {
	return providerName.split('.')[0].trim();
}

/**
 * Resolve OpenRouter's `reasoning` body field by merging the top-level
 * `reasoningEffort` shortcut (from ModelParameters / `/tune`) with the more
 * granular `openrouter.reasoning` block on the provider config. The
 * provider-config block wins on key conflicts so always-on routing rules
 * aren't accidentally overridden by transient session state.
 */
function buildOpenRouterReasoning(
	openrouter: AIProviderConfig['openrouter'],
	modelParameters: ModelParameters | undefined,
): Record<string, unknown> | undefined {
	const explicit = openrouter?.reasoning;
	const effortShortcut = modelParameters?.reasoningEffort;

	if (!explicit && !effortShortcut) return undefined;

	return {
		...(effortShortcut ? {effort: effortShortcut} : {}),
		...explicit,
	};
}
