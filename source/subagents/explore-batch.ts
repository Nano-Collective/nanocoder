import {AsyncLocalStorage} from 'node:async_hooks';
import type {ToolCall} from '@/types/core';

interface ExploreScope {
	queue: {tail: Promise<void>};
	previous: Promise<void>;
	local: boolean;
}

const scope = new AsyncLocalStorage<ExploreScope>();

export function inExploreBatch(): boolean {
	return scope.getStore() !== undefined;
}

export function runExploreBatch<T>(
	calls: ToolCall[],
	run: (call: ToolCall) => Promise<T>,
): Promise<PromiseSettledResult<T>[]> {
	const queue = {tail: Promise.resolve()};
	let previous = Promise.resolve();
	const jobs = calls.map(call => {
		const job = scope.run({queue, previous, local: false}, () => run(call));
		previous = Promise.allSettled([previous, job]).then(() => {});
		return job;
	});
	return Promise.allSettled(jobs);
}

// Model requests can overlap. Local tools and their policy hooks share the
// workspace, so keep them serial, including on cancellation or a veto.
export function serialExploreStep<T>(
	run: () => Promise<T>,
	afterPrevious = false,
): Promise<T> {
	const current = scope.getStore();
	if (!current || current.local) return run();
	if (afterPrevious) {
		return current.previous.then(() => serialExploreStep(run));
	}
	const step = current.queue.tail.then(() =>
		scope.run({...current, local: true}, run),
	);
	current.queue.tail = step.then(
		() => {},
		() => {},
	);
	return step;
}
