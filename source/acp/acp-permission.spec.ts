import {createFileToolApproval} from '@/tools/runtime/tool-approval';
import {resolve} from 'node:path';
import test from 'ava';
import type {AgentSideConnection} from '@agentclientprotocol/sdk';
import {requestToolPermission} from '@/acp/acp-permission';
import {AcpSession} from '@/acp/acp-session';
import {
	clearSessionApprovalRules,
	getSessionApprovalRules,
} from '@/tools/runtime/session-approval-rules';
import type {ToolCall} from '@/types/core';

console.log('\nacp-permission.spec.ts');

const createMockToolCall = (
	name: string,
	args: Record<string, unknown> = {},
	id = 'test-call-id',
): ToolCall => ({
	id,
	function: {name, arguments: args},
});

const createMockConn = (
	permissionResponse: any,
): AgentSideConnection =>
	({
		requestPermission: async () => permissionResponse,
	}) as unknown as AgentSideConnection;

const createTestSession = (conn: AgentSideConnection): AcpSession =>
	new AcpSession({
		sessionId: 'test-session',
		cwd: '/tmp',
		conn,
	});

// ============================================================================
// Approved
// ============================================================================

test('requestToolPermission - returns approved when user selects allow', async t => {
	const conn = createMockConn({
		outcome: {outcome: 'selected', optionId: 'allow'},
	});
	const session = createTestSession(conn);
	const toolCall = createMockToolCall('read_file');

	const result = await requestToolPermission(session, toolCall, conn);
	t.is(result, 'approved');
});

// ============================================================================
// Denied
// ============================================================================

test('requestToolPermission - returns denied when user selects deny', async t => {
	const conn = createMockConn({
		outcome: {outcome: 'selected', optionId: 'deny'},
	});
	const session = createTestSession(conn);
	const toolCall = createMockToolCall('read_file');

	const result = await requestToolPermission(session, toolCall, conn);
	t.is(result, 'denied');
});

test('requestToolPermission - returns denied for unknown option', async t => {
	const conn = createMockConn({
		outcome: {outcome: 'selected', optionId: 'other'},
	});
	const session = createTestSession(conn);
	const toolCall = createMockToolCall('read_file');

	const result = await requestToolPermission(session, toolCall, conn);
	t.is(result, 'denied');
});

// ============================================================================
// Cancelled
// ============================================================================

test('requestToolPermission - returns cancelled when user cancels', async t => {
	const conn = createMockConn({
		outcome: {outcome: 'cancelled'},
	});
	const session = createTestSession(conn);
	const toolCall = createMockToolCall('read_file');

	const result = await requestToolPermission(session, toolCall, conn);
	t.is(result, 'cancelled');
});

// ============================================================================
// Request structure
// ============================================================================

test('requestToolPermission - passes correct tool call info to conn', async t => {
	let capturedRequest: any;
	const conn = {
		requestPermission: async (req: any) => {
			capturedRequest = req;
			return {outcome: {outcome: 'selected', optionId: 'allow'}};
		},
	} as unknown as AgentSideConnection;

	const session = createTestSession(conn);
	const toolCall = createMockToolCall('execute_bash', {cmd: 'ls'}, 'call-123');

	await requestToolPermission(session, toolCall, conn);

	t.is(capturedRequest.sessionId, 'test-session');
	t.is(capturedRequest.toolCall.toolCallId, 'call-123');
	t.is(capturedRequest.toolCall.title, 'execute_bash');
	t.deepEqual(capturedRequest.toolCall.rawInput, {cmd: 'ls'});
	t.is(capturedRequest.toolCall.status, 'pending');
});

test('requestToolPermission - passes allow and deny options', async t => {
	let capturedRequest: any;
	const conn = {
		requestPermission: async (req: any) => {
			capturedRequest = req;
			return {outcome: {outcome: 'cancelled'}};
		},
	} as unknown as AgentSideConnection;

	const session = createTestSession(conn);
	const toolCall = createMockToolCall('read_file');

	// An unknown tool gets no session approval, so this is the plain pair.
	await requestToolPermission(
		session,
		toolCall,
		conn,
		undefined,
		undefined,
		undefined,
		undefined,
		false,
	);

	t.is(capturedRequest.options.length, 2);
	t.is(capturedRequest.options[0].optionId, 'allow');
	t.is(capturedRequest.options[0].kind, 'allow_once');
	t.is(capturedRequest.options[1].optionId, 'deny');
	t.is(capturedRequest.options[1].kind, 'reject_once');
});

test('requestToolPermission warns about external checkpoint coverage', async t => {
	createFileToolApproval('write_file');
	let capturedRequest: any;
	const conn = {
		requestPermission: async (req: any) => {
			capturedRequest = req;
			return {outcome: {outcome: 'selected', optionId: 'deny'}};
		},
	} as unknown as AgentSideConnection;
	await requestToolPermission(
		createTestSession(conn),
		createMockToolCall('write_file', {
			path: resolve(process.cwd(), '../outside.txt'),
		}),
		conn,
	);
	t.regex(
		capturedRequest.toolCall.content[0].content.text,
		/Undo and checkpoints will not cover/,
	);
});

// ============================================================================
// Session approval (allow_always)
// ============================================================================

const capture = (optionId: string) => {
	const requests: any[] = [];
	const conn = {
		requestPermission: async (req: any) => {
			requests.push(req);
			return {outcome: {outcome: 'selected', optionId}};
		},
	} as unknown as AgentSideConnection;
	return {conn, requests};
};

test.serial('requestToolPermission - offers allow_always for an eligible call, between allow and deny', async t => {
	t.teardown(clearSessionApprovalRules);
	const {conn, requests} = capture('deny');
	await requestToolPermission(
		createTestSession(conn),
		createMockToolCall('execute_bash', {command: 'pnpm test'}),
		conn,
	);
	t.deepEqual(
		requests[0].options.map((option: any) => [option.optionId, option.kind]),
		[
			['allow', 'allow_once'],
			['allow-session', 'allow_always'],
			['deny', 'reject_once'],
		],
	);
	t.is(requests[0].options[1].name, 'Allow pnpm test for this session');
	t.deepEqual(getSessionApprovalRules(), [], 'denying grants nothing');
});

test.serial('requestToolPermission - choosing allow_always approves and keeps the session approval', async t => {
	t.teardown(clearSessionApprovalRules);
	const {conn} = capture('allow-session');
	const result = await requestToolPermission(
		createTestSession(conn),
		createMockToolCall('execute_bash', {command: 'pnpm test'}),
		conn,
	);
	t.is(result, 'approved');
	t.deepEqual(getSessionApprovalRules(), [
		{kind: 'bash-command', command: 'pnpm test'},
	]);
});

test.serial('requestToolPermission - no allow_always for an escalated or irreversible call', async t => {
	t.teardown(clearSessionApprovalRules);
	createFileToolApproval<{operation?: string}>('test_acp_deletable', {
		isIrreversible: args => args.operation === 'delete',
	});
	const {conn, requests} = capture('allow-session');

	const escalated = await requestToolPermission(
		createTestSession(conn),
		createMockToolCall('execute_bash', {command: 'pnpm test'}),
		conn,
		undefined,
		undefined,
		undefined,
		'read external content',
	);
	const irreversible = await requestToolPermission(
		createTestSession(conn),
		createMockToolCall('test_acp_deletable', {operation: 'delete'}),
		conn,
	);

	for (const request of requests) {
		t.false(
			request.options.some((option: any) => option.kind === 'allow_always'),
		);
	}
	t.is(escalated, 'denied', 'an option that was not offered does not approve');
	t.is(irreversible, 'denied');
	t.deepEqual(getSessionApprovalRules(), []);
});
