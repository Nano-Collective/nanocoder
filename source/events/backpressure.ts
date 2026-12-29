/**
 * Backpressure protections for the event router, wrapped around an inner
 * dispatcher. Two protections, both default-on:
 *
 *   1. Per-subscription concurrency cap = 1. If an event arrives while a
 *      previous run for the same subscription is in flight, drop the new
 *      one. Stops a `git pull` (1000 file-change events in 200ms) from
 *      blowing up into 1000 parallel subagent runs. `file.ai-comment` events
 *      are the exception: each one is a request the user typed and is only
 *      reported once, so they wait their turn instead.
 *
 *   2. Trailing-edge debounce, 500ms, applied to `file.changed` events
 *      only. Events within the window reset the timer; on expiry, the most
 *      recent event is dispatched once. Cron and future kinds opt in as
 *      they prove noisy.
 *
 * Per the plan, neither protection has v1 config knobs (debounceMs is
 * available here only as a testing seam).
 *
 * See `agents/2026-05-20-skills-unification-plan.md` step 11.
 */

import {formatError} from '@/utils/error-formatter';
import type {SubscriptionDispatcher} from './event-router';
import type {
	Event,
	FileAiCommentEvent,
	Subscription,
	SubscriptionId,
} from './types';

export interface BackpressureOptions {
	/** Override the trailing-edge debounce window. Defaults to 500ms. */
	debounceMs?: number;
	/**
	 * Called when an event is dropped because a previous run for the same
	 * subscription is in flight. Hook is for telemetry / debug-level logs.
	 */
	onDrop?: (subscription: Subscription, event: Event) => void;
	/**
	 * Bring a `file.ai-comment` event that waited behind another run up to
	 * date, or return null when its marker is gone: the earlier run may have
	 * edited the file, or resolved both markers at once.
	 */
	refreshAiComment?: (
		event: FileAiCommentEvent,
	) => Promise<FileAiCommentEvent | null>;
}

const DEFAULT_DEBOUNCE_MS = 500;

/** Markers waiting per subscription, so a branch switch cannot queue forever. */
const MAX_QUEUED_AI_COMMENTS = 50;

export class BackpressureDispatcher implements SubscriptionDispatcher {
	private disposed = false;
	private readonly inFlight: Set<SubscriptionId> = new Set();
	private readonly debouncers: Map<SubscriptionId, NodeJS.Timeout> = new Map();
	private readonly pendingEvents: Map<
		SubscriptionId,
		{sub: Subscription; event: Event}
	> = new Map();
	private readonly aiCommentQueues: Map<SubscriptionId, FileAiCommentEvent[]> =
		new Map();

	constructor(
		private readonly inner: SubscriptionDispatcher,
		private readonly options: BackpressureOptions = {},
	) {}

	dispatch(sub: Subscription, event: Event): void | Promise<void> {
		if (this.disposed) return;
		if (event.kind === 'file.changed') {
			this.scheduleDebounced(sub, event);
			return;
		}
		return this.dispatchImmediate(sub, event);
	}

	private scheduleDebounced(sub: Subscription, event: Event): void {
		this.pendingEvents.set(sub.id, {sub, event});
		const existing = this.debouncers.get(sub.id);
		if (existing) clearTimeout(existing);

		const timer = setTimeout(() => {
			this.debouncers.delete(sub.id);
			const pending = this.pendingEvents.get(sub.id);
			if (pending) {
				this.pendingEvents.delete(sub.id);
				// Runs from a timer, after emit() has returned, so nothing upstream
				// awaits it: a rejection here would be unhandled.
				this.dispatchImmediate(pending.sub, pending.event).catch(error => {
					console.error(
						`Subscription "${pending.sub.id}" failed on ${pending.event.kind}: ${formatError(error)}`,
					);
				});
			}
		}, this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
		this.debouncers.set(sub.id, timer);
	}

	private async dispatchImmediate(
		sub: Subscription,
		event: Event,
	): Promise<void> {
		if (this.inFlight.has(sub.id)) {
			if (event.kind !== 'file.ai-comment' || !this.enqueue(sub, event)) {
				this.options.onDrop?.(sub, event);
			}
			return;
		}
		this.inFlight.add(sub.id);
		try {
			await this.inner.dispatch(sub, event);
		} finally {
			void this.drainAiComments(sub);
		}
	}

	private enqueue(sub: Subscription, event: FileAiCommentEvent): boolean {
		const queue = this.aiCommentQueues.get(sub.id) ?? [];
		if (queue.length >= MAX_QUEUED_AI_COMMENTS) return false;
		queue.push(event);
		this.aiCommentQueues.set(sub.id, queue);
		return true;
	}

	/** Run the markers that waited, one at a time, then free the subscription. */
	private async drainAiComments(sub: Subscription): Promise<void> {
		for (;;) {
			const queued = this.aiCommentQueues.get(sub.id)?.shift();
			if (!queued) break;
			try {
				const event = this.options.refreshAiComment
					? await this.options.refreshAiComment(queued)
					: queued;
				if (event && !this.disposed) await this.inner.dispatch(sub, event);
			} catch (error) {
				console.error(
					`Subscription "${sub.id}" failed on ${queued.kind}: ${formatError(error)}`,
				);
			}
		}
		this.aiCommentQueues.delete(sub.id);
		this.inFlight.delete(sub.id);
	}

	/**
	 * Clear pending debouncers. The daemon calls this on shutdown so timers
	 * don't keep the event loop alive, and reject new events. In-flight runs
	 * are not interrupted (they're the inner dispatcher's responsibility).
	 */
	dispose(): void {
		this.disposed = true;
		for (const timer of this.debouncers.values()) clearTimeout(timer);
		this.debouncers.clear();
		this.pendingEvents.clear();
		this.aiCommentQueues.clear();
	}
}
