import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	comparePromptFingerprints,
	fingerprintPrompt,
} from '@/ai-sdk-client/chat/prefix-tracker';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {ToolManager} from '@/tools/tool-manager';
import {TUNE_DEFAULTS, type TuneConfig} from '@/types/config';
import type {DevelopmentMode, Message} from '@/types/core';
import {appendTurnContext, restateTurnContext} from '@/utils/turn-context';
import {compressMessages} from './compaction/message-compression';
import {
	buildSystemPrompt,
	modeTurnContext,
	resetFrozenPromptInputs,
} from './prompt-builder';

console.log('\nprompt-lanes.spec.ts');

/**
 * `nanocoder.promptLanes` (#1574).
 *
 * The request is `[system prompt][tool schemas][history]`, and a local backend
 * reuses only the longest byte-identical prefix it has already seen. Two things
 * were rewriting the first two parts mid-session: inputs re-sampled on every
 * build (AGENTS.md, a `systemPrompt` file, the date), and the mode — whose
 * `task-approach` section is the third of some twenty, so Shift+Tab
 * invalidated the system block, every schema and all of history for a few
 * hundred bytes of wording.
 *
 * Every test here asserts the flag-off behaviour too: without the flag this
 * change must be invisible.
 */

/** A project folder with `agents.config.json` written for `promptLanes`. */
function project(
	t: {teardown: (fn: () => void) => void},
	lanes: boolean | undefined,
) {
	const root = mkdtempSync(join(tmpdir(), 'nanocoder-prompt-lanes-'));
	t.teardown(() => rmSync(root, {recursive: true, force: true}));
	writeFileSync(
		join(root, 'agents.config.json'),
		JSON.stringify({nanocoder: {promptLanes: lanes}}),
	);
	return {
		root,
		writeAgentsMd: (body: string) =>
			writeFileSync(join(root, 'AGENTS.md'), body),
		/** Run `fn` as one session would: its own cache scope, rooted here. */
		session: <T>(fn: () => T): T =>
			runInSessionContext(createSessionContext(root), fn),
	};
}


/** Pin the wall clock, since the prompt reads `new Date()`. Times are local (no `Z`), as the prompt shows the local date. */
function pinClock(t: {teardown: (fn: () => void) => void}) {
	const RealDate = globalThis.Date;
	t.teardown(() => {
		globalThis.Date = RealDate;
	});
	return (iso: string) => {
		const fixed = RealDate.parse(iso);
		class Pinned extends RealDate {
			constructor(...args: ConstructorParameters<typeof RealDate>) {
				if (args.length === 0) {
					super(fixed);
				} else {
					super(...args);
				}
			}
			static now() {
				return fixed;
			}
		}
		globalThis.Date = Pinned as DateConstructor;
	};
}

const MODES: DevelopmentMode[] = [
	'normal',
	'auto-accept',
	'yolo',
	'plan',
	'architect',
];

// ============================================================================
// Part A — inputs sampled once per session
// ============================================================================

test('promptLanes freezes AGENTS.md for the session, and a new session picks up the edit', t => {
	const p = project(t, true);
	p.writeAgentsMd('first revision');

	const second = p.session(() => {
		const first = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		t.true(first.includes('first revision'));

		// The same session must not notice: a turn that found a different
		// AGENTS.md than the turn before it would cost the whole prefix.
		p.writeAgentsMd('second revision');
		t.is(buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']), first);
		return first;
	});

	p.session(() => {
		const after = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		t.not(after, second, 'a restart is what picks the edit up');
		t.true(after.includes('second revision'));
	});
});

test('without promptLanes AGENTS.md is still re-read on every build', t => {
	const p = project(t, false);
	p.writeAgentsMd('first revision');

	p.session(() => {
		const first = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		p.writeAgentsMd('second revision');
		const next = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		t.not(next, first);
		t.true(next.includes('second revision'));
	});
});

test('promptLanes freezes a systemPrompt file for the session', t => {
	const p = project(t, true);
	const promptFile = join(p.root, 'custom-prompt.md');
	writeFileSync(promptFile, 'FIRST CUSTOM PROMPT');
	const override = {file: promptFile, mode: 'replace' as const};

	p.session(() => {
		const first = buildSystemPrompt(
			'normal',
			TUNE_DEFAULTS,
			['read_file'],
			false,
			override,
		);
		t.is(first, 'FIRST CUSTOM PROMPT');

		// In `replace` mode this content is the entire system prompt, so
		// re-reading it mid-session is the largest prefix break available.
		writeFileSync(promptFile, 'SECOND CUSTOM PROMPT');
		t.is(
			buildSystemPrompt(
				'normal',
				TUNE_DEFAULTS,
				['read_file'],
				false,
				override,
			),
			first,
		);
	});

	p.session(() => {
		t.is(
			buildSystemPrompt(
				'normal',
				TUNE_DEFAULTS,
				['read_file'],
				false,
				override,
			),
			'SECOND CUSTOM PROMPT',
		);
	});
});

// ============================================================================
// Part B — the system prompt stops depending on the mode
// ============================================================================

test('promptLanes makes the system prompt identical in every mode', t => {
	const p = project(t, true);
	const tools = ['read_file', 'write_file', 'execute_bash', 'git_commit'];

	const {prompts, planBlock} = p.session(() => ({
		prompts: MODES.map(mode => buildSystemPrompt(mode, TUNE_DEFAULTS, tools)),
		planBlock: modeTurnContext('plan', TUNE_DEFAULTS, tools),
	}));

	for (const [index, prompt] of prompts.entries()) {
		t.is(prompt, prompts[0], `${MODES[index]} differs from normal`);
	}
	// And the mode is gone from it: the task-approach section moved to the
	// turn lane, so there is nothing left for a switch to rewrite.
	t.false(prompts[0].includes('## CURRENT MODE'));
	t.false(prompts[0].includes('TASK APPROACH'));
	// Moved, not dropped. Every surface that builds this prompt has to add
	// `modeTurnContext` to its turn block, or the model loses the guidance
	// entirely — the pairing these two assertions exist to pin.
	t.true(planBlock.includes('TASK APPROACH'));
});

test('promptLanes is on when the config does not set it', t => {
	const p = project(t, undefined);
	const tools = ['read_file', 'write_file', 'execute_bash', 'git_commit'];

	const prompts = p.session(() =>
		MODES.map(mode => buildSystemPrompt(mode, TUNE_DEFAULTS, tools)),
	);

	t.is(new Set(prompts).size, 1);
});

test('without promptLanes the system prompt still differs per mode', t => {
	const p = project(t, false);
	const tools = ['read_file', 'write_file', 'execute_bash', 'git_commit'];

	const prompts = p.session(() =>
		MODES.map(mode => buildSystemPrompt(mode, TUNE_DEFAULTS, tools)),
	);

	// This is the cost the flag removes: five modes, five prompts, and the
	// difference sits near the top where it invalidates everything after it.
	t.is(new Set(prompts).size, MODES.length);
});

test('modeTurnContext carries the mode and its guidance, and only under the flag', t => {
	const off = project(t, false);
	off.session(() => {
		t.is(modeTurnContext('plan', TUNE_DEFAULTS, ['read_file', 'write_plan']), '');
	});

	const on = project(t, true);
	on.session(() => {
		const block = modeTurnContext('plan', TUNE_DEFAULTS, [
			'read_file',
			'write_plan',
		]);
		t.true(block.includes('## CURRENT MODE: plan'));
		// The model has to be told the list it can see is not the list it may
		// use, or a masked tool looks available right up to the refusal.
		t.true(block.includes('is refused'));
		// The guidance itself, not just a label: it is the same section the
		// system prompt used to carry, so the model is told no less than before.
		t.true(block.includes('TASK APPROACH — PLANNING MODE'));

		const architect = modeTurnContext('architect', TUNE_DEFAULTS, [
			'read_file',
		]);
		t.true(architect.includes('## CURRENT MODE: architect'));
		t.true(architect.includes('TASK APPROACH — ARCHITECT MODE'));

		// A profile with no write_plan gets the read-only plan variant, the
		// same fallback buildSystemPrompt applied.
		t.true(
			modeTurnContext('plan', TUNE_DEFAULTS, ['read_file']).includes(
				'TASK APPROACH',
			),
		);
	});
});

// ============================================================================
// Part B — the tool schemas stop depending on the mode
// ============================================================================

test('getOfferedToolNames is the same in every mode and keeps registry order', t => {
	const manager = new ToolManager();
	const offered = manager.getOfferedToolNames(undefined, [], undefined);

	t.deepEqual(
		offered,
		manager.getToolNames().filter(name => offered.includes(name)),
		'offered follows the registry order the request is built in',
	);

	// `getAvailableToolNames` keeps carrying the mode — it is the enforcement
	// list — and the offered set must be a superset of every mode's, or
	// masking would hide a tool the mode actually permits.
	const offeredSet = new Set(offered);
	for (const mode of MODES) {
		const permitted = manager.getAvailableToolNames(undefined, mode, []);
		const missing = permitted.filter(name => !offeredSet.has(name));
		t.deepEqual(missing, [], `${mode} permits tools the request never offers`);
	}

	t.true(offered.includes('write_file'));
	t.true(offered.includes('write_plan'), 'offered in every mode, refused outside plan');
	t.false(
		manager.getAvailableToolNames(undefined, 'plan', []).includes('write_file'),
		'plan mode still does not permit write_file',
	);
	t.false(
		manager
			.getAvailableToolNames(undefined, 'architect', [])
			.includes('git_commit'),
		'architect still does not permit git_commit',
	);
});

test('getOfferedToolNames still honours the profile and the disable list', t => {
	const manager = new ToolManager();
	const minimal: TuneConfig = {
		enabled: true,
		toolProfile: 'minimal',
		aggressiveCompact: false,
	};

	const offered = manager.getOfferedToolNames(minimal, [], undefined);
	t.true(offered.includes('read_file'));
	const offeredSet = new Set(offered);
	for (const mode of MODES) {
		const permitted = manager.getAvailableToolNames(minimal, mode, []);
		t.deepEqual(
			permitted.filter(name => !offeredSet.has(name)),
			[],
			`${mode} permits tools the minimal profile never offers`,
		);
	}
	t.false(offered.includes('fetch_url'), 'the minimal profile still applies');

	t.false(
		manager.getOfferedToolNames(minimal, ['read_file']).includes('read_file'),
		'disabledTools still applies',
	);

	// The profile array is module-level and shared; handing it out unguarded
	// would let a caller's append leak into every later lookup.
	const first = manager.getOfferedToolNames(minimal, [], undefined);
	first.push('leaked_tool');
	t.false(
		manager.getOfferedToolNames(minimal, [], undefined).includes('leaked_tool'),
	);
});

// ============================================================================
// The point of all of it: what the prefix tracker reports across a switch
// ============================================================================

/** The request a turn in `mode` would send, as PR 1's tracker sees it. */
async function fingerprintTurn(
	manager: ToolManager,
	mode: DevelopmentMode,
	lanes: boolean,
) {
	const availableNames = manager.getAvailableToolNames(undefined, mode, []);
	const offeredNames = lanes
		? manager.getOfferedToolNames(undefined, [])
		: availableNames;
	return fingerprintPrompt(
		buildSystemPrompt(mode, TUNE_DEFAULTS, offeredNames),
		manager.getFilteredTools(offeredNames),
		[{role: 'user', content: 'first turn'}],
	);
}

test('promptLanes: switching mode leaves the request append-only', async t => {
	const p = project(t, true);
	const manager = new ToolManager();

	const [normal, plan, back] = await p.session(() =>
		Promise.all([
			fingerprintTurn(manager, 'normal', true),
			fingerprintTurn(manager, 'plan', true),
			fingerprintTurn(manager, 'architect', true),
		]),
	);

	// Neither the system block nor the schema array moved, so a Shift+Tab adds
	// to the cached prefix instead of throwing it away.
	t.deepEqual(comparePromptFingerprints(normal, plan), {
		kind: 'append-only',
		reusedMessages: 1,
	});
	t.deepEqual(comparePromptFingerprints(plan, back), {
		kind: 'append-only',
		reusedMessages: 1,
	});
});

test('without promptLanes switching mode reports system-changed', async t => {
	const p = project(t, false);
	const manager = new ToolManager();

	const [normal, plan] = await p.session(() =>
		Promise.all([
			fingerprintTurn(manager, 'normal', false),
			fingerprintTurn(manager, 'plan', false),
		]),
	);

	// The prompt is checked before the tools, so this is what one keypress
	// costs today: the whole prefill, and another one on the way back.
	t.deepEqual(comparePromptFingerprints(normal, plan), {
		kind: 'system-changed',
	});
});

// ============================================================================
// Compaction must not take the mode with it
// ============================================================================

/** A plan-mode turn followed by a tool loop long enough to compact. */
function planTurnWithToolLoop(block: string): Message[] {
	const messages: Message[] = [
		{role: 'user', content: appendTurnContext('audit the repo', [block])},
	];
	for (let index = 0; index < 6; index++) {
		messages.push({role: 'assistant', content: `reading file ${index}`});
		messages.push({
			role: 'tool',
			content: `contents of file ${index}`,
		} as Message);
	}
	return messages;
}

const testTokenizer = {
	countTokens: (value: unknown) =>
		Math.ceil(JSON.stringify(value).length / 4),
} as never;

test('compaction strips the mode block, which is why it has to be restated', t => {
	const p = project(t, true);

	p.session(() => {
		const block = modeTurnContext('plan', TUNE_DEFAULTS, [
			'read_file',
			'write_plan',
		]);
		const messages = planTurnWithToolLoop(block);
		t.true(
			messages.map(m => m.content).join('\n').includes('CURRENT MODE: plan'),
			'the turn starts out carrying the mode',
		);

		// `keepRecent` is 2 model-facing messages, so in a tool loop the tail is
		// assistant/tool rows and the user message carrying the block falls into
		// the compressible segment.
		const {compressedMessages} = compressMessages(messages, testTokenizer, {
			mode: 'default',
		});
		const compacted = compressedMessages.map(m => m.content).join('\n');
		t.false(compacted.includes('CURRENT MODE: plan'), 'the mode is gone');
		t.false(compacted.includes('TASK APPROACH'), 'the guidance is gone too');

		// Which is what the engine's `postCompactionContext` hook is for: the
		// write tools stay offered all turn, so the model has to keep being told
		// they are refused.
		const restated = restateTurnContext(compressedMessages, [block])
			.map(m => m.content)
			.join('\n');
		t.true(restated.includes('CURRENT MODE: plan'), 'mode restated');
		t.true(restated.includes('TASK APPROACH — PLANNING MODE'), 'guidance back');
	});
});

test('restateTurnContext puts the mode on the last user message, once', t => {
	const p = project(t, true);

	p.session(() => {
		const block = modeTurnContext('plan', TUNE_DEFAULTS, ['read_file']);
		const compacted: Message[] = [
			{role: 'user', content: '<conversation-summary>earlier</conversation-summary>'},
			{role: 'assistant', content: 'still working'},
			{role: 'tool', content: 'a file'} as Message,
		];

		const restated = restateTurnContext(compacted, [block]);
		// On the user message, not appended as a new row: a row between the
		// assistant's tool_calls and its results would break that pairing.
		t.is(restated.length, compacted.length);
		t.true(restated[0].content.includes('CURRENT MODE: plan'));
		t.is(restated[1].content, 'still working');
		t.is(
			restated[0].content.match(/CURRENT MODE/g)?.length,
			1,
			'stated once, not stacked',
		);
		// The user's own words survive in front of the block.
		t.true(restated[0].content.startsWith('<conversation-summary>'));
	});
});

test('restateTurnContext leaves a message that still carries its own block', t => {
	const p = project(t, true);

	p.session(() => {
		const block = modeTurnContext('plan', TUNE_DEFAULTS, ['read_file']);
		// Compaction keeps the most recent messages untouched, so the turn's own
		// user message can come back through with its block intact.
		const kept: Message[] = [
			{role: 'user', content: appendTurnContext('go', [block])},
			{role: 'assistant', content: 'still working'},
		];

		const restated = restateTurnContext(kept, [block]);
		t.deepEqual(restated, kept, 'untouched');
		t.is(
			restated[0].content.match(/CURRENT MODE/g)?.length,
			1,
			'the mode is stated once, not twice',
		);
		// And again on a second compaction in the same turn: still once.
		t.is(
			restateTurnContext(restated, [block])[0].content.match(/CURRENT MODE/g)
				?.length,
			1,
		);
	});
});

test('restateTurnContext is a no-op without the flag, and with nothing to say', t => {
	const off = project(t, false);

	off.session(() => {
		const messages: Message[] = [{role: 'user', content: 'hello'}];
		// `modeTurnContext` returns '' with the flag off, so the hook feeds the
		// helper nothing and history is left exactly as it was.
		t.deepEqual(
			restateTurnContext(messages, [modeTurnContext('plan', TUNE_DEFAULTS, [])]),
			messages,
		);
		t.deepEqual(restateTurnContext(messages, [undefined]), messages);
		t.deepEqual(restateTurnContext(messages, ['   ']), messages);
		t.deepEqual(restateTurnContext(messages, []), messages);
	});

	// Nothing to attach it to: an assistant-only tail is returned unchanged
	// rather than growing a synthetic user row.
	const on = project(t, true);
	on.session(() => {
		const block = modeTurnContext('plan', TUNE_DEFAULTS, ['read_file']);
		const noUser: Message[] = [{role: 'assistant', content: 'thinking'}];
		t.deepEqual(restateTurnContext(noUser, [block]), noUser);
	});
});

// ============================================================================
// The date, and the two points that are allowed to unfreeze
// ============================================================================

test('promptLanes freezes the date, which a session crossing midnight needs', t => {
	const p = project(t, true);
	const setClock = pinClock(t);

	setClock('2026-03-10T23:59:00');
	p.session(() => {
		const before = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		t.true(before.includes('2026-03-10'), 'the day the session started');

		// A long session crossing midnight would otherwise rewrite the
		// system block for a fact the model has no use for mid-conversation.
		setClock('2026-03-11T00:01:00');
		const after = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		t.is(after, before);
		t.false(after.includes('2026-03-11'));
	});

	// A new session reports the new day.
	p.session(() => {
		t.true(
			buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']).includes(
				'2026-03-11',
			),
		);
	});
});

test('without promptLanes the date rolls over mid-session', t => {
	const p = project(t, false);
	const setClock = pinClock(t);

	p.session(() => {
		setClock('2026-03-10T23:59:00');
		t.true(
			buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']).includes(
				'2026-03-10',
			),
		);
		setClock('2026-03-11T00:01:00');
		t.true(
			buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']).includes(
				'2026-03-11',
			),
		);
	});
});

test('resetFrozenPromptInputs picks up an edit the session had frozen', t => {
	const p = project(t, true);
	p.writeAgentsMd('first revision');

	p.session(() => {
		const first = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		t.true(first.includes('first revision'));

		p.writeAgentsMd('second revision');
		t.is(
			buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']),
			first,
			'still frozen',
		);

		// What `/init` calls after rewriting the file, and `/clear` after
		// dropping the history the prefix was built over.
		resetFrozenPromptInputs();
		const after = buildSystemPrompt('normal', TUNE_DEFAULTS, ['read_file']);
		t.not(after, first);
		t.true(after.includes('second revision'));
	});
});
