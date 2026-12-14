import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	comparePromptFingerprints,
	fingerprintPrompt,
} from '@/ai-sdk-client/chat/prefix-tracker';
import {appendActivePlanContext, planTurnContext} from '@/plans/context';
import {PlanStore} from '@/plans/storage';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import type {LLMClient, Message} from '@/types/core';
import {appendTurnContext, restateTurnContext} from '@/utils/turn-context';
import {summariseWithLLM} from './compaction/llm-summariser';
import {compressMessages} from './compaction/message-compression';
import {capMessagesForModel} from './message-capping';

console.log('\nprefix-preserving.spec.ts');

/**
 * Issue #1574 step 6: "when compacting history, only compact the volatile
 * tail, preserving the massive stable prefix."
 *
 * PR 4 held the system prompt and the tool schemas still. What was left is the
 * history lane, which three separate things rewrote from its first message:
 *
 * - the LLM summariser, which fed each earlier summary back in and replaced it;
 * - the message cap, which kept the *last* N messages and so started at a
 *   different message on every turn;
 * - the active-plan block, which rode on the system prompt and changed on
 *   every `update_plan_node`.
 *
 * And one that was simply a bug: mechanical compression is not idempotent, so
 * a second pass destroyed the summary the first one wrote.
 *
 * Every flag-gated test here asserts the flag-off behaviour too.
 */

const tokenizer = {
	countTokens: (value: unknown) => Math.ceil(JSON.stringify(value).length / 4),
} as never;

/** A project folder with `agents.config.json` written for `promptLanes`. */
function project(t: {teardown: (fn: () => void) => void}, lanes: boolean) {
	const root = mkdtempSync(join(tmpdir(), 'nanocoder-prefix-'));
	t.teardown(() => rmSync(root, {recursive: true, force: true}));
	writeFileSync(
		join(root, 'agents.config.json'),
		JSON.stringify({nanocoder: {promptLanes: lanes}}),
	);
	return {
		root,
		session: <T>(fn: () => T): T =>
			runInSessionContext(createSessionContext(root), fn),
	};
}

/** `n` turns of user / assistant+tool_calls / tool, each verbose enough to compress. */
function turns(n: number, tag = ''): Message[] {
	const out: Message[] = [];
	for (let i = 0; i < n; i++) {
		out.push({role: 'user', content: `${tag}ask ${i} ${'x'.repeat(900)}`});
		out.push({
			role: 'assistant',
			content: `${tag}thinking ${i} ${'y'.repeat(600)}`,
			tool_calls: [
				{
					id: `${tag}c${i}`,
					type: 'function',
					function: {name: 'read_file', arguments: {path: `f${i}.ts`}},
				},
			],
		} as Message);
		out.push({
			role: 'tool',
			tool_call_id: `${tag}c${i}`,
			name: 'read_file',
			content: `the body of f${i}.ts ${'z'.repeat(3000)}`,
		});
	}
	return out;
}

// ============================================================================
// Mechanical compression is not idempotent — it destroyed its own summary
// ============================================================================

test('a second mechanical pass keeps the summary the first one wrote', t => {
	const first = compressMessages(turns(6), tokenizer, {
		mode: 'default',
	}).compressedMessages;
	const summarised = first[2];
	// The first pass summarises a 3 KB tool body down to one line.
	t.true(summarised.content.includes('the body of f0.ts'));
	t.true(summarised.content.length < 400);

	// A later compaction sees the whole history again, with new turns on the end.
	const second = compressMessages(
		[...first, ...turns(2, 'later-')],
		tokenizer,
		{mode: 'default'},
	).compressedMessages;

	// Before this fix the pass reached its "truncate to the first meaningful
	// line" fallback, and that line was the header the previous pass had
	// written: the result was `Tool: read_file\nResult: Tool: read_file` and
	// the summarised body was gone.
	t.is(second[2].content, summarised.content, 'summary survived');
	t.false(second[2].content.includes('Result: Tool: read_file'));

	// Which is also what leaves the prefix intact: everything the first pass
	// produced comes back byte-identical. The last two messages of `first` were
	// its untouched recent tail, so a later pass compresses them for the first
	// time — they are expected to differ.
	const head = first.length - 2;
	t.deepEqual(second.slice(0, head), first.slice(0, head));
});

test('a stronger mode still reduces what a weaker one already compressed', t => {
	const balanced = compressMessages(turns(4), tokenizer, {
		mode: 'default',
	}).compressedMessages;
	const aggressive = compressMessages(
		[...balanced, ...turns(2, 'later-')],
		tokenizer,
		{mode: 'aggressive'},
	).compressedMessages;

	// Skipping is about not destroying a summary, not about freezing it: an
	// explicit `/compact --mode aggressive` after an automatic compaction still
	// takes a summarised tool result down to its outcome line.
	t.is(aggressive[2].content, 'Tool: read_file\nResult: success');
});

test('the mechanical fallback leaves a summary the LLM path wrote alone', t => {
	const summary: Message = {
		role: 'user',
		compactionSummary: true,
		content: `<conversation-summary>
${'detail '.repeat(200)}
</conversation-summary>`,
	};

	const compressed = compressMessages([summary, ...turns(3)], tokenizer, {
		mode: 'aggressive',
	}).compressedMessages;

	// The mechanical path is the fallback when the summariser call fails, and
	// it would otherwise truncate this to a couple of hundred characters —
	// throwing away the one message carrying the whole conversation it
	// replaced, to save far less than that message already saved.
	t.is(compressed[0], summary);
});

test('compression records the mode it reduced a message to, and only then', t => {
	const compressed = compressMessages(
		[{role: 'user', content: 'short'}, ...turns(3)],
		tokenizer,
		{mode: 'conservative'},
	).compressedMessages;

	// A message it had nothing to take from carries no marker, and is the same
	// object it was handed.
	t.is(compressed[0].compacted, undefined);
	// One it reduced carries the strength, so a later pass can tell.
	t.is(compressed[3].compacted, 'conservative');
});

// ============================================================================
// Anchored compaction: earlier summaries stay, the new one goes after them
// ============================================================================

/** A summariser client that numbers its answers so they can be told apart. */
function countingClient(): LLMClient {
	let n = 0;
	return {
		chat: async () => ({
			choices: [{message: {content: `SUMMARY ${++n}`}}],
		}),
	} as unknown as LLMClient;
}

const systemMessage: Message = {role: 'system', content: 'SYSTEM'};

async function compact(
	messages: Message[],
	client: LLMClient,
	anchorTokenBudget?: number,
): Promise<Message[]> {
	const result = await summariseWithLLM({
		messages,
		systemMessage,
		client,
		tokenizer,
		anchorTokenBudget,
	});
	if (!result.messages) throw new Error(`no summary: ${result.reason}`);
	return result.messages;
}

test('each compaction adds a summary and leaves the earlier ones byte-identical', async t => {
	const client = countingClient();
	const first = await compact(turns(2), client, 10_000);
	const second = await compact([...first, ...turns(2, 't2-')], client, 10_000);
	const third = await compact([...second, ...turns(2, 't3-')], client, 10_000);

	// Three compactions, three summaries, oldest first.
	const summaries = third.filter(msg => msg.compactionSummary);
	t.is(summaries.length, 3);
	t.true(summaries[0].content.includes('SUMMARY 1'));
	t.true(summaries[2].content.includes('SUMMARY 3'));

	// The point of all of it: the head never changed, so a backend still has
	// the prefill for it.
	t.is(second[0].content, first[0].content);
	t.is(third[0].content, first[0].content);
	t.is(third[1].content, second[1].content);
});

test('a kept summary does not carry the mode the turn it was written in had', async t => {
	const client = countingClient();
	// Compaction inside a tool loop: the recent tail is assistant(tool_calls)
	// and its result, so the engine's restatement has no other user message and
	// attaches the live mode and plan to the summary itself.
	const first = await compact(
		[
			{role: 'user', content: `go ${'x'.repeat(900)}`},
			{
				role: 'assistant',
				content: `work ${'y'.repeat(900)}`,
				tool_calls: [
					{
						id: 'c1',
						type: 'function',
						function: {name: 'read_file', arguments: {}},
					},
				],
			} as Message,
			{role: 'tool', tool_call_id: 'c1', name: 'read_file', content: 'body'},
		],
		client,
		10_000,
	);
	const restated = restateTurnContext(first, ['## CURRENT MODE: plan']);
	t.true(
		restated[0].compactionSummary && restated[0].content.includes('plan'),
		'the block really does land on the summary',
	);

	// The user switches to normal, and the session compacts again. Keeping the
	// summary verbatim would preserve that snapshot for the rest of the
	// session, leaving history stating one mode and the newest message another.
	const second = await compact([...restated, ...turns(2, 't2-')], client, 10_000);
	t.false(
		second
			.filter(msg => msg.compactionSummary)
			.some(msg => msg.content.includes('CURRENT MODE')),
		'no stale mode survives in the anchor',
	);
	// And it is still a stable anchor from here on: the stripped form is what
	// the next compaction keeps.
	const third = await compact([...second, ...turns(2, 't3-')], client, 10_000);
	t.is(third[0].content, second[0].content);
});

test('without a budget an earlier summary is summarised again, as before', async t => {
	const client = countingClient();
	const first = await compact(turns(2), client);
	const second = await compact([...first, ...turns(2, 't2-')], client);

	// `anchorTokenBudget` undefined is what the flag being off passes, and it
	// has to be main's behaviour exactly: one summary, written over the last.
	t.is(second.filter(msg => msg.compactionSummary).length, 1);
	t.not(second[0].content, first[0].content);
	t.true(second[0].content.includes('SUMMARY 2'));
});

test('the anchor is rebuilt once the summaries outgrow their budget', async t => {
	const client = countingClient();
	const first = await compact(turns(2), client, 10_000);
	const second = await compact([...first, ...turns(2, 't2-')], client, 10_000);
	t.is(second.filter(msg => msg.compactionSummary).length, 2);

	// A session cannot accumulate summaries without limit: past the budget they
	// fold back into one. That one compaction pays a full prefill, which is the
	// price of not carrying a growing stack of them for the rest of the session.
	const third = await compact([...second, ...turns(2, 't3-')], client, 1);
	t.is(third.filter(msg => msg.compactionSummary).length, 1);
	t.true(third[0].content.includes('SUMMARY 3'));
});

test('an anchored compaction asks the model to cover only the new segment', async t => {
	let prompt = '';
	const client = {
		chat: async (messages: Message[]) => {
			prompt = messages[1].content;
			return {choices: [{message: {content: 'S'}}]};
		},
	} as unknown as LLMClient;

	const first = await compact(turns(2), client, 10_000);
	t.false(
		prompt.includes('summarised separately'),
		'nothing to say on the first compaction',
	);

	await compact([...first, ...turns(2, 't2-')], client, 10_000);
	t.true(
		prompt.includes('summarised separately'),
		'the kept summary is in context, so the model is told not to repeat it',
	);

	// And the earlier summary is not in the segment it was asked to summarise.
	t.false(prompt.includes('SUMMARY 1'));
});

// ============================================================================
// The cap evicted one message per turn, so the window never stood still
// ============================================================================

/** The first message of the window on each turn as history grows. */
function windowHeads(max: number, upTo: number, stepped: boolean): string[] {
	const all: Message[] = [];
	for (let i = 0; i < upTo; i++) {
		all.push({role: i % 2 ? 'assistant' : 'user', content: `m${i}`});
	}
	const heads: string[] = [];
	for (let n = max; n <= upTo; n++) {
		heads.push(capMessagesForModel(all.slice(0, n), max, {stepped})[0].content);
	}
	return heads;
}

function moves(heads: string[]): number {
	return heads.filter((head, i) => i > 0 && head !== heads[i - 1]).length;
}

test('stepped eviction holds the window still between blocks', t => {
	const sliding = windowHeads(20, 46, false);
	const stepped = windowHeads(20, 46, true);

	// Sliding, the request starts at a different message every single turn, so
	// a local backend re-prefills the whole history lane each time.
	t.is(moves(sliding), 26);
	// Stepped, it moves once per block of five — the 21 turns in between are
	// pure appends onto a prefix the backend already holds.
	t.is(moves(stepped), 6);
	t.deepEqual(
		[...new Set(stepped)],
		['m0', 'm5', 'm10', 'm15', 'm20', 'm25', 'm30'],
	);

	// Stepping drops messages sooner and in groups, so its window is the
	// narrower of the two at the point it has just evicted a block.
	t.is(sliding.at(-1), 'm26');
	t.is(stepped.at(-1), 'm30');
});

test('stepped eviction only ever moves forward', t => {
	const heads = windowHeads(20, 60, true).map(head =>
		Number(head.slice(1)),
	);
	for (let i = 1; i < heads.length; i++) {
		t.true(heads[i] >= heads[i - 1], `turn ${i} did not go backwards`);
	}
});

test('stepped eviction still never starts inside a tool-call sequence', t => {
	const all: Message[] = [];
	for (let i = 0; i < 40; i++) {
		all.push({
			role: 'assistant',
			content: `call ${i}`,
			tool_calls: [
				{
					id: `c${i}`,
					type: 'function',
					function: {name: 'read_file', arguments: {}},
				},
			],
		} as Message);
		all.push({role: 'tool', tool_call_id: `c${i}`, content: `result ${i}`});
	}

	// Whatever the block arithmetic lands on, the boundary is walked back to the
	// assistant message that owns the results: an orphaned `tool` row is
	// rejected by OpenAI-compatible providers.
	for (let n = 20; n <= 40; n++) {
		const kept = capMessagesForModel(all.slice(0, n), 20, {stepped: true});
		t.not(kept[0].role, 'tool', `turn ${n} started on a tool result`);
	}
});

// ============================================================================
// The active plan rode on the system prompt and changed on every node update
// ============================================================================

async function seedPlan(root: string) {
	const store = new PlanStore(root);
	await store.createPlan({
		title: 'Auth refactor',
		nodes: [
			{id: 'db', title: 'Schema', status: 'done'},
			{id: 'api', title: 'Endpoints', dependsOn: ['db']},
		],
	});
	return store;
}

test('promptLanes moves the plan off the system prompt and into the turn lane', async t => {
	const p = project(t, true);
	await seedPlan(p.root);

	const {prompt, section} = await p.session(async () => ({
		prompt: await appendActivePlanContext('BASE', new PlanStore(p.root)),
		section: await planTurnContext(new PlanStore(p.root)),
	}));

	// Exactly one of the two carries it, so a request can never hold both.
	t.is(prompt, 'BASE');
	t.true(section.includes('ACTIVE PLAN'));
	t.true(section.includes('Auth refactor'));
	t.true(section.includes('1/2 done'));
});

test('without the flag the plan still rides on the system prompt', async t => {
	const off = project(t, false);
	await seedPlan(off.root);

	const {prompt, section} = await off.session(async () => ({
		prompt: await appendActivePlanContext('BASE', new PlanStore(off.root)),
		section: await planTurnContext(new PlanStore(off.root)),
	}));

	t.true(prompt.startsWith('BASE'));
	t.true(prompt.includes('ACTIVE PLAN'));
	t.is(section, '', 'and the turn lane stays empty');
});

test('promptLanes: updating a plan node leaves the request append-only', async t => {
	const p = project(t, true);
	const store = await seedPlan(p.root);

	await p.session(async () => {
		const planSection = () => planTurnContext(new PlanStore(p.root));
		const system = () => appendActivePlanContext('BASE', new PlanStore(p.root));

		// Turn one: the plan block rides in the user message.
		const firstUser: Message = {
			role: 'user',
			content: appendTurnContext('start', [await planSection()]),
		};
		const before = await fingerprintPrompt(await system(), undefined, [
			firstUser,
		]);

		// The model marks a node as started part way through the session. This
		// used to rewrite the system prompt, and with it every tool schema and
		// all of history.
		const plan = await store.getActivePlan();
		if (!plan) throw new Error('no plan');
		await store.updatePlanNode(plan.id, 'api', {status: 'doing'});

		// Turn two appends: the earlier messages are untouched, and the new
		// plan state arrives on the new one.
		const after = await fingerprintPrompt(await system(), undefined, [
			firstUser,
			{role: 'assistant', content: 'working'},
			{
				role: 'user',
				content: appendTurnContext('go on', [await planSection()]),
			},
		]);

		const divergence = comparePromptFingerprints(before, after);
		t.is(divergence.kind, 'append-only');
		// The one message turn one sent is still reused.
		t.is(
			divergence.kind === 'append-only' ? divergence.reusedMessages : -1,
			1,
		);
	});
});

test('without promptLanes updating a plan node reports system-changed', async t => {
	const off = project(t, false);
	const store = await seedPlan(off.root);

	await off.session(async () => {
		const system = () =>
			appendActivePlanContext('BASE', new PlanStore(off.root));
		// Same history both times: the only thing that moves is the plan, and
		// without the flag it moves inside the system prompt.
		const history: Message[] = [{role: 'user', content: 'go on'}];

		const before = await fingerprintPrompt(await system(), undefined, history);
		const plan = await store.getActivePlan();
		if (!plan) throw new Error('no plan');
		await store.updatePlanNode(plan.id, 'api', {status: 'doing'});
		const after = await fingerprintPrompt(await system(), undefined, history);

		t.is(comparePromptFingerprints(before, after).kind, 'system-changed');
	});
});
