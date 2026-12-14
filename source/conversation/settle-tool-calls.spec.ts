import test from 'ava';
import type {Message, ToolCall} from '@/types/core';
import {settleUnansweredToolCalls} from './settle-tool-calls.js';

const call = (id: string): ToolCall => ({
	id,
	function: {name: 'read_file', arguments: {}},
});

test('settleUnansweredToolCalls - answers only the calls with no result yet', t => {
	const messages: Message[] = [
		{role: 'user', content: 'go'},
		{role: 'assistant', content: '', tool_calls: [call('done'), call('open')]},
		{role: 'tool', tool_call_id: 'done', name: 'read_file', content: 'ok'},
	];
	const settled = settleUnansweredToolCalls(messages);
	t.is(settled.length, 4);
	t.is(settled[3].tool_call_id, 'open');
	t.regex(String(settled[3].content), /^Error:/);
	// Nothing to do once every call has a result.
	t.is(settleUnansweredToolCalls(settled), settled);
	t.is(settleUnansweredToolCalls([{role: 'user', content: 'hi'}]).length, 1);
});
