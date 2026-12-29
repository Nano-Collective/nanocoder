import test from 'ava';
import type {ToolCall, ToolResult} from '@/types/core';
import {createHeadlessRetryGuards} from './headless-retry-guards';

console.log('\nheadless-retry-guards.spec.ts');

const limits = {
	maxRepeatedToolCalls: 3,
	maxEmptyTurns: 1,
	maxMalformedRetries: 1,
	maxTruncatedTurns: 1,
	maxCycleTurns: 6,
	maxFailuresPerTarget: 3,
};

const call = (path: string, id = path): ToolCall => ({
	id,
	function: {name: 'read_file', arguments: {path}},
});

const edit = (path: string, search: string, id: string): ToolCall => ({
	id,
	function: {
		name: 'string_replace',
		arguments: {path, search, replace: 'fix'},
	},
});

const result = (
	toolCall: ToolCall,
	content: string,
	isError = false,
): ToolResult => ({
	tool_call_id: toolCall.id as string,
	role: 'tool',
	name: toolCall.function.name,
	content,
	isError,
});

test('toolCalls stops on the cap-th identical turn, whatever the ids', t => {
	const guards = createHeadlessRetryGuards(limits);
	t.is(guards.toolCalls([call('/a', '1')]), null);
	t.is(guards.toolCalls([call('/a', '2')]), null);
	t.regex(guards.toolCalls([call('/a', '3')]) ?? '', /3 times in a row/);
});

test('toolCalls restarts the streak when the call changes', t => {
	const guards = createHeadlessRetryGuards(limits);
	guards.toolCalls([call('/a')]);
	guards.toolCalls([call('/a')]);
	t.is(guards.toolCalls([call('/b')]), null);
	t.is(guards.toolCalls([call('/b')]), null);
});

test('another kind of failing turn breaks the repeated-call streak', t => {
	const guards = createHeadlessRetryGuards(limits);
	guards.toolCalls([call('/a')]);
	guards.toolCalls([call('/a')]);
	guards.empty();
	t.is(guards.toolCalls([call('/a')]), null);
});

test('empty and malformed retry up to their cap, then stop', t => {
	const guards = createHeadlessRetryGuards(limits);
	t.deepEqual(guards.empty(), {action: 'retry', attempt: 1});
	t.is(guards.empty().action, 'stop');
	t.deepEqual(guards.malformed(), {action: 'retry', attempt: 1});
	t.is(guards.malformed().action, 'stop');
});

test('a tool-call turn resets the empty and malformed streaks', t => {
	const guards = createHeadlessRetryGuards(limits);
	guards.empty();
	guards.malformed();
	guards.toolCalls([call('/a')]);
	t.is(guards.empty().action, 'retry');
	guards.toolCalls([call('/b')]);
	t.is(guards.malformed().action, 'retry');
});

test('truncated continues up to the cap across the run', t => {
	const guards = createHeadlessRetryGuards(limits);
	t.deepEqual(guards.truncated(), {action: 'retry', attempt: 1});
	guards.toolCalls([call('/a')]);
	t.is(guards.truncated().action, 'stop');
});

test('repeatedToolCallTotal counts the streak and resets when the call changes', t => {
	const guards = createHeadlessRetryGuards(limits);
	guards.toolCalls([call('/a')]);
	guards.toolCalls([call('/a')]);
	t.is(guards.repeatedToolCallTotal(), 2);
	guards.toolCalls([call('/b')]);
	t.is(guards.repeatedToolCallTotal(), 1);
});

test('grantRepeatWindow allows another full window but keeps the total', t => {
	const guards = createHeadlessRetryGuards(limits);
	guards.toolCalls([call('/a')]);
	guards.toolCalls([call('/a')]);
	t.truthy(guards.toolCalls([call('/a')]));
	guards.grantRepeatWindow();
	t.is(guards.toolCalls([call('/a')]), null);
	t.is(guards.toolCalls([call('/a')]), null);
	t.truthy(guards.toolCalls([call('/a')]));
	t.is(guards.repeatedToolCallTotal(), 6);
});

test('grantRepeatWindow also clears the empty and malformed streaks', t => {
	const guards = createHeadlessRetryGuards(limits);
	guards.empty();
	guards.malformed();
	guards.grantRepeatWindow();
	t.is(guards.empty().action, 'retry');
	guards.grantRepeatWindow();
	t.is(guards.malformed().action, 'retry');
});

test('grantRepeatWindow clears the cycle window and the failure cluster too', t => {
	// "Continue" gives the model a fresh start: five turns of an A,B cycle are
	// forgotten, so the next one is not the sixth.
	const guards = createHeadlessRetryGuards(limits);
	for (const turn of [call('/a'), call('/b'), call('/a'), call('/b'), call('/a')]) {
		t.is(guards.cycleToolCalls([turn]), null);
	}
	guards.grantRepeatWindow();
	for (const turn of [call('/b'), call('/a'), call('/b'), call('/a')]) {
		t.is(guards.cycleToolCalls([turn]), null);
	}

	const failing = createHeadlessRetryGuards(limits);
	const fail = (id: string): ToolResult => ({
		tool_call_id: id,
		role: 'tool',
		name: 'edit',
		content: 'Search block not found',
		isError: true,
	});
	const edit = (id: string): ToolCall => ({
		id,
		function: {name: 'edit', arguments: {path: '/a.ts', search: id}},
	});
	t.is(failing.failedToolResults([edit('e1')], [fail('e1')]), null);
	t.is(failing.failedToolResults([edit('e2')], [fail('e2')]), null);
	failing.grantRepeatWindow();
	t.is(failing.failedToolResults([edit('e3')], [fail('e3')]), null);
	t.is(failing.failedToolResults([edit('e4')], [fail('e4')]), null);
	t.regex(failing.failedToolResults([edit('e5')], [fail('e5')]) ?? '', /3 times/);
});

test('reset starts every streak again', t => {
	const guards = createHeadlessRetryGuards(limits);
	guards.toolCalls([call('/a')]);
	guards.toolCalls([call('/a')]);
	guards.reset();
	t.is(guards.repeatedToolCallTotal(), 0);
	t.is(guards.toolCalls([call('/a')]), null);
	t.is(guards.toolCalls([call('/a')]), null);
	guards.empty();
	guards.reset();
	t.is(guards.empty().action, 'retry');
	guards.truncated();
	guards.reset();
	t.is(guards.truncated().action, 'retry');
});


test('cycleToolCalls trips on an A,B,A,B,A,B alternation the repeat guard misses', t => {
	const guards = createHeadlessRetryGuards(limits);
	const a = call('/a');
	const b = call('/b');
	for (const turn of [a, b, a, b, a]) {
		t.is(guards.toolCalls([turn]), null);
		t.is(guards.cycleToolCalls([turn]), null);
	}
	t.regex(guards.cycleToolCalls([b]) ?? '', /cycling through 2 different/);
});

test('cycleToolCalls trips on a three-call rotation', t => {
	const guards = createHeadlessRetryGuards(limits);
	const turns = [call('/a'), call('/b'), call('/c')];
	for (const turn of [...turns, ...turns.slice(0, 2)]) {
		t.is(guards.cycleToolCalls([turn]), null);
	}
	t.regex(guards.cycleToolCalls([turns[2]]) ?? '', /cycling through 3 different/);
});

test('a normal read/edit run over different files never trips the cycle guard', t => {
	const guards = createHeadlessRetryGuards(limits);
	for (const path of ['/a', '/b', '/c', '/d', '/e', '/f', '/g']) {
		t.is(guards.cycleToolCalls([call(path)]), null);
	}
});

test('an unbroken repeat stays with maxRepeatedToolCalls, not the cycle guard', t => {
	const guards = createHeadlessRetryGuards({...limits, maxRepeatedToolCalls: 10});
	for (let i = 0; i < 8; i++) {
		t.is(guards.cycleToolCalls([call('/a')]), null);
	}
});

test('maxCycleTurns 0 disables cycle detection', t => {
	const guards = createHeadlessRetryGuards({...limits, maxCycleTurns: 0});
	const a = call('/a');
	const b = call('/b');
	for (const turn of [a, b, a, b, a, b, a, b]) {
		t.is(guards.cycleToolCalls([turn]), null);
	}
});

test('failedToolResults trips on the same tool failing on the same path', t => {
	const guards = createHeadlessRetryGuards(limits);
	for (const search of ['one', 'two']) {
		const c = edit('/a.ts', search, search);
		t.is(
			guards.failedToolResults([c], [result(c, 'Error: search text not found', true)]),
			null,
		);
	}
	const third = edit('/a.ts', 'three', 'three');
	t.regex(
		guards.failedToolResults(
			[third],
			[result(third, 'Error: search text not found', true)],
		) ?? '',
		/3 times in a row/,
	);
});

test('failedToolResults ignores failures spread over different paths', t => {
	const guards = createHeadlessRetryGuards(limits);
	for (const path of ['/a.ts', '/b.ts', '/c.ts', '/d.ts']) {
		const c = edit(path, 'x', path);
		t.is(
			guards.failedToolResults([c], [result(c, 'Error: not found', true)]),
			null,
		);
	}
});

test('a changing error message does not build a failure cluster', t => {
	const guards = createHeadlessRetryGuards(limits);
	for (const message of ['job still running', 'job still running (2)', 'job still running (3)']) {
		const c = call('/jobs', 'id');
		t.is(
			guards.failedToolResults([c], [result(c, message, true)]),
			null,
		);
	}
});

test('a successful result on the same target breaks the failure cluster', t => {
	const guards = createHeadlessRetryGuards(limits);
	const one = edit('/a.ts', 'one', '1');
	guards.failedToolResults([one], [result(one, 'Error: nope', true)]);
	const two = edit('/a.ts', 'two', '2');
	guards.failedToolResults([two], [result(two, 'Error: nope', true)]);
	const three = edit('/a.ts', 'three', '3');
	guards.failedToolResults([three], [result(three, 'applied', false)]);
	const four = edit('/a.ts', 'four', '4');
	t.is(
		guards.failedToolResults([four], [result(four, 'Error: nope', true)]),
		null,
	);
});
