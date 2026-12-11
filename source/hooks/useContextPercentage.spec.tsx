import {createServer, type Server} from 'node:http';
import test from 'ava';
import {Text} from 'ink';
import {render} from 'ink-testing-library';
import React, {useState} from 'react';
import {resetServerContextProbeCache} from '@/models/server-context-probe';
import type {AIProviderConfig} from '@/types/config';
import type {ApiUsageSnapshot, ContextSource, Message} from '@/types/core';
import type {Tokenizer} from '@/types/tokenization';
import {useContextPercentage} from './useContextPercentage';

console.log('\nuseContextPercentage.spec.tsx');

// The hook is driven through the real resolver against an Ollama-like server
// that only reports the window it serves once the model is loaded, which is
// the situation the post-response refresh exists for.

const tokenizer: Tokenizer = {
	encode: text => text.length,
	countTokens: () => 1,
	getName: () => 'stub',
};

const messages: Message[] = [{role: 'user', content: 'hi'}];

interface ServerState {
	loaded: Set<string>;
	psCalls: number;
}

function startServer(): Promise<{server: Server; port: number; state: ServerState}> {
	const state: ServerState = {loaded: new Set(), psCalls: 0};
	const server = createServer((req, res) => {
		req.resume();
		req.on('end', () => {
			res.writeHead(200, {'Content-Type': 'application/json'});
			if (req.url === '/api/show') {
				res.end(JSON.stringify({parameters: 'stop "x"'}));
			} else if (req.url === '/api/ps') {
				state.psCalls += 1;
				res.end(
					JSON.stringify({
						models: [...state.loaded].map(name => ({
							name,
							model: name,
							context_length: 4000,
						})),
					}),
				);
			} else {
				res.end('{}');
			}
		});
	});
	return new Promise(resolve => {
		server.listen(0, '127.0.0.1', () => {
			const address = server.address();
			resolve({
				server,
				port: typeof address === 'object' && address ? address.port : 0,
				state,
			});
		});
	});
}

interface Props {
	model: string;
	config: AIProviderConfig;
	usage: ApiUsageSnapshot | null;
}

interface Published {
	limit: number | null;
	percent: number | null;
	source: ContextSource | null;
}

function Harness({
	props,
	published,
}: {
	props: Props;
	published: Published;
}) {
	const [limit, setLimit] = useState<number | null>(null);
	published.limit = limit;
	useContextPercentage({
		currentModel: props.model,
		currentProvider: props.config.name,
		currentProviderConfig: props.config,
		messages,
		tokenizer,
		getMessageTokens: () => 1,
		toolManager: null,
		streamingTokenCount: 0,
		contextLimit: limit,
		lastApiUsage: props.usage,
		setContextPercentUsed: value => {
			published.percent = value;
		},
		setContextLimit: setLimit,
		setContextSource: value => {
			published.source = value;
		},
	});
	return <Text>{String(limit)}</Text>;
}

function mount(props: Props) {
	const published: Published = {limit: null, percent: null, source: null};
	const view = render(<Harness props={props} published={published} />);
	return {
		published,
		update: (next: Props) =>
			view.rerender(<Harness props={next} published={published} />),
		unmount: view.unmount,
	};
}

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
	const start = Date.now();
	while (!check() && Date.now() - start < ms) {
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

const settle = () => new Promise(resolve => setTimeout(resolve, 150));

function ollama(port: number, extra: Partial<AIProviderConfig> = {}) {
	return {
		name: 'Ollama',
		type: 'openai-compatible',
		models: ['zz-ctx-a:1b', 'zz-ctx-b:1b'],
		config: {baseURL: `http://127.0.0.1:${port}/v1`, apiKey: 'x'},
		...extra,
	} as AIProviderConfig;
}

const usage = (atMessageCount = 1): ApiUsageSnapshot => ({
	inputTokens: 100,
	outputTokens: 100,
	atMessageCount,
});

test.beforeEach(() => {
	resetServerContextProbeCache();
});

test.afterEach.always(() => {
	resetServerContextProbeCache();
});

test.serial(
	'a catalogue-derived limit is re-resolved with a refresh after a response and the percentage follows',
	async t => {
		const {server, port, state} = await startServer();
		const config = ollama(port);
		const view = mount({model: 'zz-ctx-a:1b', config, usage: null});
		try {
			// Startup: the model is not loaded, so nothing is known yet.
			await waitFor(() => state.psCalls >= 1);
			await settle();
			t.is(view.published.limit, null);
			t.is(view.published.percent, null);

			// The first response loads the model and delivers usage.
			state.loaded.add('zz-ctx-a:1b');
			view.update({model: 'zz-ctx-a:1b', config, usage: usage()});
			await waitFor(() => view.published.limit === 4000);
			t.is(view.published.limit, 4000);
			await waitFor(() => view.published.percent !== null);
			t.is(view.published.percent, 5);
			t.is(view.published.source, 'api');

			// A successful probe settles the limit: further responses do not re-probe.
			const psCalls = state.psCalls;
			view.update({model: 'zz-ctx-a:1b', config, usage: usage()});
			await settle();
			t.is(state.psCalls, psCalls);
		} finally {
			view.unmount();
			server.close();
		}
	},
);

test.serial(
	'an explicitly configured limit is not re-resolved after a response',
	async t => {
		const {server, port, state} = await startServer();
		state.loaded.add('zz-ctx-a:1b');
		const config = ollama(port, {contextWindow: 2000});
		const view = mount({model: 'zz-ctx-a:1b', config, usage: null});
		try {
			await waitFor(() => view.published.limit === 2000);
			t.is(view.published.limit, 2000);

			view.update({model: 'zz-ctx-a:1b', config, usage: usage()});
			await waitFor(() => view.published.percent === 10);
			await settle();
			t.is(view.published.limit, 2000, 'the server value does not override it');
			t.is(view.published.percent, 10);
			t.is(state.psCalls, 0, 'the server was never asked');
		} finally {
			view.unmount();
			server.close();
		}
	},
);

test.serial(
	'a plain model switch does not run the refresh path for the usage snapshot it already handled',
	async t => {
		const {server, port, state} = await startServer();
		const config = ollama(port);
		const snapshot = usage();
		const view = mount({model: 'zz-ctx-a:1b', config, usage: snapshot});
		try {
			// A first response is already in, but the model was not loaded: a miss.
			await waitFor(() => state.psCalls >= 1);
			await settle();
			t.is(view.published.limit, null);

			// Visit another model (also a miss), then come back to the first one
			// once the server has loaded it. Resolving it again reuses the
			// remembered miss; only a refresh would see the window.
			view.update({model: 'zz-ctx-b:1b', config, usage: snapshot});
			await settle();
			state.loaded.add('zz-ctx-a:1b');
			const before = state.psCalls;
			view.update({model: 'zz-ctx-a:1b', config, usage: snapshot});
			await settle();
			t.is(view.published.limit, null, 'the switch triggered no refresh');
			t.is(state.psCalls, before, 'the remembered miss was reused');

			// A genuinely new response does refresh and finds the window.
			view.update({model: 'zz-ctx-a:1b', config, usage: usage()});
			await waitFor(() => view.published.limit === 4000);
			t.is(view.published.limit, 4000);
		} finally {
			view.unmount();
			server.close();
		}
	},
);

test.serial('clearing the model clears the published limit and percentage', async t => {
	const {server, port} = await startServer();
	const config = ollama(port, {contextWindow: 2000});
	const view = mount({model: 'zz-ctx-a:1b', config, usage: usage()});
	try {
		await waitFor(() => view.published.percent !== null);
		t.is(view.published.limit, 2000);
		view.update({model: '', config, usage: usage()});
		await waitFor(
			() => view.published.limit === null && view.published.percent === null,
		);
		t.is(view.published.limit, null);
		t.is(view.published.percent, null);
		t.is(view.published.source, null);
	} finally {
		view.unmount();
		server.close();
	}
});
