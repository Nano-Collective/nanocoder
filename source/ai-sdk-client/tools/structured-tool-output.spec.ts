import test from 'ava';
import {jsonSchema, tool} from 'ai';
import type {AISDKCoreTool} from '@/types/index';
import {
	buildStructuredToolOutputSchema,
	createStructuredFinalAnswerStreamFilter,
	FINAL_ANSWER_FIELD,
	TOOL_CALL_SCHEMA_NAME,
	toResponseFormat,
	unwrapStructuredFinalAnswer,
} from './structured-tool-output.js';

console.log('\nstructured-tool-output.spec.ts');

function makeTool(
	properties: Record<string, unknown>,
	required: string[] = [],
): AISDKCoreTool {
	return tool({
		description: 'test tool',
		inputSchema: jsonSchema<Record<string, unknown>>({
			type: 'object',
			properties,
			required,
		}),
		execute: async () => 'ok',
	}) as AISDKCoreTool;
}

test('returns undefined when no tools are offered', t => {
	t.is(buildStructuredToolOutputSchema({}), undefined);
});

test('builds one branch per tool with a correlated name and arguments', t => {
	const readFile = makeTool({path: {type: 'string'}}, ['path']);
	const writeFile = makeTool(
		{path: {type: 'string'}, content: {type: 'string'}},
		['path', 'content'],
	);

	const schema = buildStructuredToolOutputSchema({
		read_file: readFile,
		write_file: writeFile,
	});

	t.truthy(schema);
	t.is(schema?.type, 'object');
	const branches = schema?.oneOf as Array<Record<string, unknown>>;
	t.is(branches.length, 3);
	t.deepEqual(branches[0]?.required, ['name', 'arguments']);
	t.is(branches[0]?.additionalProperties, false);

	const firstProperties = branches[0]?.properties as Record<
		string,
		Record<string, unknown>
	>;
	t.deepEqual(firstProperties.name, {type: 'string', enum: ['read_file']});
	t.deepEqual(firstProperties.arguments, {
		type: 'object',
		properties: {path: {type: 'string'}},
		required: ['path'],
	});

	const secondProperties = branches[1]?.properties as Record<
		string,
		Record<string, unknown>
	>;
	t.deepEqual(secondProperties.name, {type: 'string', enum: ['write_file']});

	// The last branch is how the model finishes without a tool call.
	const finalProperties = branches[2]?.properties as Record<string, unknown>;
	t.deepEqual(finalProperties, {[FINAL_ANSWER_FIELD]: {type: 'string'}});
	t.deepEqual(branches[2]?.required, [FINAL_ANSWER_FIELD]);
	t.is(branches[2]?.additionalProperties, false);
});

test('wraps the schema in the response_format shape local servers read', t => {
	const responseFormat = toResponseFormat({
		type: 'object',
		oneOf: [],
	});

	t.deepEqual(responseFormat, {
		type: 'json_schema',
		json_schema: {
			name: TOOL_CALL_SCHEMA_NAME,
			schema: {type: 'object', oneOf: []},
		},
	});
});

test('falls back to an empty object schema for a tool without one', t => {
	const schema = buildStructuredToolOutputSchema({
		no_params: {} as AISDKCoreTool,
	});

	const branch = (schema?.oneOf as Array<Record<string, unknown>>)[0];
	const properties = branch?.properties as Record<string, unknown>;
	t.deepEqual(properties.arguments, {type: 'object', properties: {}});
});

test('unwraps a bare final answer', t => {
	t.is(unwrapStructuredFinalAnswer('{"response": "Done."}'), 'Done.');
});

test('unwraps a fenced final answer from a server that ignored the schema', t => {
	t.is(
		unwrapStructuredFinalAnswer('```json\n{"response": "Done."}\n```'),
		'Done.',
	);
});

test('leaves tool envelopes, other JSON and plain text alone', t => {
	const envelope = '{"name": "read_file", "arguments": {"path": "a.ts"}}';
	t.is(unwrapStructuredFinalAnswer(envelope), envelope);
	t.is(unwrapStructuredFinalAnswer('{"other": 1}'), '{"other": 1}');
	t.is(unwrapStructuredFinalAnswer('Done.'), 'Done.');
});

function streamThrough(chunks: string[]): string {
	const filter = createStructuredFinalAnswerStreamFilter();
	let shown = '';
	for (const chunk of chunks) shown += filter.push(chunk);
	return shown + filter.flush();
}

test('streams a final answer without its JSON wrapper', t => {
	t.is(
		streamThrough(['{"res', 'ponse": "All ', 'done.', '"}']),
		'All done.',
	);
});

test('decodes escapes in a streamed final answer', t => {
	t.is(
		streamThrough([
			'{"response": "Line 1\\n',
			'Line \\u0032 \\"quoted\\""}',
		]),
		'Line 1\nLine 2 "quoted"',
	);
});

test('passes a tool envelope through as soon as it cannot be a final answer', t => {
	const filter = createStructuredFinalAnswerStreamFilter();
	t.is(filter.push('{"na'), '{"na');
	const rest = 'me": "read_file", "arguments": {"path": "a.ts"}}';
	t.is(filter.push(rest), rest);
	t.is(filter.flush(), '');
});

test('releases held text when the key stops matching mid-stream', t => {
	const filter = createStructuredFinalAnswerStreamFilter();
	t.is(filter.push('{"res'), '');
	t.is(filter.push('x": 1}'), '{"resx": 1}');
});

test('passes plain text and other JSON through unchanged', t => {
	t.is(streamThrough(['Done']), 'Done');
	t.is(streamThrough(['{"other": 1}']), '{"other": 1}');
});

test('releases a held prefix when the stream ends before a decision', t => {
	const filter = createStructuredFinalAnswerStreamFilter();
	t.is(filter.push('{"respon'), '');
	t.is(filter.flush(), '{"respon');
});
