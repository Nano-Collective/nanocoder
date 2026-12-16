import test from 'ava';
import type {AIProviderConfig, OpenRouterParameters} from '@/types/index';
import {
	buildProviderOptions,
	forwardsRequestBodyExtras,
	isPromptCachingEnabled,
} from './provider-options.js';

function makeProvider(
	overrides: Partial<AIProviderConfig> = {},
): AIProviderConfig {
	return {
		name: 'openrouter',
		type: 'openai-compatible',
		models: ['x-ai/grok-4'],
		config: {
			baseURL: 'https://openrouter.ai/api/v1',
			apiKey: 'test-key',
		},
		...overrides,
	};
}

function withOpenRouter(
	openrouter: OpenRouterParameters,
	overrides: Partial<AIProviderConfig> = {},
): AIProviderConfig {
	return makeProvider({openrouter, ...overrides});
}

test('returns undefined when no provider-specific options apply', t => {
	const result = buildProviderOptions(
		makeProvider({name: 'Ollama', type: 'ollama'}),
		'system prompt',
		undefined,
	);
	t.is(result, undefined);
});

test('returns undefined for OpenRouter with no openrouter config and no reasoning shortcut', t => {
	const result = buildProviderOptions(makeProvider(), 'system prompt', {
		temperature: 0.7,
	});
	t.is(result, undefined);
});

test('chatgpt-codex always returns providerOptions.openai with defaults', t => {
	const result = buildProviderOptions(
		makeProvider({name: 'codex', sdkProvider: 'chatgpt-codex'}),
		'hello system',
		undefined,
	);
	t.deepEqual(result, {
		openai: {
			instructions: 'hello system',
			store: false,
			reasoningEffort: 'medium',
			reasoningSummary: 'auto',
		},
	});
});

test('chatgpt-codex honours overridden reasoningEffort and reasoningSummary', t => {
	const result = buildProviderOptions(
		makeProvider({name: 'codex', sdkProvider: 'chatgpt-codex'}),
		'hello',
		{reasoningEffort: 'high', reasoningSummary: 'detailed'},
	);
	t.deepEqual(result, {
		openai: {
			instructions: 'hello',
			store: false,
			reasoningEffort: 'high',
			reasoningSummary: 'detailed',
		},
	});
});

test('OpenRouter forwards provider routing block', t => {
	const provider = withOpenRouter({
		provider: {
			order: ['Anthropic', 'OpenAI'],
			allow_fallbacks: false,
			sort: 'price',
		},
	});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		openrouter: {
			provider: {
				order: ['Anthropic', 'OpenAI'],
				allow_fallbacks: false,
				sort: 'price',
			},
		},
	});
});

test('OpenRouter accepts object-form sort for cross-model partitioning', t => {
	const provider = withOpenRouter({
		provider: {sort: {by: 'price', partition: 'model'}},
	});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		openrouter: {
			provider: {sort: {by: 'price', partition: 'model'}},
		},
	});
});

test('OpenRouter forwards plugins and fallback models list', t => {
	const provider = withOpenRouter({
		plugins: [{id: 'context-compression', engine: 'middle-out'}],
		models: ['anthropic/claude-3.5-sonnet', 'openai/gpt-4o'],
	});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		openrouter: {
			plugins: [{id: 'context-compression', engine: 'middle-out'}],
			models: ['anthropic/claude-3.5-sonnet', 'openai/gpt-4o'],
		},
	});
});

test('OpenRouter forwards service_tier=flex', t => {
	const provider = withOpenRouter({service_tier: 'flex'});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {openrouter: {service_tier: 'flex'}});
});

test('OpenRouter forwards service_tier=priority', t => {
	const provider = withOpenRouter({service_tier: 'priority'});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {openrouter: {service_tier: 'priority'}});
});

test('OpenRouter forwards route and user', t => {
	const provider = withOpenRouter({route: 'fallback', user: 'user-123'});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		openrouter: {route: 'fallback', user: 'user-123'},
	});
});

test('OpenRouter forwards extended reasoning block with xhigh and exclude', t => {
	const provider = withOpenRouter({
		reasoning: {effort: 'xhigh', max_tokens: 12000, exclude: false},
	});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		openrouter: {
			reasoning: {effort: 'xhigh', max_tokens: 12000, exclude: false},
		},
	});
});

test('OpenRouter maps tune-level reasoningEffort to reasoning.effort', t => {
	const result = buildProviderOptions(makeProvider(), '', {
		reasoningEffort: 'high',
	});
	t.deepEqual(result, {openrouter: {reasoning: {effort: 'high'}}});
});

test('OpenRouter passes minimal reasoningEffort straight through', t => {
	const result = buildProviderOptions(makeProvider(), '', {
		reasoningEffort: 'minimal',
	});
	t.deepEqual(result, {openrouter: {reasoning: {effort: 'minimal'}}});
});

test('OpenRouter merges tune shortcut effort with provider-config reasoning block', t => {
	const provider = withOpenRouter({
		reasoning: {max_tokens: 8000, exclude: true},
	});
	const result = buildProviderOptions(provider, '', {
		reasoningEffort: 'medium',
	});
	t.deepEqual(result, {
		openrouter: {
			reasoning: {effort: 'medium', max_tokens: 8000, exclude: true},
		},
	});
});

test('provider-config reasoning.effort wins over tune shortcut', t => {
	const provider = withOpenRouter({reasoning: {effort: 'high'}});
	const result = buildProviderOptions(provider, '', {
		reasoningEffort: 'low',
	});
	t.deepEqual(result, {openrouter: {reasoning: {effort: 'high'}}});
});

test('OpenRouter routing extras (zdr, max_price, latency thresholds) flow through', t => {
	const provider = withOpenRouter({
		provider: {
			zdr: true,
			enforce_distillable_text: true,
			max_price: {prompt: 0.5, completion: 1.5},
			preferred_min_throughput: {p90: 30},
			preferred_max_latency: 2000,
		},
	});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		openrouter: {
			provider: {
				zdr: true,
				enforce_distillable_text: true,
				max_price: {prompt: 0.5, completion: 1.5},
				preferred_min_throughput: {p90: 30},
				preferred_max_latency: 2000,
			},
		},
	});
});

test('OpenRouter options are keyed by the exact provider name', t => {
	// @ai-sdk/openai-compatible reads providerOptions[<provider name>], so a
	// provider named "OpenRouter" (the wizard default) must get its options
	// under "OpenRouter", not "openrouter".
	const provider = withOpenRouter(
		{service_tier: 'flex'},
		{name: 'OpenRouter'},
	);
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {OpenRouter: {service_tier: 'flex'}});
});

test('OpenRouter options reach the request body for a capitalised provider name', async t => {
	const {createOpenAICompatible} = await import('@ai-sdk/openai-compatible');
	const {generateText} = await import('ai');
	let body: Record<string, unknown> = {};
	const provider = createOpenAICompatible({
		name: 'OpenRouter',
		baseURL: 'https://openrouter.ai/api/v1',
		apiKey: 'test-key',
		fetch: async (_input, init) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(
				JSON.stringify({
					id: '1',
					created: 0,
					model: 'x',
					choices: [
						{
							index: 0,
							message: {role: 'assistant', content: 'ok'},
							finish_reason: 'stop',
						},
					],
				}),
				{headers: {'content-type': 'application/json'}},
			);
		},
	});
	const providerOptions = buildProviderOptions(
		withOpenRouter(
			{service_tier: 'flex', provider: {sort: 'price'}},
			{name: 'OpenRouter'},
		),
		'',
		undefined,
	);
	await generateText({
		model: provider.chatModel('x'),
		prompt: 'hi',
		providerOptions: providerOptions as Parameters<
			typeof generateText
		>[0]['providerOptions'],
	});
	t.is(body['service_tier'], 'flex');
	t.deepEqual(body['provider'], {sort: 'price'});
});

test('generic extraBody reaches non-OpenRouter chat completion requests', async t => {
	const {createOpenAICompatible} = await import('@ai-sdk/openai-compatible');
	const {generateText} = await import('ai');
	let body: Record<string, unknown> = {};
	const provider = createOpenAICompatible({
		name: 'Local vLLM',
		baseURL: 'http://localhost:8000/v1',
		apiKey: 'test-key',
		fetch: async (_input, init) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(
				JSON.stringify({
					id: '1',
					created: 0,
					model: 'selected-model',
					choices: [
						{
							index: 0,
							message: {role: 'assistant', content: 'ok'},
							finish_reason: 'stop',
						},
					],
				}),
				{headers: {'content-type': 'application/json'}},
			);
		},
	});
	const providerOptions = buildProviderOptions(
		makeProvider({
			name: 'Local vLLM',
			sdkProvider: 'openai-compatible',
			extraBody: {
				top_k: 20,
				chat_template_kwargs: {enable_thinking: false},
				model: 'wrong-model',
				messages: [],
			},
		}),
		'',
		undefined,
	);
	await generateText({
		model: provider.chatModel('selected-model'),
		prompt: 'hi',
		providerOptions: providerOptions as Parameters<
			typeof generateText
		>[0]['providerOptions'],
	});
	t.is(body['model'], 'selected-model');
	t.is(body['top_k'], 20);
	t.deepEqual(body['chat_template_kwargs'], {enable_thinking: false});
	t.true(Array.isArray(body['messages']));
	t.is((body['messages'] as Array<{role: string}>)[0]?.role, 'user');
});

test('OpenRouter combines provider, reasoning, plugins, models, service_tier', t => {
	const provider = withOpenRouter({
		provider: {sort: 'throughput'},
		plugins: [{id: 'web'}],
		models: ['openai/gpt-4o'],
		service_tier: 'flex',
	});
	const result = buildProviderOptions(provider, '', {reasoningEffort: 'high'});
	t.deepEqual(result, {
		openrouter: {
			provider: {sort: 'throughput'},
			reasoning: {effort: 'high'},
			plugins: [{id: 'web'}],
			models: ['openai/gpt-4o'],
			service_tier: 'flex',
		},
	});
});

test('OpenRouter ignores chatgpt-codex-only fields without dropping requests', t => {
	const result = buildProviderOptions(makeProvider(), '', {
		reasoningSummary: 'detailed',
	});
	t.is(result, undefined);
});

test('OpenRouter forwards extraBody pass-through fields', t => {
	const provider = withOpenRouter({
		extraBody: {usage: {include: true}, debug: {echo_upstream_body: true}},
	});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		openrouter: {
			usage: {include: true},
			debug: {echo_upstream_body: true},
		},
	});
});

test('OpenRouter extraBody is overridden by typed fields on key collision', t => {
	const provider = withOpenRouter({
		service_tier: 'flex',
		extraBody: {service_tier: 'priority', custom: 'kept'},
	});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		openrouter: {service_tier: 'flex', custom: 'kept'},
	});
});

test('OpenAI-compatible providers forward generic extraBody without replacing chat fields', t => {
	const provider = makeProvider({
		name: 'Local vLLM',
		sdkProvider: 'openai-compatible',
		extraBody: {
			top_k: 20,
			chat_template_kwargs: {enable_thinking: false},
			model: 'wrong-model',
			messages: [],
			tools: [],
			stream: false,
		},
	});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		'Local vLLM': {
			top_k: 20,
			chat_template_kwargs: {enable_thinking: false},
		},
	});
});

test('generic extraBody is ignored by non-OpenAI-compatible SDK providers', t => {
	const provider = makeProvider({
		name: 'Local Anthropic',
		sdkProvider: 'anthropic',
		extraBody: {top_k: 20},
	});
	t.is(buildProviderOptions(provider, '', undefined), undefined);
});

test('OpenRouter merges generic and OpenRouter extraBody before typed options', t => {
	const provider = withOpenRouter(
		{
			service_tier: 'flex',
			extraBody: {
				shared: 'openrouter',
				service_tier: 'priority',
				model: 'wrong-model',
				messages: [],
				tools: [],
				stream: false,
			},
		},
		{
			extraBody: {
				shared: 'generic',
				top_k: 20,
			},
		},
	);
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {
		openrouter: {shared: 'openrouter', top_k: 20, service_tier: 'flex'},
	});
});

test('OpenRouter extraBody alone is enough to emit providerOptions', t => {
	const provider = withOpenRouter({
		extraBody: {experimental_flag: true},
	});
	const result = buildProviderOptions(provider, '', undefined);
	t.deepEqual(result, {openrouter: {experimental_flag: true}});
});

test('isPromptCachingEnabled is on by default for the anthropic SDK', t => {
	t.true(
		isPromptCachingEnabled(makeProvider({sdkProvider: 'anthropic'})),
	);
});

test('isPromptCachingEnabled honours an explicit opt-out', t => {
	t.false(
		isPromptCachingEnabled(
			makeProvider({sdkProvider: 'anthropic', promptCaching: false}),
		),
	);
});

test('isPromptCachingEnabled honours an explicit opt-in', t => {
	t.true(
		isPromptCachingEnabled(
			makeProvider({sdkProvider: 'anthropic', promptCaching: true}),
		),
	);
});

test('isPromptCachingEnabled is off for every non-anthropic SDK', t => {
	t.false(isPromptCachingEnabled(makeProvider()));
	t.false(
		isPromptCachingEnabled(makeProvider({sdkProvider: 'openai-compatible'})),
	);
	t.false(isPromptCachingEnabled(makeProvider({sdkProvider: 'google'})));
	t.false(isPromptCachingEnabled(makeProvider({sdkProvider: 'chatgpt-codex'})));
	t.false(isPromptCachingEnabled(makeProvider({sdkProvider: 'github-copilot'})));
});

test('isPromptCachingEnabled stays off for non-anthropic providers that opt in', t => {
	t.false(
		isPromptCachingEnabled(
			makeProvider({sdkProvider: 'openai-compatible', promptCaching: true}),
		),
	);
});

test('anthropic maps reasoningEffort to effort', t => {
	const result = buildProviderOptions(
		makeProvider({name: 'Anthropic', sdkProvider: 'anthropic'}),
		'sys',
		{reasoningEffort: 'high'},
	);
	t.deepEqual(result, {anthropic: {effort: 'high'}});
});

test('anthropic sends nothing without a chosen effort', t => {
	const result = buildProviderOptions(
		makeProvider({name: 'Anthropic', sdkProvider: 'anthropic'}),
		'sys',
		undefined,
	);
	t.is(result, undefined);
});

test('google maps reasoningEffort to thinkingLevel on Gemini 3', t => {
	const result = buildProviderOptions(
		makeProvider({name: 'Gemini', sdkProvider: 'google'}),
		'sys',
		{reasoningEffort: 'low'},
		'gemini-3-pro-preview',
	);
	t.deepEqual(result, {google: {thinkingConfig: {thinkingLevel: 'low'}}});
});

test('google maps reasoningEffort to a thinking budget on older Gemini models', t => {
	const result = buildProviderOptions(
		makeProvider({name: 'Gemini', sdkProvider: 'google'}),
		'sys',
		{reasoningEffort: 'high'},
		'gemini-2.5-flash',
	);
	t.deepEqual(result, {google: {thinkingConfig: {thinkingBudget: 24576}}});
});

test('github-copilot maps reasoningEffort under the openai key', t => {
	const result = buildProviderOptions(
		makeProvider({name: 'Copilot', sdkProvider: 'github-copilot'}),
		'sys',
		{reasoningEffort: 'medium'},
	);
	t.deepEqual(result, {openai: {reasoningEffort: 'medium'}});
});

test('openai-compatible sends reasoningEffort beside extraBody', t => {
	const result = buildProviderOptions(
		makeProvider({name: 'vLLM', extraBody: {top_k: 20}}),
		'sys',
		{reasoningEffort: 'low'},
	);
	t.deepEqual(result, {vLLM: {top_k: 20, reasoningEffort: 'low'}});
});

test('sends structured output schema as response_format for openai-compatible providers', t => {
	const schema = {type: 'object', oneOf: []};
	const result = buildProviderOptions(
		makeProvider({name: 'Ollama'}),
		'',
		undefined,
		undefined,
		schema,
	);

	t.deepEqual(result, {
		Ollama: {
			response_format: {
				type: 'json_schema',
				json_schema: {name: 'nanocoder_tool_call', schema},
			},
		},
	});
});

test('structured output response_format overrides an extraBody copy', t => {
	const schema = {type: 'object', oneOf: []};
	const result = buildProviderOptions(
		makeProvider({
			name: 'llama-cpp',
			extraBody: {response_format: {type: 'json_object'}},
		}),
		'',
		undefined,
		undefined,
		schema,
	);

	t.deepEqual(result, {
		'llama-cpp': {
			response_format: {
				type: 'json_schema',
				json_schema: {name: 'nanocoder_tool_call', schema},
			},
		},
	});
});

test('forwardsRequestBodyExtras is on only for openai-compatible SDKs', t => {
	t.true(forwardsRequestBodyExtras(makeProvider()));
	t.true(
		forwardsRequestBodyExtras(makeProvider({sdkProvider: 'openai-compatible'})),
	);
	t.false(forwardsRequestBodyExtras(makeProvider({sdkProvider: 'anthropic'})));
	t.false(forwardsRequestBodyExtras(makeProvider({sdkProvider: 'google'})));
	t.false(
		forwardsRequestBodyExtras(makeProvider({sdkProvider: 'chatgpt-codex'})),
	);
	t.false(
		forwardsRequestBodyExtras(makeProvider({sdkProvider: 'github-copilot'})),
	);
});

test('topK reaches OpenAI-compatible providers as top_k', t => {
	const local = makeProvider({name: 'llama-cpp', extraBody: {top_k: 5, seed: 1}});
	t.deepEqual(buildProviderOptions(local, '', {topK: 40}), {
		'llama-cpp': {top_k: 40, seed: 1},
	});
	t.deepEqual(buildProviderOptions(local, '', undefined), {
		'llama-cpp': {top_k: 5, seed: 1},
	});
	t.deepEqual(buildProviderOptions(makeProvider(), '', {topK: 40}), {
		openrouter: {top_k: 40},
	});
	t.is(
		buildProviderOptions(makeProvider({sdkProvider: 'anthropic'}), '', {
			topK: 40,
		}),
		undefined,
	);
});
