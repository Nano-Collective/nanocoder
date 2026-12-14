import test from 'ava';
import {
	autoCompactSessionOverrides,
	resetAutoCompactSession,
} from '@/conversation/compaction/auto-compact-session';
import {
	resetSessionContextLimit,
	setSessionContextLimit,
} from '@/models/index';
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
