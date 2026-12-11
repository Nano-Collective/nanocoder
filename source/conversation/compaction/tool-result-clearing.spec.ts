import test from 'ava';
import type {Message} from '@/types/core';
import {
	CLEAR_KEEP_RECENT_TURNS,
	clearOldToolResults,
	isClearedToolResult,
} from './tool-result-clearing';

const BIG = 'x'.repeat(2000);

/** One model turn: an assistant call and its tool result. */
function toolTurn(
	id: string,
	name: string,
	args: Record<string, unknown>,
	content: string,
): Message[] {
	return [
		{
			role: 'assistant',
			content: '',
			tool_calls: [{id, function: {name, arguments: args}}],
		},
		{role: 'tool', tool_call_id: id, name, content},
	];
}

/** `count` turns of large read_file results, oldest first. */
function readTurns(count: number, prefix = 'r'): Message[] {
	const messages: Message[] = [];
	for (let i = 0; i < count; i++) {
		messages.push(
			...toolTurn(`${prefix}${i}`, 'read_file', {path: `src/${i}.ts`}, BIG),
		);
	}
	return messages;
}

test('clears bodies older than the recent window and keeps id and name', t => {
	const messages: Message[] = [
		{role: 'user', content: 'go'},
		...readTurns(CLEAR_KEEP_RECENT_TURNS + 2),
	];
	const {messages: result, cleared} = clearOldToolResults(messages);

	t.is(cleared.length, 2);
	t.is(result.length, messages.length);
	const first = result[2]!;
	t.is(first.role, 'tool');
	t.is(first.tool_call_id, 'r0');
	t.is(first.name, 'read_file');
	t.is(
		first.content,
		'[result cleared: read_file src/0.ts, 2000 chars; re-run to see it again]',
	);
	t.true(isClearedToolResult(first.content));
	// Everything inside the last N model turns is untouched.
	const recent = result.slice(-2 * CLEAR_KEEP_RECENT_TURNS);
	t.true(recent.every(m => m.role !== 'tool' || m.content === BIG));
	// Assistant calls and the user prompt are kept as they were.
	t.deepEqual(
		result.filter(m => m.role !== 'tool'),
		messages.filter(m => m.role !== 'tool'),
	);
});

test('does nothing while the history has no more than N model turns', t => {
	const messages = readTurns(CLEAR_KEEP_RECENT_TURNS);
	const result = clearOldToolResults(messages);
	t.is(result.messages, messages);
	t.is(result.cleared.length, 0);
});

test('never clears errors, ask_user answers, plan artifacts or short results', t => {
	const messages: Message[] = [
		...toolTurn('e', 'execute_bash', {command: 'make'}, `Error: ${BIG}`),
		...toolTurn('a', 'ask_user', {question: 'which?'}, `answer ${BIG}`),
		...toolTurn('p', 'write_plan', {}, `plan ${BIG}`),
		...toolTurn('t', 'write_tasks', {}, `tasks ${BIG}`),
		...toolTurn('s', 'string_replace', {path: 'a.ts'}, 'Successfully replaced'),
		...toolTurn('b', 'execute_bash', {command: 'ls -la'}, BIG),
		...readTurns(CLEAR_KEEP_RECENT_TURNS),
	];
	const {messages: result, cleared} = clearOldToolResults(messages);

	t.deepEqual(
		cleared.map(m => m.tool_call_id),
		['b'],
	);
	t.is(
		result[11]!.content,
		'[result cleared: execute_bash ls -la, 2000 chars; re-run to see it again]',
	);
	t.deepEqual(result.slice(0, 10), messages.slice(0, 10));
});

test('drops images and structured content from a cleared result', t => {
	const messages: Message[] = [
		{
			role: 'assistant',
			content: '',
			tool_calls: [{id: 'i', function: {name: 'browser', arguments: {}}}],
		},
		{
			role: 'tool',
			tool_call_id: 'i',
			name: 'browser',
			content: 'shot',
			images: [{data: 'aaaa', mediaType: 'image/png'}],
			structuredContent: {big: true},
		},
		...readTurns(CLEAR_KEEP_RECENT_TURNS),
	];
	const {messages: result, cleared} = clearOldToolResults(messages);

	t.is(cleared.length, 1);
	t.is(result[1]!.images, undefined);
	t.is(result[1]!.structuredContent, undefined);
	t.is(result[1]!.tool_call_id, 'i');
});

test('a second pass leaves already-cleared stubs alone', t => {
	const messages = readTurns(CLEAR_KEEP_RECENT_TURNS + 3);
	const once = clearOldToolResults(messages).messages;
	const twice = clearOldToolResults(once);
	t.is(twice.messages, once);
	t.is(twice.cleared.length, 0);
});
