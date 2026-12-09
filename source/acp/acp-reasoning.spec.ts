import test from 'ava';
import {
	REASONING_CONFIG_ID,
	buildReasoningOption,
	parseReasoningEffort,
} from './acp-reasoning';

test('a ChatGPT/Codex provider gets a thought_level select defaulting to medium', t => {
	const option = buildReasoningOption('chatgpt-codex', undefined);
	t.truthy(option);
	t.is(option?.id, REASONING_CONFIG_ID);
	t.is(option?.category, 'thought_level');
	t.is(option?.currentValue, 'medium');
	t.deepEqual(
		option?.options.map(o => o.value),
		['low', 'medium', 'high'],
	);
});

test('the option reports the level the session chose', t => {
	t.is(buildReasoningOption('chatgpt-codex', 'high')?.currentValue, 'high');
});

test('providers that ignore reasoning effort get no option', t => {
	t.is(buildReasoningOption('openai-compatible', undefined), undefined);
	t.is(buildReasoningOption(undefined, undefined), undefined);
	t.is(buildReasoningOption('anthropic', undefined), undefined);
});

test('parseReasoningEffort accepts only the offered levels', t => {
	t.is(parseReasoningEffort('low'), 'low');
	t.is(parseReasoningEffort('high'), 'high');
	t.is(parseReasoningEffort('extreme'), undefined);
	t.is(parseReasoningEffort(true), undefined);
	t.is(parseReasoningEffort(undefined), undefined);
});
