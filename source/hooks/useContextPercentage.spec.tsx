import test from 'ava';
import {Text} from 'ink';
import {render} from 'ink-testing-library';
import React from 'react';
import {
	resetSessionContextLimit,
	setSessionContextLimit,
} from '@/models/index';
import type {AIProviderConfig} from '@/types/config';
import type {Tokenizer} from '@/types/tokenization';
import {useContextPercentage} from './useContextPercentage';

console.log('\nuseContextPercentage.spec.tsx');

const providerConfig = {
	name: 'Local',
	type: 'openai-compatible',
	models: ['probe-model'],
	contextWindow: 100_000,
	config: {baseURL: 'http://127.0.0.1:1'},
} as unknown as AIProviderConfig;

const tokenizer = {
	encode: (text: string) => Math.ceil(text.length / 4),
	countTokens: () => 0,
	getName: () => 'probe',
} as unknown as Tokenizer;

const limits: Array<number | null> = [];

function Probe({tick}: {tick: number}) {
	const [contextLimit, setContextLimit] = React.useState<number | null>(null);
	useContextPercentage({
		currentModel: 'probe-model',
		currentProvider: 'Local',
		currentProviderConfig: providerConfig,
		messages: [],
		tokenizer,
		getMessageTokens: () => 0,
		toolManager: null,
		streamingTokenCount: 0,
		contextLimit,
		lastApiUsage: null,
		setContextPercentUsed: () => {},
		setContextLimit: limit => {
			limits.push(limit);
			setContextLimit(limit);
		},
		setContextSource: () => {},
	});
	return React.createElement(Text, null, `${tick}:${contextLimit ?? 'none'}`);
}

async function waitFor(read: () => string | undefined, expected: string) {
	const deadline = Date.now() + 3000;
	while (read() !== expected && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 25));
	}
}

test.afterEach.always(() => {
	resetSessionContextLimit();
});

test('a session context limit set mid-session re-resolves the limit on the next render', async t => {
	const {lastFrame, rerender, unmount} = render(
		React.createElement(Probe, {tick: 0}),
	);
	await waitFor(lastFrame, '0:100000');
	t.is(lastFrame(), '0:100000');

	setSessionContextLimit(8192, {provider: 'Local', model: 'probe-model'});
	rerender(React.createElement(Probe, {tick: 1}));
	await waitFor(lastFrame, '1:8192');
	t.is(lastFrame(), '1:8192');

	resetSessionContextLimit();
	rerender(React.createElement(Probe, {tick: 2}));
	await waitFor(lastFrame, '2:100000');
	t.is(lastFrame(), '2:100000');
	unmount();
});
