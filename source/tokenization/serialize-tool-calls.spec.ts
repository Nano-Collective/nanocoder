import test from 'ava';
import type {ToolCall} from '@/types/core.js';
import {serializeToolCalls} from './serialize-tool-calls.js';

console.log('\nserialize-tool-calls.spec.ts');

test('returns empty string when tool_calls is undefined or empty', t => {
	t.is(serializeToolCalls(undefined), '');
	t.is(serializeToolCalls([]), '');
});

test('serializes non-empty tool_calls to JSON', t => {
	const toolCalls: ToolCall[] = [
		{
			id: 'c1',
			function: {
				name: 'write_file',
				arguments: {path: 'a.ts', content: 'hello'},
			},
		},
	];

	t.is(serializeToolCalls(toolCalls), JSON.stringify(toolCalls));
});

test('returns empty string when tool_calls contains a circular reference', t => {
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	const toolCalls: ToolCall[] = [
		{
			id: 'c1',
			function: {
				name: 'bad_tool',
				arguments: circular,
			},
		},
	];

	t.is(serializeToolCalls(toolCalls), '');
});
