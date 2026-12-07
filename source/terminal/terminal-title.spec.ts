import test from 'ava';
import {
	createTerminalTitleController,
	formatTerminalTitle,
	sanitizeTitleText,
} from './terminal-title';

test('sanitizeTitleText strips control characters and collapses whitespace', t => {
	t.is(
		sanitizeTitleText('my\x1b[31m-app\x07\n\tname'),
		'my [31m-app name',
	);
	t.is(sanitizeTitleText('  hello   world  '), 'hello world');
});

test('formatTerminalTitle formats label and state', t => {
	t.is(
		formatTerminalTitle('my-app', 'working'),
		'nanocoder: my-app (working)',
	);
	t.is(
		formatTerminalTitle('my-app', 'needs approval'),
		'nanocoder: my-app (needs approval)',
	);
	t.is(formatTerminalTitle('   ', 'idle'), 'nanocoder (idle)');
});

test('controller pushes, updates with dedupe, and restores on TTY', t => {
	const writes: string[] = [];
	const controller = createTerminalTitleController({
		isTTY: true,
		enabled: true,
		write: seq => writes.push(seq),
	});

	controller.push();
	controller.push(); // idempotent
	controller.update('my-app', 'working');
	controller.update('my-app', 'working'); // deduped
	controller.update('my-app', 'needs approval');
	controller.restore();
	controller.restore(); // idempotent

	t.deepEqual(writes, [
		'\x1b[22;2t',
		'\x1b]2;nanocoder: my-app (working)\x07',
		'\x1b]2;nanocoder: my-app (needs approval)\x07',
		'\x1b[23;2t',
	]);
});

test('controller emits nothing when disabled or not a TTY', t => {
	const disabledWrites: string[] = [];
	const disabled = createTerminalTitleController({
		isTTY: true,
		enabled: false,
		write: seq => disabledWrites.push(seq),
	});
	disabled.push();
	disabled.update('my-app', 'idle');
	disabled.restore();
	t.deepEqual(disabledWrites, []);

	const nonTtyWrites: string[] = [];
	const nonTty = createTerminalTitleController({
		isTTY: false,
		enabled: true,
		write: seq => nonTtyWrites.push(seq),
	});
	nonTty.push();
	nonTty.update('my-app', 'idle');
	nonTty.restore();
	t.deepEqual(nonTtyWrites, []);
});
