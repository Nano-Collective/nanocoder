import test from 'ava';
import {
	REASONING_CONFIG_ID,
	buildReasoningOption,
	parseReasoningChoice,
	reasoningApplies,
} from './acp-reasoning';

test('a ChatGPT/Codex provider gets a thought_level select defaulting to medium', t => {
	const option = buildReasoningOption('chatgpt-codex', undefined);
	t.is(option.id, REASONING_CONFIG_ID);
	t.is(option.category, 'thought_level');
	t.is(option.currentValue, 'medium');
	t.deepEqual(
		option.options.map(o => o.value),
		['low', 'medium', 'high'],
	);
});

test('other providers start on the provider default and offer the same levels', t => {
	for (const sdk of ['anthropic', 'google', 'github-copilot', undefined] as const) {
		const option = buildReasoningOption(sdk, undefined);
		t.is(option.currentValue, 'default');
		t.deepEqual(
			option.options.map(o => o.value),
			['default', 'low', 'medium', 'high'],
		);
	}
});

test('the option reports the level the session chose', t => {
	t.is(buildReasoningOption('chatgpt-codex', 'high').currentValue, 'high');
	t.is(buildReasoningOption('anthropic', 'low').currentValue, 'low');
});

test('the option applies to Codex, to a model models.dev says reasons, or when the provider opts in', t => {
	t.true(reasoningApplies({sdkProvider: 'chatgpt-codex', modelReasons: null}));
	t.true(reasoningApplies({sdkProvider: 'anthropic', modelReasons: true}));
	t.true(reasoningApplies({sdkProvider: undefined, modelReasons: true}));
	t.true(
		reasoningApplies({
			sdkProvider: 'openai-compatible',
			modelReasons: null,
			providerSwitch: true,
		}),
	);
});

test('the option is hidden for unknown or non-reasoning models and when the provider opts out', t => {
	t.false(reasoningApplies({sdkProvider: 'openai-compatible', modelReasons: null}));
	t.false(reasoningApplies({sdkProvider: 'anthropic', modelReasons: false}));
	t.false(
		reasoningApplies({
			sdkProvider: 'chatgpt-codex',
			modelReasons: true,
			providerSwitch: false,
		}),
	);
});

test('parseReasoningChoice accepts only what the option offers', t => {
	t.deepEqual(parseReasoningChoice('chatgpt-codex', 'high'), {effort: 'high'});
	t.deepEqual(parseReasoningChoice('anthropic', 'default'), {effort: undefined});
	t.is(parseReasoningChoice('chatgpt-codex', 'default'), undefined);
	t.is(parseReasoningChoice('anthropic', 'minimal'), undefined);
	t.is(parseReasoningChoice('anthropic', 'max'), undefined);
	t.is(parseReasoningChoice('anthropic', true), undefined);
});
