import test from 'ava';
import {
	autoCompactSessionOverrides,
	resetAutoCompactSession,
} from '@/conversation/compaction/auto-compact-session';
import {
	resetSessionContextLimit,
	setSessionContextLimit,
} from '@/models/index';
import {DEFAULT_AUTO_COMPACT_CONFIG, getAppConfig} from '@/config/index';
import type {CommandContext, Message} from '@/types/index';
import {compactCommand} from './compact.js';

console.log('\ncompact.spec.ts');

function history(): Message[] {
	const messages: Message[] = [];
	for (let i = 0; i < 8; i++) {
		messages.push({role: 'user', content: `question ${i} `.repeat(40)});
		messages.push({role: 'assistant', content: `answer ${i} `.repeat(40)});
	}
	return messages;
}

/** The slice of the dispatcher's context that `/compact` reads. */
function contextFor(argText: string) {
	const queued: unknown[] = [];
	let setMessagesCalls = 0;
	const context = {
		argText,
		messages: history(),
		setMessages: () => {
			setMessagesCalls++;
		},
		addToChatQueue: (element: unknown) => {
			queued.push(element);
		},
		provider: 'test',
		model: 'test-model',
		client: null,
		setIsToolExecuting: () => {},
	} as unknown as CommandContext;
	return {context, queued, setMessagesCalls: () => setMessagesCalls};
}

test.afterEach(() => {
	resetAutoCompactSession();
});

// #2427: each of these used to fall through to a real compaction.
for (const argText of [
	'--previw',
	'--dry-run',
	'help',
	'--threshold',
	'--strategy',
	'--mechanical --previw',
]) {
	test(`compact leaves the history alone and reports "${argText}"`, async t => {
		const {context, queued, setMessagesCalls} = contextFor(argText);
		t.is(await compactCommand.run(context), 'done-after-render');
		t.is(setMessagesCalls(), 0);
		t.is(queued.length, 1);
	});
}

test('compact --mechanical --preview still previews without changing the history', async t => {
	const {context, setMessagesCalls} = contextFor('--mechanical --preview');
	await compactCommand.run(context);
	t.is(setMessagesCalls(), 0);
});

test('compact --preview reports what clearing old tool results alone would save', async t => {
	const {context, queued, setMessagesCalls} = contextFor('--mechanical --preview');
	const messages: Message[] = [{role: 'user', content: 'go'}];
	for (let i = 0; i < 10; i++) {
		messages.push(
			{
				role: 'assistant',
				content: '',
				tool_calls: [
					{id: `c${i}`, function: {name: 'read_file', arguments: {path: `f${i}`}}},
				],
			},
			{role: 'tool', tool_call_id: `c${i}`, name: 'read_file', content: 'z'.repeat(1000)},
		);
	}
	(context as {messages: Message[]}).messages = messages;

	await compactCommand.run(context);

	t.is(setMessagesCalls(), 0);
	const preview = queued.at(-1) as {props: {message: string}};
	t.regex(preview.props.message, /Preview: Context would be compacted/);
	t.regex(
		preview.props.message,
		/Clearing 4 old tool results instead: [\d,]+ tokens → [\d,]+ tokens \(\d+% reduction\)/,
	);
});

test('compact --threshold <n> and --strategy <s> still set the session values', async t => {
	t.is(await compactCommand.run(contextFor('--threshold 80').context), 'done-after-render');
	t.is(
		await compactCommand.run(contextFor('--strategy mechanical').context),
		'done-after-render',
	);
	t.is(autoCompactSessionOverrides.threshold, 80);
	t.is(autoCompactSessionOverrides.strategy, 'mechanical');
});

test('compact keeps an earlier compaction summary byte-identical', async t => {
	setSessionContextLimit(100_000);
	t.teardown(() => resetSessionContextLimit());
	const earlier: Message = {
		role: 'user',
		content:
			'<conversation-summary>\nSUMMARY 0\n</conversation-summary>\n\n(The above is an automated summary of earlier conversation. Continue from the most recent message.)',
		compactionSummary: true,
	};
	let written: Message[] = [];
	const context = {
		argText: '--llm',
		messages: [earlier, ...history()],
		setMessages: (messages: Message[]) => {
			written = messages;
		},
		addToChatQueue: () => {},
		provider: 'test',
		model: 'test-model',
		client: {
			chat: async () => ({choices: [{message: {content: 'SUMMARY 1'}}]}),
			getProviderConfig: () => undefined,
		},
		setIsToolExecuting: () => {},
	} as unknown as CommandContext;

	await compactCommand.run(context);

	const summaries = written.filter(message => message.compactionSummary);
	t.is(summaries.length, 2);
	t.is(summaries[0]?.content, earlier.content);
	t.true(summaries[1]?.content.includes('SUMMARY 1'));
});

/** A `/compact` context with a client that records the summariser requests. */
function llmContextFor(argText: string) {
	const requests: Message[][] = [];
	const queued: unknown[] = [];
	let written: Message[] | null = null;
	const context = {
		argText,
		messages: history(),
		setMessages: (messages: Message[]) => {
			written = messages;
		},
		addToChatQueue: (element: unknown) => {
			queued.push(element);
		},
		provider: 'test',
		model: 'test-model',
		client: {
			chat: async (messages: Message[]) => {
				requests.push(messages);
				return {choices: [{message: {content: 'SUMMARY'}}]};
			},
			getProviderConfig: () => undefined,
		},
		setIsToolExecuting: () => {},
	} as unknown as CommandContext;
	return {context, requests, queued, written: () => written};
}

function summariserPrompt(requests: Message[][]): string {
	return requests[0]?.[0]?.content ?? '';
}

function queuedText(queued: unknown[]): string {
	return JSON.stringify(
		queued.map(element => (element as {props?: unknown}).props),
	);
}

test('compact sends free text to the summariser as focus', async t => {
	const {context, requests, written} = llmContextFor(
		'--llm keep the auth decisions',
	);
	t.is(await compactCommand.run(context), 'done-after-render');
	t.truthy(written());
	t.regex(
		summariserPrompt(requests),
		/<focus>\nkeep the auth decisions\n<\/focus>/,
	);
});

test('compact does not carry focus text into the next compaction', async t => {
	await compactCommand.run(
		llmContextFor('--llm keep the auth decisions').context,
	);
	const {context, requests} = llmContextFor('--llm');
	await compactCommand.run(context);
	t.false(summariserPrompt(requests).includes('<focus>'));
});

test('compact uses autoCompact.instructions when no focus text is given', async t => {
	const config = getAppConfig();
	const saved = config.autoCompact;
	config.autoCompact = {
		...(saved ?? DEFAULT_AUTO_COMPACT_CONFIG),
		instructions: 'keep failing test ids',
	};
	t.teardown(() => {
		config.autoCompact = saved;
	});

	const fromConfig = llmContextFor('--llm');
	await compactCommand.run(fromConfig.context);
	t.regex(summariserPrompt(fromConfig.requests), /keep failing test ids/);

	const inline = llmContextFor('--llm keep the auth decisions');
	await compactCommand.run(inline.context);
	const prompt = summariserPrompt(inline.requests);
	t.regex(prompt, /keep the auth decisions/);
	t.false(prompt.includes('keep failing test ids'));
});

test('compact --mechanical says the focus text was ignored', async t => {
	const {context, requests, queued} = llmContextFor(
		'--mechanical keep the auth decisions',
	);
	await compactCommand.run(context);
	t.is(requests.length, 0);
	t.regex(queuedText(queued), /Focus text ignored/);
});

test('compact still rejects a mistyped flag next to focus text', async t => {
	const {context, requests, queued, written} = llmContextFor(
		'--prevew keep the auth decisions',
	);
	t.is(await compactCommand.run(context), 'done-after-render');
	t.is(requests.length, 0);
	t.is(written(), null);
	t.regex(queuedText(queued), /Unknown argument \\"--prevew\\"/);
});

// A flag name without its dashes used to run a real compaction with the word
// as focus text. It must be rejected like a mistyped flag.
for (const argText of [
	'restore',
	'preview',
	'llm',
	'mechanical',
	'default',
	'conservative',
	'aggressive',
	'auto-on',
	'auto-off',
	'threshold 90',
	'strategy mechanical',
	'Preview the auth work',
	'--llm restore',
]) {
	test(`compact rejects the flag word in "${argText}"`, async t => {
		const {context, requests, queued, written} = llmContextFor(argText);
		t.is(await compactCommand.run(context), 'done-after-render');
		t.is(requests.length, 0);
		t.is(written(), null);
		t.is(queued.length, 1);
		t.regex(queuedText(queued), /Did you mean --/);
	});
}

test('compact help prints the usage without compacting', async t => {
	const {context, requests, queued, written} = llmContextFor('help');
	t.is(await compactCommand.run(context), 'done-after-render');
	t.is(requests.length, 0);
	t.is(written(), null);
	t.regex(queuedText(queued), /Usage: \/compact/);
});

test('compact keeps a flag word that is not the first focus word', async t => {
	const {context, requests, written} = llmContextFor(
		'--llm keep the preview tests',
	);
	t.is(await compactCommand.run(context), 'done-after-render');
	t.truthy(written());
	t.regex(
		summariserPrompt(requests),
		/<focus>\nkeep the preview tests\n<\/focus>/,
	);
});
