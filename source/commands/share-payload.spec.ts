import test from 'ava';
import type {Message} from '@/types/index';
import {isApprovedPlanMessage} from '@/artifacts/approved-plan';
import {isInternalWalkthroughMessage} from '@/artifacts/walkthrough-lifecycle';
import {BASH_OUTPUT_PREFIX} from '@/constants';
import {appendTurnContext} from '@/utils/turn-context';
import {isAutoDiagnosticsMessage} from '@/hooks/chat-handler/conversation/auto-diagnostics';
import {
	buildSharePayload,
	firstUserRequest,
	serializeSharePayload,
} from './share-payload';

console.log('\nshare-payload.spec.ts');

const META = {provider: 'test-provider', model: 'test-model'};
const NO_SECRETS_ENV = {};
const SECRET = 'sk-abcdefghijklmnopqrstuvwx';

const conversation: Message[] = [
	{role: 'system', content: 'You are nanocoder. Secret system prompt.'},
	{role: 'user', content: 'Read the config'},
	{
		role: 'assistant',
		content: 'Reading it.',
		reasoning: 'The user wants the config.',
		tool_calls: [
			{
				id: 'call_1',
				function: {name: 'read_file', arguments: {path: 'a.json', limit: 5}},
			},
		],
	},
	{role: 'tool', tool_call_id: 'call_1', name: 'read_file', content: '{}'},
	{role: 'assistant', content: 'It is empty.'},
];

function build(messages: Message[], redact = true) {
	return buildSharePayload(messages, META, {redact, env: NO_SECRETS_ENV});
}

test('payload keeps the conversation and drops system messages', t => {
	const {payload} = build(conversation);

	t.is(payload.format, 'nanocoder-share');
	t.is(payload.version, 1);
	t.is(payload.provider, 'test-provider');
	t.is(payload.model, 'test-model');
	t.deepEqual(
		payload.messages.map(message => message.role),
		['user', 'assistant', 'tool', 'assistant'],
	);
	t.false(serializeSharePayload(payload).includes('Secret system prompt'));
	t.deepEqual(payload.messages[1], {
		role: 'assistant',
		content: 'Reading it.',
		reasoning: 'The user wants the config.',
		toolCalls: [
			{id: 'call_1', name: 'read_file', arguments: {limit: 5, path: 'a.json'}},
		],
	});
	t.deepEqual(payload.messages[2], {
		role: 'tool',
		content: '{}',
		toolCallId: 'call_1',
		name: 'read_file',
	});
});

test('payload has no timestamp or other per-call field', t => {
	const {payload} = build(conversation);
	t.deepEqual(Object.keys(payload), [
		'format',
		'version',
		'provider',
		'model',
		'redacted',
		'messages',
	]);
});

test('serialisation is byte-stable and ignores tool-argument key order', t => {
	const reordered: Message[] = conversation.map(message =>
		message.tool_calls
			? {
					...message,
					tool_calls: [
						{
							id: 'call_1',
							function: {
								name: 'read_file',
								arguments: {limit: 5, path: 'a.json'},
							},
						},
					],
				}
			: message,
	);

	const first = serializeSharePayload(build(conversation).payload);
	t.is(serializeSharePayload(build(conversation).payload), first);
	t.is(serializeSharePayload(build(reordered).payload), first);
	t.true(first.endsWith('}\n'));
});

test('image data is left out, only the media type is kept', t => {
	const {payload} = build([
		{
			role: 'user',
			content: 'What is in this screenshot?',
			images: [{data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', mediaType: 'image/png'}],
		},
	]);
	t.deepEqual(payload.messages[0]?.images, [{mediaType: 'image/png'}]);
	t.false(serializeSharePayload(payload).includes('iVBORw0KGgo'));
});

test('empty assistant turns are dropped, empty tool results are kept', t => {
	const {payload} = build([
		{role: 'user', content: 'Run it'},
		{role: 'assistant', content: '   '},
		{
			role: 'assistant',
			content: '',
			tool_calls: [{id: 'c', function: {name: 'execute_bash', arguments: {}}}],
		},
		{role: 'tool', tool_call_id: 'c', name: 'execute_bash', content: ''},
	]);
	t.deepEqual(
		payload.messages.map(message => message.role),
		['user', 'assistant', 'tool'],
	);
});

test('harness notices keep their displayOnly flag and outcome', t => {
	const {payload} = build([
		{role: 'user', content: 'Go'},
		{
			role: 'assistant',
			content: 'Interrupted',
			displayOnly: true,
			outcome: 'cancelled',
			durationMs: 1234,
		},
	]);
	t.deepEqual(payload.messages[1], {
		role: 'assistant',
		content: 'Interrupted',
		outcome: 'cancelled',
		displayOnly: true,
	});
});

test('redaction masks secrets in every message field and counts them', t => {
	const {payload, redactionCount} = buildSharePayload(
		[
			{role: 'user', content: `My key is ${SECRET}`},
			{
				role: 'assistant',
				content: 'Using it',
				reasoning: `Key ${SECRET} looks valid`,
				tool_calls: [
					{
						id: 'c',
						function: {
							name: 'execute_bash',
							arguments: {
								command: `curl -H "Authorization: Bearer ${SECRET}"`,
								env: {nested: ['hunter2-env-value']},
							},
						},
					},
				],
			},
			{
				role: 'tool',
				tool_call_id: 'c',
				name: 'execute_bash',
				content: 'token=config-key-1234567890',
			},
		],
		META,
		{
			redact: true,
			env: {MY_API_KEY: 'hunter2-env-value'},
			extraSecrets: ['config-key-1234567890'],
		},
	);

	const json = serializeSharePayload(payload);
	t.true(payload.redacted);
	t.false(json.includes(SECRET));
	t.false(json.includes('hunter2-env-value'));
	t.false(json.includes('config-key-1234567890'));
	t.is(payload.messages[0]?.content, 'My key is [REDACTED]');
	t.deepEqual(payload.messages[1]?.toolCalls?.[0]?.arguments, {
		command: 'curl -H "Authorization: Bearer [REDACTED]"',
		env: {nested: ['[REDACTED]']},
	});
	t.is(redactionCount, 5);
});

test('redaction does not count markers that were already in the session', t => {
	const {redactionCount} = build([
		{role: 'user', content: 'The log already says [REDACTED] here'},
	]);
	t.is(redactionCount, 0);
});

test('redact: false keeps the session as it is', t => {
	const {payload, redactionCount} = buildSharePayload(
		[{role: 'user', content: `My key is ${SECRET}`}],
		META,
		{redact: false, env: NO_SECRETS_ENV, extraSecrets: [SECRET]},
	);
	t.false(payload.redacted);
	t.is(payload.messages[0]?.content, `My key is ${SECRET}`);
	t.is(redactionCount, 0);
});

// #2695: the provider and model labels and the tool-call ids and names used to
// be copied into the payload verbatim, so a credential embedded in one of them
// was published while the notice said no secrets were found.
const GHP = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
const SK_LIVE = 'sk-live-abcdefghijklmnop12345678';

test('redaction covers provider, model and every tool-call field', t => {
	const {payload, redactionCount} = buildSharePayload(
		[
			{role: 'user', content: 'Check the MCP server'},
			{
				role: 'assistant',
				content: 'Calling it',
				tool_calls: [
					{
						id: `call_${GHP}`,
						function: {name: `mcp_${GHP}_search`, arguments: {q: 'x'}},
					},
				],
			},
			{
				role: 'tool',
				tool_call_id: `call_${GHP}`,
				name: `mcp_${GHP}_search`,
				content: 'ok',
			},
		],
		{provider: `prov-${SK_LIVE}`, model: `model-${SK_LIVE}`},
		{redact: true, env: NO_SECRETS_ENV, extraSecrets: [GHP, SK_LIVE]},
	);

	const json = serializeSharePayload(payload);
	t.false(json.includes(GHP));
	t.false(json.includes(SK_LIVE));
	t.is(payload.provider, 'prov-[REDACTED]');
	t.is(payload.model, 'model-[REDACTED]');
	t.deepEqual(payload.messages[1]?.toolCalls?.[0], {
		id: 'call_[REDACTED]',
		name: 'mcp_[REDACTED]_search',
		arguments: {q: 'x'},
	});
	t.is(payload.messages[2]?.toolCallId, 'call_[REDACTED]');
	t.is(payload.messages[2]?.name, 'mcp_[REDACTED]_search');
	// Both labels and all four tool-call fields carry a marker now, so the
	// notice beside the written file no longer claims there was nothing to do.
	t.is(redactionCount, 6);
});

test('redact: false leaves the provider and model as they are', t => {
	const {payload, redactionCount} = buildSharePayload(
		[{role: 'user', content: 'Hi'}],
		{provider: `prov-${SK_LIVE}`, model: SK_LIVE},
		{redact: false, env: NO_SECRETS_ENV, extraSecrets: [SK_LIVE]},
	);

	t.is(payload.provider, `prov-${SK_LIVE}`);
	t.is(payload.model, SK_LIVE);
	t.is(redactionCount, 0);
});

test('redaction keeps the serialisation byte-stable', t => {
	const fresh = () =>
		buildSharePayload(
			conversation,
			{provider: `prov-${SK_LIVE}`, model: 'test-model'},
			{redact: true, env: NO_SECRETS_ENV, extraSecrets: [SK_LIVE]},
		).payload;

	t.is(serializeSharePayload(fresh()), serializeSharePayload(fresh()));
});

// The turns nanocoder itself sends as role 'user', built the way the app
// builds them. Each is checked against its own predicate, so a change to one
// of their prefixes breaks this test instead of silently naming a share.
const protocolTurns: Message[] = [
	{role: 'user', content: `${BASH_OUTPUT_PREFIX}\n\`\`\`\n$ ls\nREADME.md\n\`\`\``},
	{role: 'user', content: '<approved_plan>\nDo it.\n</approved_plan>'},
	{
		role: 'user',
		content: '<nanocoder-internal-walkthrough>\nWrite the walkthrough.',
	},
	{
		role: 'user',
		content:
			'Automatic diagnostics after the recent edits found issues.\nsrc/a.ts: 1 error',
	},
	{role: 'user', content: 'Unknown command: /foo', displayOnly: true},
];

test('the protocol turn fixtures match the app predicates', t => {
	t.true(protocolTurns[0]?.content.startsWith(BASH_OUTPUT_PREFIX));
	t.true(isApprovedPlanMessage(protocolTurns[1] as Message));
	t.true(isInternalWalkthroughMessage(protocolTurns[2] as Message));
	t.true(isAutoDiagnosticsMessage(protocolTurns[3] as Message));
});

test('firstUserRequest skips protocol turns and notices', t => {
	const {payload} = build([
		...protocolTurns,
		{role: 'assistant', content: 'Ready.'},
		{role: 'user', content: 'Fix the login bug'},
		{role: 'user', content: 'Then add a test'},
	]);

	t.is(firstUserRequest(payload.messages)?.content, 'Fix the login bug');
});

test('firstUserRequest is undefined when no turn is a request', t => {
	const {payload} = build([...protocolTurns, {role: 'assistant', content: 'Ok.'}]);

	t.is(firstUserRequest(payload.messages), undefined);
});

// Per-turn skills and recalled memories are stored in the user's message
// (#1574). A shared transcript is read by people, so it shows what was typed.
test('a shared user message drops its per-turn context block', t => {
	const typed = 'Fix the login bug';
	const stored = appendTurnContext(typed, [
		'## Project Context\n\n- Auth uses Clerk.',
	]);
	const {payload} = build([
		{role: 'user', content: stored},
		{role: 'assistant', content: 'Fixed.'},
	]);

	t.is(payload.messages[0]?.content, typed);
});

function redactedJson(messages: Message[]) {
	const {payload, redactionCount} = buildSharePayload(
		messages,
		{provider: 'p', model: 'm'},
		{redact: true, env: NO_SECRETS_ENV},
	);
	return {json: serializeSharePayload(payload), payload, redactionCount};
}

test('redaction covers the keys and secret-named fields of tool arguments', t => {
	const other = `${GHP.slice(0, -1)}${GHP.endsWith('Z') ? 'Y' : 'Z'}`;
	const {json, payload, redactionCount} = redactedJson([
		{
			role: 'assistant',
			content: 'x',
			tool_calls: [
				{
					id: 'c1',
					function: {
						name: 'call',
						arguments: {
							[GHP]: 'first',
							[other]: 'second',
							auth: {password: 'hunter22', apiKey: 'plainkeyvalue'},
							path: 'a.ts',
						},
					},
				},
			],
		},
	]);
	t.false(json.includes(GHP));
	t.false(json.includes(other));
	t.deepEqual(payload.messages[0]?.toolCalls?.[0]?.arguments, {
		auth: {password: '[REDACTED]', apiKey: '[REDACTED]'},
		'[REDACTED]': 'first',
		'[REDACTED] (2)': 'second',
		path: 'a.ts',
	});
	t.is(redactionCount, 4);
});

test('redaction masks values whose name says they are secret', t => {
	for (const [text, expected] of [
		['DB_PASSWORD=supersecretvalue', 'DB_PASSWORD=[REDACTED]'],
		['export API_TOKEN="abc def"', 'export API_TOKEN="[REDACTED]"'],
		["{'password': 'hunter2'}", "{'password': '[REDACTED]'}"],
		['"clientSecret": "abcd1234"', '"clientSecret": "[REDACTED]"'],
		['Authorization: Basic dXNlcjpwYXNz', 'Authorization: Basic [REDACTED]'],
		['X-Api-Key: abcdef12', 'X-Api-Key: [REDACTED]'],
	] as const) {
		t.is(redactedJson([{role: 'user', content: text}]).payload.messages[0]?.content, expected);
	}
	for (const text of [
		'MAX_TOKENS=4096',
		'API_KEY=$OTHER_KEY and API_KEY=<your key>',
		'NODE_ENV=production PATH=/usr/bin',
		'const token = getToken(); type A = {password: string}',
		'the token: explained',
	]) {
		t.is(redactedJson([{role: 'user', content: text}]).payload.messages[0]?.content, text);
	}
});

test('redaction stays fast on a long unbroken string', t => {
	const started = Date.now();
	redactedJson([{role: 'user', content: 'aB'.repeat(500_000)}]);
	t.true(Date.now() - started < 3000);
});
