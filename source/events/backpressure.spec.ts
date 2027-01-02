import test from 'ava';
import {BackpressureDispatcher} from './backpressure';
import type {SubscriptionDispatcher} from './event-router';
import type {Event, FileAiCommentEvent, Subscription} from './types';

console.log(`\nbackpressure.spec.ts`);

function recording(
	delayMs = 0,
): SubscriptionDispatcher & {
	calls: Array<{sub: Subscription; event: Event}>;
} {
	const calls: Array<{sub: Subscription; event: Event}> = [];
	return {
		calls,
		async dispatch(sub, event) {
			calls.push({sub, event});
			if (delayMs > 0) {
				await new Promise(r => setTimeout(r, delayMs));
			}
		},
	};
}

function fileSub(id: string): Subscription {
	return {
		id,
		kind: 'file.changed',
		target: {kind: 'agent', name: 'docs'},
		source: 'frontmatter',
		ownerSkill: 'docs',
	};
}

function cronSub(id: string): Subscription {
	return {
		id,
		kind: 'schedule.cron',
		target: {kind: 'command', name: 'weekly'},
		source: 'manifest',
		ownerSkill: 'reports',
	};
}

function fileEvent(file: string): Event {
	return {kind: 'file.changed', payload: {file, eventKind: 'change'}, at: Date.now()};
}

function cronEvent(cron: string): Event {
	return {kind: 'schedule.cron', payload: {cron}, at: Date.now()};
}

const DEBOUNCE = 30;

test.serial('debounces file.changed: only the last event in a burst fires', async t => {
	const inner = recording();
	const bp = new BackpressureDispatcher(inner, {debounceMs: DEBOUNCE});

	for (const file of ['a.md', 'b.md', 'c.md']) {
		void bp.dispatch(fileSub('s1'), fileEvent(file));
	}
	await new Promise(r => setTimeout(r, DEBOUNCE + 20));

	t.is(inner.calls.length, 1);
	if (inner.calls[0]?.event.kind === 'file.changed') {
		t.is(inner.calls[0].event.payload.file, 'c.md');
	}
	bp.dispose();
});

test.serial('cron events skip the debouncer and dispatch immediately', async t => {
	const inner = recording();
	const bp = new BackpressureDispatcher(inner, {debounceMs: DEBOUNCE});

	await bp.dispatch(cronSub('s1'), cronEvent('* * * * *'));
	t.is(inner.calls.length, 1);
	bp.dispose();
});

test.serial('per-subscription concurrency cap drops events while in flight', async t => {
	const inner = recording(80);
	const bp = new BackpressureDispatcher(inner, {debounceMs: DEBOUNCE});
	const dropped: Array<{sub: Subscription; event: Event}> = [];
	const bpWithDrop = new BackpressureDispatcher(inner, {
		debounceMs: DEBOUNCE,
		onDrop: (sub, event) => dropped.push({sub, event}),
	});

	// Fire one event, await it kicking off, then immediately fire a second.
	void bpWithDrop.dispatch(cronSub('s1'), cronEvent('a'));
	await new Promise(r => setTimeout(r, 10));
	await bpWithDrop.dispatch(cronSub('s1'), cronEvent('b'));

	t.is(dropped.length, 1);
	t.is(inner.calls.length, 1);

	// Wait for first run to settle, then send another - this one should land.
	await new Promise(r => setTimeout(r, 100));
	await bpWithDrop.dispatch(cronSub('s1'), cronEvent('c'));
	t.is(inner.calls.length, 2);

	bp.dispose();
	bpWithDrop.dispose();
});

test.serial('different subscriptions debounce independently', async t => {
	const inner = recording();
	const bp = new BackpressureDispatcher(inner, {debounceMs: DEBOUNCE});

	void bp.dispatch(fileSub('a'), fileEvent('x.md'));
	void bp.dispatch(fileSub('b'), fileEvent('y.md'));
	await new Promise(r => setTimeout(r, DEBOUNCE + 20));

	t.is(inner.calls.length, 2);
	const ids = inner.calls.map(c => c.sub.id).sort();
	t.deepEqual(ids, ['a', 'b']);
	bp.dispose();
});

test.serial('dispose cancels pending debounce timers', async t => {
	const inner = recording();
	const bp = new BackpressureDispatcher(inner, {debounceMs: DEBOUNCE});

	void bp.dispatch(fileSub('s1'), fileEvent('a.md'));
	bp.dispose();
	await new Promise(r => setTimeout(r, DEBOUNCE + 20));

	t.is(inner.calls.length, 0);
});

test.serial('dispose rejects new cron and file events', async t => {
	const inner = recording();
	const bp = new BackpressureDispatcher(inner, {debounceMs: DEBOUNCE});
	bp.dispose();
	await bp.dispatch(cronSub('cron'), cronEvent('* * * * *'));
	await bp.dispatch(fileSub('file'), fileEvent('a.md'));
	await new Promise(resolve => setTimeout(resolve, DEBOUNCE + 20));
	t.is(inner.calls.length, 0);
});

function aiCommentSub(id: string): Subscription {
	return {
		id,
		kind: 'file.ai-comment',
		target: {kind: 'agent', name: 'fixer'},
		source: 'frontmatter',
		ownerSkill: 'fixer',
	};
}

function aiCommentEvent(comment: string): FileAiCommentEvent {
	return {
		kind: 'file.ai-comment',
		payload: {file: 'a.ts', comment, marker: 'AI!', line: 1, context: ''},
		at: Date.now(),
	};
}

test.serial('AI comments wait for the run in flight and then run in order', async t => {
	const order: string[] = [];
	const dropped: Event[] = [];
	const bp = new BackpressureDispatcher(
		{
			async dispatch(_sub, event) {
				const {comment} = (event as FileAiCommentEvent).payload;
				order.push(`start ${comment}`);
				await new Promise(r => setTimeout(r, 10));
				order.push(`end ${comment}`);
				if (comment === 'two') throw new Error('run failed');
			},
		},
		{onDrop: (_sub, event) => dropped.push(event)},
	);
	const sub = aiCommentSub('s1');
	for (const comment of ['one', 'two', 'three']) {
		void bp.dispatch(sub, aiCommentEvent(comment));
	}
	await new Promise(r => setTimeout(r, 100));

	t.deepEqual(order, [
		'start one',
		'end one',
		'start two',
		'end two',
		'start three',
		'end three',
	]);
	t.is(dropped.length, 0);

	// The subscription is free again afterwards.
	await bp.dispatch(sub, aiCommentEvent('four'));
	t.is(order.at(-1), 'end four');
	bp.dispose();
});

test.serial('a waiting AI comment is refreshed first, and skipped once its marker is gone', async t => {
	const inner = recording(10);
	const bp = new BackpressureDispatcher(inner, {
		refreshAiComment: async event =>
			event.payload.comment === 'gone'
				? null
				: {...event, payload: {...event.payload, line: 5}},
	});
	const sub = aiCommentSub('s1');
	for (const comment of ['first', 'gone', 'moved']) {
		void bp.dispatch(sub, aiCommentEvent(comment));
	}
	await new Promise(r => setTimeout(r, 80));

	t.deepEqual(
		inner.calls.map(({event}) => {
			const {comment, line} = (event as FileAiCommentEvent).payload;
			return [comment, line];
		}),
		[
			['first', 1],
			['moved', 5],
		],
	);
	bp.dispose();
});

test.serial('dispose discards waiting AI comments, and the queue is bounded', async t => {
	const inner = recording(20);
	let dropped = 0;
	const bp = new BackpressureDispatcher(inner, {onDrop: () => dropped++});
	for (let i = 0; i < 60; i++) {
		void bp.dispatch(aiCommentSub('s1'), aiCommentEvent(`c${i}`));
	}
	t.is(dropped, 9, 'one running, 50 waiting');
	bp.dispose();
	await new Promise(r => setTimeout(r, 60));
	t.is(inner.calls.length, 1);
});
