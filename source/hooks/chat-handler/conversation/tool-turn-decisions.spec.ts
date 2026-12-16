import test, {type ExecutionContext} from 'ava';
import {createWalkthroughLifecycle} from '@/artifacts/walkthrough-lifecycle';
import {getAppConfig} from '@/config/index';
import {setToolRegistryGetter} from '@/message-handler';
import {
	clearSessionApprovalRules,
	getSessionApprovalRules,
} from '@/tools/runtime/session-approval-rules';
import type {ToolApprovalAnswer} from '@/tools/runtime/tool-approval-decision';
import {setGlobalToolConfirmHandler} from '@/tools/runtime/tool-confirm-queue';
import type {ToolCall, ToolManager, ToolResult} from '@/types/core';
import {runToolTurn, type ToolTurnContext} from './tool-turn';

console.log('\ntool-turn-decisions.spec.ts');

// Decline-with-note and "don't ask again this session" in the interactive
// confirm loop. The bash stand-in always asks, like the real execute_bash.

function bash(id: string, command: string): ToolCall {
	return {id, function: {name: 'execute_bash', arguments: {command}}};
}

function resultFor(results: ToolResult[] | undefined, id: string): ToolResult {
	const found = results?.find(result => result.tool_call_id === id);
	if (!found) throw new Error(`missing result for ${id}`);
	return found;
}

const manager = {
	getToolEntry: (name: string) =>
		name === 'execute_bash' ? {name, approval: () => true} : undefined,
	getToolValidator: () => undefined,
	getToolFormatter: () => undefined,
	isReadOnly: () => false,
} as unknown as ToolManager;

interface Harness {
	prompts: string[];
	ran: string[];
	run: (calls: ToolCall[]) => ReturnType<typeof runToolTurn>;
}

/**
 * Answers each prompt with the next entry of `answers`. A function entry runs
 * first (to abort the turn mid-prompt) and returns the answer.
 */
function harness(
	t: ExecutionContext,
	answers: Array<ToolApprovalAnswer | (() => ToolApprovalAnswer)>,
	signal: AbortSignal = new AbortController().signal,
): Harness {
	const prompts: string[] = [];
	const ran: string[] = [];
	const previousAllow = getAppConfig().alwaysAllow;
	getAppConfig().alwaysAllow = [];
	setToolRegistryGetter(() => ({
		execute_bash: async (args: {command: string}) => {
			ran.push(args.command);
			return `ran ${args.command}`;
		},
	}));
	const restoreConfirm = setGlobalToolConfirmHandler(async pending => {
		prompts.push(
			(pending.toolCall.function.arguments as {command: string}).command,
		);
		const next = answers.shift() ?? false;
		return typeof next === 'function' ? next() : next;
	});
	t.teardown(() => {
		restoreConfirm();
		setToolRegistryGetter(() => ({}));
		getAppConfig().alwaysAllow = previousAllow;
		clearSessionApprovalRules();
	});

	const context: ToolTurnContext = {
		toolManager: manager,
		signal,
		addToChatQueue: () => {},
		setIsGenerating: () => {},
		conversationStateManager: {
			current: {updateAfterToolExecution: () => {}},
		} as ToolTurnContext['conversationStateManager'],
		developmentMode: 'normal',
		nonInteractiveMode: false,
		currentProvider: 'test',
		currentModel: 'test',
		walkthroughLifecycle: createWalkthroughLifecycle([]),
		turnStartMessages: [],
		availableNames: [],
		notOfferedReason: () => undefined,
		flushAll: async () => {},
		markLiveTaskUpdates: () => {},
	};
	return {prompts, ran, run: calls => runToolTurn(calls, context)};
}

test.serial('a decline with a note continues the turn and hands the note to the model', async t => {
	const h = harness(t, [{kind: 'decline', note: 'use pnpm, not npm'}]);
	const outcome = await h.run([
		bash('a', 'npm install lodash'),
		bash('b', 'npm test'),
	]);

	t.is(outcome.kind, 'continue');
	t.deepEqual(h.ran, [], 'nothing runs');
	t.deepEqual(h.prompts, ['npm install lodash'], 'the second call is not asked about');
	t.regex(resultFor(outcome.results, 'a').content, /said: "use pnpm, not npm"/);
	t.is(
		resultFor(outcome.results, 'b').content,
		'Tool execution was cancelled by the user.',
	);
});

test.serial('a plain decline still stops the turn', async t => {
	const h = harness(t, [{kind: 'decline'}]);
	const outcome = await h.run([bash('a', 'npm test')]);
	t.is(outcome.kind, 'stop');
	t.is(outcome.kind === 'stop' ? outcome.payload : undefined, 'declined');
	t.deepEqual(h.ran, []);
});

test.serial('a session approval skips the prompt for the same command later in the batch', async t => {
	const h = harness(t, [
		{kind: 'approve-session', rule: {kind: 'bash-command', command: 'pnpm test'}},
		true,
	]);
	const outcome = await h.run([
		bash('a', 'pnpm test'),
		bash('b', 'pnpm test'),
		bash('c', 'pnpm lint'),
	]);

	t.is(outcome.kind, 'continue');
	t.deepEqual(h.ran, ['pnpm test', 'pnpm test', 'pnpm lint']);
	t.deepEqual(h.prompts, ['pnpm test', 'pnpm lint'], 'only a different command asks');
	t.deepEqual(getSessionApprovalRules(), [
		{kind: 'bash-command', command: 'pnpm test'},
	]);
});

test.serial('a session approval from a later turn applies at classification too', async t => {
	const first = harness(t, [
		{kind: 'approve-session', rule: {kind: 'bash-command', command: 'pnpm test'}},
	]);
	await first.run([bash('a', 'pnpm test')]);
	const outcome = await first.run([bash('b', 'pnpm test')]);
	t.is(outcome.kind, 'continue');
	t.deepEqual(first.prompts, ['pnpm test'], 'the second turn is not asked');
	t.deepEqual(first.ran, ['pnpm test', 'pnpm test']);
});

test.serial('a turn aborted while the prompt is up keeps no session approval', async t => {
	const controller = new AbortController();
	const h = harness(
		t,
		[
			() => {
				controller.abort();
				return {
					kind: 'approve-session',
					rule: {kind: 'bash-command', command: 'pnpm test'},
				};
			},
		],
		controller.signal,
	);
	const outcome = await h.run([bash('a', 'pnpm test')]);
	t.is(outcome.kind, 'stop');
	t.deepEqual(h.ran, []);
	t.deepEqual(getSessionApprovalRules(), []);
});
