import test from 'ava';
import {
	buildTerminalTitleSequence,
	createTerminalTitleController,
	formatTerminalTitle,
	isTerminalTitleSupported,
	MAX_TERMINAL_TITLE_LENGTH,
	POP_TITLE_SEQUENCE,
	PUSH_TITLE_SEQUENCE,
	resolveTerminalTitleEnabled,
	sanitizeTerminalTitleText,
	TERMINAL_TITLE_ENV,
} from './terminal-title';

test('formatTerminalTitle shows the project and the short state', t => {
	t.is(formatTerminalTitle('my-app', 'idle'), 'nanocoder: my-app');
	t.is(formatTerminalTitle('my-app', 'working'), 'nanocoder: my-app (working)');
	t.is(
		formatTerminalTitle('my-app', 'needs-approval'),
		'nanocoder: my-app (approval)',
	);
	t.is(
		formatTerminalTitle('my-app', 'needs-answer'),
		'nanocoder: my-app (question)',
	);
});

test('formatTerminalTitle falls back to the bare prefix for an empty name', t => {
	t.is(formatTerminalTitle('', 'idle'), 'nanocoder');
	t.is(formatTerminalTitle('   ', 'working'), 'nanocoder (working)');
});

test('sanitizeTerminalTitleText strips control characters and collapses space', t => {
	t.is(
		sanitizeTerminalTitleText('my\u0007app\u001b]2;pwned\u0007'),
		'my app ]2;pwned',
	);
	t.is(sanitizeTerminalTitleText('  two\n\nlines\t '), 'two lines');
	t.is(sanitizeTerminalTitleText('\u009b31mred'), '31mred');
});

test('formatTerminalTitle truncates the name, never the state', t => {
	const title = formatTerminalTitle('a'.repeat(200), 'needs-approval');
	t.true(title.length <= MAX_TERMINAL_TITLE_LENGTH);
	t.true(title.endsWith(' (approval)'));
	t.true(title.includes('…'));
});

test('formatTerminalTitle does not split a surrogate pair', t => {
	const title = formatTerminalTitle(`${'a'.repeat(36)}😀`, 'idle');
	t.true(title.length <= MAX_TERMINAL_TITLE_LENGTH);
	t.false(title.includes('\ud83d'));
});

test('buildTerminalTitleSequence uses OSC 2 terminated by BEL', t => {
	t.is(
		buildTerminalTitleSequence('nanocoder: my-app'),
		'\u001b]2;nanocoder: my-app\u0007',
	);
});

test('isTerminalTitleSupported skips non-TTY, dumb, and multiplexers', t => {
	t.true(isTerminalTitleSupported(true, {TERM: 'xterm-256color'}));
	t.true(isTerminalTitleSupported(true, {}));
	t.false(isTerminalTitleSupported(false, {TERM: 'xterm-256color'}));
	t.false(isTerminalTitleSupported(true, {TERM: 'dumb'}));
	t.false(isTerminalTitleSupported(true, {TERM: 'xterm', TMUX: '/tmp/tmux'}));
	t.false(isTerminalTitleSupported(true, {TERM: 'xterm', STY: '123.pts'}));
	t.false(
		isTerminalTitleSupported(true, {TERM: 'screen-256color'}),
	);
});

test('an explicit enable lets a multiplexer through', t => {
	t.true(
		isTerminalTitleSupported(
			true,
			{TERM: 'screen-256color', TMUX: '/tmp/tmux'},
			true,
		),
	);
});

test('resolveTerminalTitleEnabled defaults to on for a capable TTY', t => {
	t.true(
		resolveTerminalTitleEnabled({
			env: {TERM: 'xterm-256color'},
			isTTY: true,
		}),
	);
});

test('resolveTerminalTitleEnabled honours config, env, and --no-title', t => {
	const base = {env: {TERM: 'xterm-256color'}, isTTY: true};
	t.false(resolveTerminalTitleEnabled({...base, configured: false}));
	t.false(
		resolveTerminalTitleEnabled({
			...base,
			env: {...base.env, [TERMINAL_TITLE_ENV]: '0'},
		}),
	);
	t.false(
		resolveTerminalTitleEnabled({
			...base,
			env: {...base.env, [TERMINAL_TITLE_ENV]: '1'},
			noTitle: true,
		}),
	);
	// The env override beats the config value in both directions.
	t.true(
		resolveTerminalTitleEnabled({
			...base,
			configured: false,
			env: {...base.env, [TERMINAL_TITLE_ENV]: 'on'},
		}),
	);
});

test('resolveTerminalTitleEnabled never writes to a redirected stream', t => {
	t.false(
		resolveTerminalTitleEnabled({
			env: {TERM: 'xterm-256color', [TERMINAL_TITLE_ENV]: '1'},
			isTTY: false,
		}),
	);
});

test('controller pushes once, dedupes, and restores once', t => {
	const writes: string[] = [];
	const controller = createTerminalTitleController({
		write: data => writes.push(data),
	});

	controller.update('my-app', 'idle');
	controller.update('my-app', 'idle');
	controller.update('my-app', 'working');
	controller.restore();
	controller.restore();

	t.deepEqual(writes, [
		PUSH_TITLE_SEQUENCE,
		buildTerminalTitleSequence('nanocoder: my-app'),
		buildTerminalTitleSequence('nanocoder: my-app (working)'),
		POP_TITLE_SEQUENCE,
	]);
});

test('controller writes nothing when restored without an update', t => {
	const writes: string[] = [];
	const controller = createTerminalTitleController({
		write: data => writes.push(data),
	});
	controller.restore();
	t.deepEqual(writes, []);
});
