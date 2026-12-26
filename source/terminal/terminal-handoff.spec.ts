import test from 'ava';
import {
	registerTerminalHandoff,
	withTerminalHandedOff,
} from './terminal-handoff';

console.log('\nterminal-handoff.spec.ts');

test.afterEach(() => registerTerminalHandoff(null));

test('withTerminalHandedOff releases before and reclaims after', t => {
	const calls: string[] = [];
	registerTerminalHandoff({
		release: () => calls.push('release'),
		reclaim: () => calls.push('reclaim'),
	});

	t.is(
		withTerminalHandedOff(() => {
			calls.push('run');
			return 42;
		}),
		42,
	);
	t.deepEqual(calls, ['release', 'run', 'reclaim']);
});

test('withTerminalHandedOff reclaims when the child fails', t => {
	const calls: string[] = [];
	registerTerminalHandoff({
		release: () => calls.push('release'),
		reclaim: () => calls.push('reclaim'),
	});

	t.throws(() =>
		withTerminalHandedOff(() => {
			throw new Error('editor failed');
		}),
	);
	t.deepEqual(calls, ['release', 'reclaim']);
});

test('withTerminalHandedOff just runs without a registration', t => {
	t.is(
		withTerminalHandedOff(() => 'ran'),
		'ran',
	);
});
