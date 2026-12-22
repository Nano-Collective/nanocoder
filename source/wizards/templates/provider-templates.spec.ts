import test from 'ava';
import {PROVIDER_TEMPLATES} from './provider-templates.js';

test('ollama template: single model', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'ollama');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'ollama',
		baseUrl: 'http://localhost:11434/v1',
		model: 'llama2',
	});

	t.deepEqual(config.models, ['llama2']);
});

test('ollama template: multiple comma-separated models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'ollama');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'ollama',
		baseUrl: 'http://localhost:11434/v1',
		model: 'llama2, codellama, mistral',
	});

	t.deepEqual(config.models, ['llama2', 'codellama', 'mistral']);
});

test('ollama template: handles extra whitespace', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'ollama');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'ollama',
		baseUrl: 'http://localhost:11434/v1',
		model: '  llama2  ,  codellama  ,  mistral  ',
	});

	t.deepEqual(config.models, ['llama2', 'codellama', 'mistral']);
});

test('ollama template: filters empty strings', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'ollama');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'ollama',
		baseUrl: 'http://localhost:11434/v1',
		model: 'llama2,,codellama,',
	});

	t.deepEqual(config.models, ['llama2', 'codellama']);
});

test('mlx-server template: single model', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'mlx-server');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'mlx-server',
		baseUrl: 'http://localhost:8080/v1',
		model: 'mlx-community/Qwen2.5-Coder-32B-Instruct-4bit',
	});

	t.deepEqual(config.models, [
		'mlx-community/Qwen2.5-Coder-32B-Instruct-4bit',
	]);
	t.is(config.name, 'mlx-server');
	t.is(config.baseUrl, 'http://localhost:8080/v1');
});

test('mlx-server template: multiple comma-separated models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'mlx-server');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'mlx-server',
		baseUrl: 'http://localhost:8080/v1',
		model: 'mlx-community/Qwen2.5-Coder-32B-Instruct-4bit, mlx-community/Llama-3.3-70B-Instruct-4bit',
	});

	t.deepEqual(config.models, [
		'mlx-community/Qwen2.5-Coder-32B-Instruct-4bit',
		'mlx-community/Llama-3.3-70B-Instruct-4bit',
	]);
});

test('mlx-server template: uses default name when empty', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'mlx-server');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: '',
		baseUrl: 'http://localhost:8080/v1',
		model: 'some-model',
	});

	t.is(config.name, 'MLX Server');
});

test('mlx-server template: uses default baseUrl when empty', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'mlx-server');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'mlx-server',
		baseUrl: '',
		model: 'some-model',
	});

	t.is(config.baseUrl, 'http://localhost:8080/v1');
});

test('rapid-mlx template: is present with expected fields and defaults', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'rapid-mlx');
	t.truthy(template);
	t.is(template!.name, 'Rapid-MLX');

	const providerNameField = template!.fields.find(
		f => f.name === 'providerName',
	);
	const baseUrlField = template!.fields.find(f => f.name === 'baseUrl');
	const modelField = template!.fields.find(f => f.name === 'model');
	const apiKeyField = template!.fields.find(f => f.name === 'apiKey');

	t.is(providerNameField?.default, 'Rapid-MLX');
	t.true(providerNameField?.required);
	t.is(baseUrlField?.default, 'http://localhost:8000/v1');
	t.is(baseUrlField?.validator?.('http://localhost:8000/v1'), undefined);
	t.truthy(baseUrlField?.validator?.('not-a-url'));
	t.true(modelField?.required);
	t.is(modelField?.default, '');
	t.is(apiKeyField, undefined);
});

test('rapid-mlx template: builds config with default and custom baseUrl and no apiKey', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'rapid-mlx');
	t.truthy(template);

	const defaultConfig = template!.buildConfig({
		providerName: '',
		baseUrl: '',
		model: 'mlx-community/Qwen3.5-4B-MLX-4bit',
	});

	t.deepEqual(defaultConfig, {
		name: 'Rapid-MLX',
		baseUrl: 'http://localhost:8000/v1',
		models: ['mlx-community/Qwen3.5-4B-MLX-4bit'],
	});
	t.is(defaultConfig.apiKey, undefined);
	t.false('apiKey' in defaultConfig);

	const customConfig = template!.buildConfig({
		providerName: 'Rapid-MLX Local',
		baseUrl: 'http://127.0.0.1:9000/v1',
		model: 'qwen3.5-4b-4bit',
	});

	t.deepEqual(customConfig, {
		name: 'Rapid-MLX Local',
		baseUrl: 'http://127.0.0.1:9000/v1',
		models: ['qwen3.5-4b-4bit'],
	});
	t.is(customConfig.apiKey, undefined);
});

test('rapid-mlx template: parses comma-separated models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'rapid-mlx');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'Rapid-MLX',
		baseUrl: 'http://localhost:8000/v1',
		model: 'mlx-community/Qwen3.5-4B-MLX-4bit,  qwen3.5-4b-4bit , ',
	});

	t.deepEqual(config.models, [
		'mlx-community/Qwen3.5-4B-MLX-4bit',
		'qwen3.5-4b-4bit',
	]);
	t.is(config.apiKey, undefined);
});

test('custom template: says the API key is optional only for local servers', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'custom');
	const apiKey = template?.fields.find(field => field.name === 'apiKey');
	t.regex(apiKey?.prompt ?? '', /optional for local servers/i);
});

test('custom template: single model', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'custom');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'custom-provider',
		baseUrl: 'http://localhost:8000/v1',
		model: 'my-model',
	});

	t.deepEqual(config.models, ['my-model']);
});

test('custom template: multiple comma-separated models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'custom');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'custom-provider',
		baseUrl: 'http://localhost:8000/v1',
		model: 'model1, model2, model3',
	});

	t.deepEqual(config.models, ['model1', 'model2', 'model3']);
});

test('openrouter template: single model', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'OpenRouter',
		apiKey: 'test-key',
		model: 'z-ai/glm-4.7',
	});

	t.deepEqual(config.models, ['z-ai/glm-4.7']);
});

test('openrouter template: multiple comma-separated models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'OpenRouter',
		apiKey: 'test-key',
		model: 'z-ai/glm-4.7, anthropic/claude-3-opus, openai/gpt-4',
	});

	t.deepEqual(config.models, [
		'z-ai/glm-4.7',
		'anthropic/claude-3-opus',
		'openai/gpt-4',
	]);
});

test('openrouter template: no openrouter block when optional fields are blank', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	const config = template!.buildConfig({
		providerName: 'OpenRouter',
		apiKey: 'test-key',
		model: 'z-ai/glm-4.7',
		serviceTier: '',
		reasoningEffort: '',
		sortBy: '',
	});
	t.is(config.openrouter, undefined);
});

test('openrouter template: populates openrouter block from optional fields', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	const config = template!.buildConfig({
		providerName: 'OpenRouter',
		apiKey: 'test-key',
		model: 'z-ai/glm-4.7',
		serviceTier: 'flex',
		reasoningEffort: 'high',
		sortBy: 'price',
	});
	t.deepEqual(config.openrouter, {
		service_tier: 'flex',
		reasoning: {effort: 'high'},
		provider: {sort: 'price'},
	});
});

test('openrouter template: boolean fields are typed and accepted as "true"/"false"', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	const allowFallbacks = template!.fields.find(f => f.name === 'allowFallbacks');
	const zdr = template!.fields.find(f => f.name === 'zdr');

	t.is(allowFallbacks?.type, 'boolean');
	t.is(zdr?.type, 'boolean');

	const config = template!.buildConfig({
		providerName: 'OpenRouter',
		apiKey: 'k',
		model: 'x/y',
		allowFallbacks: 'true',
		zdr: 'false',
	});
	t.deepEqual(config.openrouter, {
		provider: {allow_fallbacks: true, zdr: false},
	});
});

test('openrouter template: boolean fields skipped (blank) emit no entry', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	const config = template!.buildConfig({
		providerName: 'OpenRouter',
		apiKey: 'k',
		model: 'x/y',
		allowFallbacks: '',
		zdr: '',
	});
	t.is(config.openrouter, undefined);
});

test('openrouter template: array fields parse comma-separated input', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	const providerOrder = template!.fields.find(f => f.name === 'providerOrder');
	const fallbackModels = template!.fields.find(
		f => f.name === 'fallbackModels',
	);

	t.is(providerOrder?.type, 'array');
	t.is(fallbackModels?.type, 'array');

	const config = template!.buildConfig({
		providerName: 'OpenRouter',
		apiKey: 'k',
		model: 'x/y',
		providerOrder: 'Anthropic, OpenAI ,  ',
		fallbackModels: 'openai/gpt-4o, anthropic/claude-3.5-sonnet',
	});
	t.deepEqual(config.openrouter, {
		provider: {order: ['Anthropic', 'OpenAI']},
		models: ['openai/gpt-4o', 'anthropic/claude-3.5-sonnet'],
	});
});

test('openrouter template: array fields with only whitespace produce no entry', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	const config = template!.buildConfig({
		providerName: 'OpenRouter',
		apiKey: 'k',
		model: 'x/y',
		providerOrder: ' , , ',
		fallbackModels: '',
	});
	t.is(config.openrouter, undefined);
});

test('openrouter template: combines string, boolean, and array answers into a single block', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	const config = template!.buildConfig({
		providerName: 'OpenRouter',
		apiKey: 'k',
		model: 'x/y',
		serviceTier: 'flex',
		reasoningEffort: 'high',
		sortBy: 'price',
		providerOrder: 'Anthropic, OpenAI',
		allowFallbacks: 'true',
		zdr: 'true',
		fallbackModels: 'openai/gpt-4o',
	});
	t.deepEqual(config.openrouter, {
		provider: {
			sort: 'price',
			allow_fallbacks: true,
			zdr: true,
			order: ['Anthropic', 'OpenAI'],
		},
		reasoning: {effort: 'high'},
		service_tier: 'flex',
		models: ['openai/gpt-4o'],
	});
});

test('openrouter template: validators reject invalid optional inputs', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openrouter');
	const tier = template!.fields.find(f => f.name === 'serviceTier');
	const effort = template!.fields.find(f => f.name === 'reasoningEffort');
	const sort = template!.fields.find(f => f.name === 'sortBy');

	t.is(tier?.validator?.(''), undefined);
	t.is(tier?.validator?.('flex'), undefined);
	t.regex(tier?.validator?.('auto') ?? '', /Service tier/);

	t.is(effort?.validator?.('xhigh'), undefined);
	t.regex(effort?.validator?.('extreme') ?? '', /Reasoning effort/);

	t.is(sort?.validator?.('throughput'), undefined);
	t.regex(sort?.validator?.('cheapest') ?? '', /Sort must be one of/);
});

test('openai template: preserves organizationId', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openai');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'openai',
		apiKey: 'test-key',
		model: 'gpt-5-codex',
		organizationId: 'org-123',
	});

	t.is(config.organizationId, 'org-123');
	t.deepEqual(config.models, ['gpt-5-codex']);
});

test('openai template: handles multiple models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'openai');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'openai',
		apiKey: 'test-key',
		model: 'gpt-5-codex, gpt-4-turbo, gpt-4',
	});

	t.deepEqual(config.models, ['gpt-5-codex', 'gpt-4-turbo', 'gpt-4']);
});

test('custom template: writes requestTimeout, the key the client reads', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'custom');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'custom-provider',
		baseUrl: 'http://localhost:8000/v1',
		model: 'my-model',
		requestTimeout: '60000',
	});

	t.is(config.requestTimeout, 60000);
	t.is(config.timeout, undefined);
});

test('chatgpt-codex template: default provider name matches the login default', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'chatgpt-codex');
	t.truthy(template);
	const field = template!.fields.find(f => f.name === 'providerName');
	t.is(field?.default, 'ChatGPT');
	const config = template!.buildConfig({model: 'gpt-5.3-codex'});
	t.is(config.name, 'ChatGPT');
});

test('gemini template: sets sdkProvider to google', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'gemini');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'Gemini',
		apiKey: 'test-key',
		model: 'gemini-2.5-flash',
	});

	t.is(config.sdkProvider, 'google');
	t.is(config.name, 'Gemini');
	t.deepEqual(config.models, ['gemini-2.5-flash']);
});

test('gemini template: handles multiple models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'gemini');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'Gemini',
		apiKey: 'test-key',
		model: 'gemini-3-flash-preview, gemini-3-pro-preview',
	});

	t.is(config.sdkProvider, 'google');
	t.deepEqual(config.models, ['gemini-3-flash-preview', 'gemini-3-pro-preview']);
});

test('gemini template: uses default provider name', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'gemini');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: '',
		apiKey: 'test-key',
		model: 'gemini-2.5-flash',
	});

	t.is(config.name, 'Google Gemini');
});

test('gemini template: includes baseUrl for documentation', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'gemini');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'Gemini',
		apiKey: 'test-key',
		model: 'gemini-2.5-flash',
	});

	t.is(config.baseUrl, 'https://generativelanguage.googleapis.com/v1beta');
});

test('github-copilot template: sets sdkProvider and defaults', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'github-copilot');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: '',
		model: 'gpt-4.1, gpt-5.3-codex, claude-sonnet-4.6',
	});

	t.is(config.name, 'GitHub Copilot');
	t.is(config.sdkProvider, 'github-copilot');
	t.is(config.baseUrl, 'https://api.githubcopilot.com');
	t.deepEqual(config.models, ['gpt-4.1', 'gpt-5.3-codex', 'claude-sonnet-4.6']);
});

test('atlas-cloud template: sets baseUrl and parses models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'atlas-cloud');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'Atlas Cloud',
		apiKey: 'test-key',
		model: 'deepseek-v3, qwen-coder',
	});

	t.is(config.name, 'Atlas Cloud');
	t.is(config.baseUrl, 'https://api.atlascloud.ai/v1');
	t.is(config.apiKey, 'test-key');
	t.is(config.sdkProvider, undefined);
	t.deepEqual(config.models, ['deepseek-v3', 'qwen-coder']);
});

test('atlas-cloud template: uses default provider name when empty', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'atlas-cloud');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: '',
		apiKey: 'test-key',
		model: 'deepseek-v3',
	});

	t.is(config.name, 'Atlas Cloud');
});

test('gmi-cloud template: builds an OpenAI-compatible provider config', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'gmi-cloud');
	t.is(template?.name, 'GMI Cloud');

	t.deepEqual(
		template!.buildConfig({
			providerName: '',
			apiKey: 'test-key',
			model: 'vendor/chat-model, another-vendor/another-model',
		}),
		{
			name: 'GMI Cloud',
			baseUrl: 'https://api.gmi-serving.com/v1',
			apiKey: 'test-key',
			models: ['vendor/chat-model', 'another-vendor/another-model'],
		},
	);
});

test('gmi-cloud template: requires a masked API key and has no model default', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'gmi-cloud');
	const keyField = template?.fields.find(field => field.name === 'apiKey');
	const modelField = template?.fields.find(field => field.name === 'model');

	t.true(keyField?.required);
	t.true(keyField?.sensitive);
	t.is(keyField?.default, undefined);
	t.true(modelField?.required);
	t.is(modelField?.default, '');
});

test('popnow template: sets baseUrl and parses models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'popnow');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'PopNow',
		apiKey: 'test-key',
		model: 'deepseek/v4-flash/chat, moonshot/kimi-k3/chat',
	});

	t.is(config.name, 'PopNow');
	t.is(config.baseUrl, 'https://api.popnow.ai/v1');
	t.is(config.apiKey, 'test-key');
	t.deepEqual(config.models, [
		'deepseek/v4-flash/chat',
		'moonshot/kimi-k3/chat',
	]);
});

test('popnow template: uses default provider name and model default', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'popnow');
	t.truthy(template);

	const modelField = template!.fields.find(f => f.name === 'model');
	t.is(modelField?.default, 'deepseek/v4.1-flash/chat');

	const config = template!.buildConfig({
		providerName: '',
		apiKey: 'test-key',
		model: 'deepseek/v4-flash/chat',
	});

	t.is(config.name, 'PopNow');
});

test('runcrate template: sets baseUrl, default model, and parses models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'runcrate');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'Runcrate',
		apiKey: 'test-key',
		model: 'deepseek-ai/DeepSeek-V4.1-Flash, zai-org/GLM-5.3',
	});

	t.is(config.name, 'Runcrate');
	t.is(config.baseUrl, 'https://api.runcrate.ai/v1');
	t.is(config.apiKey, 'test-key');
	t.is(config.sdkProvider, undefined);
	t.deepEqual(config.models, [
		'deepseek-ai/DeepSeek-V4.1-Flash',
		'zai-org/GLM-5.3',
	]);
});

test('runcrate template: uses default provider name and model default', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'runcrate');
	t.truthy(template);

	const modelField = template!.fields.find(f => f.name === 'model');
	t.is(modelField?.default, 'deepseek-ai/DeepSeek-V4.1-Flash-1214');

	const config = template!.buildConfig({
		providerName: '',
		apiKey: 'test-key',
		model: 'deepseek-ai/DeepSeek-V4.1-Flash',
	});

	t.is(config.name, 'Runcrate');
});

// ============================================================================
// Tests for template ID vs sdkProvider collision prevention
// Providers that use sdkProvider: 'anthropic' (like MiniMax, Kimi) must not
// be confused with the Anthropic Claude template during edit lookups.
// ============================================================================

test('cloudgpu template: uses fixed endpoint and parses model IDs', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'cloudgpu');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'CloudGPU',
		apiKey: 'test-key',
		model: 'kimi-k3, glm-5.2',
	});

	t.is(config.baseUrl, 'https://cloudgpu.app/v1');
	t.is(config.apiKey, 'test-key');
	t.is(config.sdkProvider, undefined);
	t.deepEqual(config.models, ['kimi-k3', 'glm-5.2']);
});

test('cloudgpu template: uses default provider name and model', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'cloudgpu');
	t.truthy(template);

	const modelField = template!.fields.find(f => f.name === 'model');
	t.is(modelField?.default, 'kimi-k3,deepseek-v4.1-flash');
	const apiKeyField = template!.fields.find(f => f.name === 'apiKey');
	t.is(apiKeyField?.prompt, 'API Key (from cloudgpu.app/api/console)');
	t.is(
		template!.buildConfig({
			providerName: '',
			apiKey: 'test-key',
			model: 'kimi-k3',
		}).name,
		'CloudGPU',
	);
});

test('sidehop template: uses fixed endpoint and parses model IDs', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'sidehop');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'Sidehop',
		apiKey: 'test-key',
		model: 'deepseek-v4.1-flash, kimi-k3.1-pro',
	});

	t.is(config.baseUrl, 'https://api.sidehop.com/v1');
	t.is(config.apiKey, 'test-key');
	t.is(config.sdkProvider, undefined);
	t.deepEqual(config.models, ['deepseek-v4.1-flash', 'kimi-k3.1-pro']);
});

test('sidehop template: uses default provider name and model', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'sidehop');
	t.truthy(template);

	const modelField = template!.fields.find(f => f.name === 'model');
	t.is(modelField?.default, 'deepseek-v4.1-flash');
	const apiKeyField = template!.fields.find(f => f.name === 'apiKey');
	t.is(apiKeyField?.prompt, 'API Key (from sidehop.com/dashboard)');
	t.is(
		template!.buildConfig({
			providerName: '',
			apiKey: 'test-key',
			model: 'deepseek-v4.1-flash',
		}).name,
		'Sidehop',
	);
});

test('together template: sets baseUrl and parses models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'together');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'Together AI',
		apiKey: 'test-key',
		model: 'deepseek-ai/DeepSeek-V3, meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8',
	});

	t.is(config.name, 'Together AI');
	t.is(config.baseUrl, 'https://api.together.ai/v1');
	t.is(config.apiKey, 'test-key');
	t.is(config.sdkProvider, undefined);
	t.deepEqual(config.models, [
		'deepseek-ai/DeepSeek-V3',
		'meta-llama/Llama-4-Maverick-17B-128E-Instruct-FP8',
	]);
});

test('together template: uses default provider name when empty', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'together');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: '',
		apiKey: 'test-key',
		model: 'deepseek-ai/DeepSeek-V3',
	});

	t.is(config.name, 'Together AI');
});

test('together template: apiKey field is required and sensitive', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'together');
	t.truthy(template);

	const apiKeyField = template!.fields.find(f => f.name === 'apiKey');
	t.truthy(apiKeyField);
	t.is(apiKeyField?.required, true);
	t.is(apiKeyField?.sensitive, true);
});

test('requesty template: sets baseUrl, default model, and parses models', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'requesty');
	t.truthy(template);

	const config = template!.buildConfig({
		providerName: 'Requesty',
		apiKey: 'test-key',
		model: 'openai/gpt-4o-mini, anthropic/claude-3.5-sonnet',
	});

	t.is(config.name, 'Requesty');
	t.is(config.baseUrl, 'https://router.requesty.ai/v1');
	t.is(config.apiKey, 'test-key');
	t.is(config.sdkProvider, undefined);
	t.deepEqual(config.models, [
		'openai/gpt-4o-mini',
		'anthropic/claude-3.5-sonnet',
	]);
});

test('requesty template: uses default provider name and model default', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'requesty');
	t.truthy(template);

	const modelField = template!.fields.find(f => f.name === 'model');
	t.is(modelField?.default, 'openai/gpt-6.2-sol');

	const config = template!.buildConfig({
		providerName: '',
		apiKey: 'test-key',
		model: 'openai/gpt-4o-mini',
	});

	t.is(config.name, 'Requesty');
});

// ============================================================================
// Tests for template ID vs sdkProvider collision prevention
// Providers that use sdkProvider: 'anthropic' (like MiniMax, Kimi) must not
// be confused with the Anthropic Claude template during edit lookups.
// ============================================================================

test('minimax-coding template: sets sdkProvider to anthropic with minimax baseUrl', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'minimax-coding');
	t.truthy(template);

	const modelField = template!.fields.find(f => f.name === 'model');
	t.is(modelField?.default, 'MiniMax-M4,MiniMax-M3.1-Flash');

	const config = template!.buildConfig({
		apiKey: 'test-key',
		model: 'MiniMax-M3',
		providerName: '',
	});

	t.is(config.sdkProvider, 'anthropic');
	t.is(config.baseUrl, 'https://api.minimax.io/anthropic/v1');
	t.is(config.name, 'MiniMax Coding');
	t.deepEqual(config.models, ['MiniMax-M3']);
});

test('no template id matches an sdkProvider value used by a different template', t => {
	// This guards against the edit-lookup bug where matching by sdkProvider
	// would resolve to the wrong template (e.g. MiniMax -> Anthropic Claude)
	const sdkProviderValues = new Map<string, string[]>();

	for (const template of PROVIDER_TEMPLATES) {
		const config = template.buildConfig({
			providerName: 'test',
			baseUrl: 'http://test',
			apiKey: 'test',
			model: 'test',
		});

		if (config.sdkProvider) {
			if (!sdkProviderValues.has(config.sdkProvider)) {
				sdkProviderValues.set(config.sdkProvider, []);
			}
			sdkProviderValues.get(config.sdkProvider)!.push(template.id);
		}
	}

	// For each sdkProvider value used by multiple templates, verify
	// that at most one template has that value as its id
	for (const [sdkProvider, templateIds] of sdkProviderValues) {
		const matchingTemplates = templateIds.filter(id => id === sdkProvider);
		t.true(
			matchingTemplates.length <= 1,
			`sdkProvider '${sdkProvider}' matches multiple template ids: ${matchingTemplates.join(', ')}`,
		);
	}
});

test('anthropic, minimax, and kimi templates set expected sdkProvider values', t => {
	const anthropic = PROVIDER_TEMPLATES.find(t => t.id === 'anthropic');
	const minimax = PROVIDER_TEMPLATES.find(t => t.id === 'minimax-coding');
	const kimi = PROVIDER_TEMPLATES.find(t => t.id === 'kimi-code');

	t.truthy(anthropic);
	t.truthy(minimax);
	t.truthy(kimi);

	t.is(
		anthropic!.buildConfig({
			providerName: 'Anthropic Claude',
			apiKey: 'test-key',
			model: 'claude-sonnet-4-5-20250929',
		}).sdkProvider,
		'anthropic',
	);
	t.is(
		minimax!.buildConfig({
			providerName: 'MiniMax Coding',
			apiKey: 'test-key',
			model: 'MiniMax-M2.7',
		}).sdkProvider,
		'anthropic',
	);
	t.is(
		kimi!.buildConfig({
			providerName: 'Kimi Code',
			apiKey: 'test-key',
			model: 'kimi-for-coding',
		}).sdkProvider,
		'anthropic',
	);
});

test('thesean template: sets sdkProvider to anthropic with thesean baseUrl', t => {
	const template = PROVIDER_TEMPLATES.find(t => t.id === 'thesean');
	t.truthy(template);

	const modelField = template!.fields.find(f => f.name === 'model');
	t.is(modelField?.default, 'ship-like/claude-opus-5-5');

	const config = template!.buildConfig({
		apiKey: 'test-key',
		model: 'ship-like/claude-opus-4-8,ship-like/claude-sonnet-5',
		providerName: '',
	});

	t.is(config.sdkProvider, 'anthropic');
	t.is(config.baseUrl, 'https://api.thesean.ai');
	t.is(config.name, 'Thesean AI');
	t.deepEqual(config.models, [
		'ship-like/claude-opus-4-8',
		'ship-like/claude-sonnet-5',
	]);
});

test('major providers have correct default models', t => {
	const expectedDefaults: Record<string, string> = {
		'cloudgpu': 'kimi-k3,deepseek-v4.1-flash',
		'sidehop': 'deepseek-v4.1-flash',
		'popnow': 'deepseek/v4.1-flash/chat',
		'minimax-coding': 'MiniMax-M4,MiniMax-M3.1-Flash',
		'kimi-code': 'k3.1-pro,kimi-for-coding',
		'runcrate': 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
		'requesty': 'openai/gpt-6.2-sol',
		'ollama': 'qwen4',
		'gemini': 'gemini-4-hydrogen,gemini-4-neon',
		'openrouter': 'anthropic/claude-sonnet-5.5,openai/gpt-6.3-astra',
		'openai': 'gpt-6.2-sol,gpt-6.3-astra',
		'anthropic': 'claude-sonnet-5-5,claude-fable-5-2',
		'mistral': 'mistral-5-flash',
		'z-ai': 'glm-5.4',
		'z-ai-coding': 'glm-5.4',
		'github-models': 'openai/gpt-5.6-sol',
		'chatgpt-codex': 'gpt-6.2-sol',
		'github-copilot': 'gpt-6.2-sol,gpt-6.3-astra',
		'poe': 'claude-sonnet-5.5,qwen4-max',
		'atlas-cloud': 'openai/gpt-6.2-sol',
		'together': 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
	};

	for (const [providerId, expectedModel] of Object.entries(expectedDefaults)) {
		const template = PROVIDER_TEMPLATES.find(t => t.id === providerId);
		t.truthy(template, `Template ${providerId} should exist`);
		const modelField = template!.fields.find(f => f.name === 'model');
		t.truthy(modelField, `Template ${providerId} should have a model field`);
		t.is(
			modelField!.default,
			expectedModel,
			`Template ${providerId} default model should be ${expectedModel}`,
		);
		const config = template!.buildConfig({model: modelField!.default!});
		t.deepEqual(config.models, expectedModel.split(','), providerId);
		t.is(new Set(config.models).size, config.models.length);
	}
});
