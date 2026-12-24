import test from 'ava';
import type {LLMClient} from '@/types/core';
import {
	notifyError,
	notifyInfo,
	notifyWarning,
	setMessageQueueSink,
} from '@/utils/message-queue-core';
import {logQueuedProblems, prepareDaemonSession} from './entry-setup';

test('daemon session sets the auto-commit client and loads plugins as trusted', async t => {
	const client = {} as LLMClient;
	const calls: string[] = [];
	let committedWith: LLMClient | null = null;
	await prepareDaemonSession(client, {
		setAutoCommitClient: value => {
			committedWith = value;
			calls.push('client');
		},
		loadPlugins: async trusted => {
			calls.push(`plugins:${trusted}`);
		},
	});
	t.is(committedWith, client);
	t.deepEqual(calls, ['client', 'plugins:true']);
});

test.serial('queued errors and warnings reach the daemon log', t => {
	const originalError = console.error;
	const logged: unknown[] = [];
	console.error = (...args: unknown[]) => logged.push(...args);
	try {
		logQueuedProblems();
		notifyError('Invalid subscribe block');
		notifyWarning('Unknown setting');
		notifyInfo('All good');
	} finally {
		console.error = originalError;
		setMessageQueueSink(null);
	}
	t.deepEqual(logged, ['Invalid subscribe block', 'Unknown setting']);
});
