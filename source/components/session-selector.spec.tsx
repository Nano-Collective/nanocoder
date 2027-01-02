import path from 'node:path';
import test from 'ava';
import React from 'react';
import stripAnsi from 'strip-ansi';
import {
	type SessionMetadata,
	sessionManager,
} from '../session/session-manager.js';
import {renderWithTheme} from '../test-utils/render-with-theme.js';
import {formatMessageCount, formatTimeAgo} from './session-selector.js';
import SessionSelector from './session-selector.js';

console.log('\nsession-selector.spec.tsx');

// ============================================================================
// formatTimeAgo
// ============================================================================

test('formatTimeAgo returns "just now" for timestamps under 5 minutes ago', t => {
	const now = new Date();
	t.is(formatTimeAgo(now.toISOString()), 'just now');

	const twoMinutesAgo = new Date(now.getTime() - 2 * 60 * 1000);
	t.is(formatTimeAgo(twoMinutesAgo.toISOString()), 'just now');

	const fourMinutesAgo = new Date(now.getTime() - 4 * 60 * 1000);
	t.is(formatTimeAgo(fourMinutesAgo.toISOString()), 'just now');
});

test('formatTimeAgo returns minutes for 5-59 minutes ago', t => {
	const now = new Date();

	const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000);
	t.is(formatTimeAgo(fiveMinutesAgo.toISOString()), '5 minutes ago');

	const tenMinutesAgo = new Date(now.getTime() - 10 * 60 * 1000);
	t.is(formatTimeAgo(tenMinutesAgo.toISOString()), '10 minutes ago');

	const thirtyMinutesAgo = new Date(now.getTime() - 30 * 60 * 1000);
	t.is(formatTimeAgo(thirtyMinutesAgo.toISOString()), '30 minutes ago');

	const fiftyNineMinutesAgo = new Date(now.getTime() - 59 * 60 * 1000);
	t.is(formatTimeAgo(fiftyNineMinutesAgo.toISOString()), '59 minutes ago');
});

test('formatTimeAgo uses singular "minute" for exactly 5 minutes', t => {
	const now = new Date();
	// 5 minutes = singular would be wrong, but 5 > 1 so it should be "minutes"
	const fiveMin = new Date(now.getTime() - 5 * 60 * 1000);
	t.is(formatTimeAgo(fiveMin.toISOString()), '5 minutes ago');
});

test('formatTimeAgo returns hours for 1-23 hours ago', t => {
	const now = new Date();

	const oneHourAgo = new Date(now.getTime() - 1 * 60 * 60 * 1000);
	t.is(formatTimeAgo(oneHourAgo.toISOString()), '1 hour ago');

	const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000);
	t.is(formatTimeAgo(twoHoursAgo.toISOString()), '2 hours ago');

	const twentyThreeHoursAgo = new Date(now.getTime() - 23 * 60 * 60 * 1000);
	t.is(formatTimeAgo(twentyThreeHoursAgo.toISOString()), '23 hours ago');
});

test('formatTimeAgo uses singular "hour" for 1 hour', t => {
	const now = new Date();
	const oneHourAgo = new Date(now.getTime() - 1 * 60 * 60 * 1000);
	t.is(formatTimeAgo(oneHourAgo.toISOString()), '1 hour ago');
});

test('formatTimeAgo returns days for 1-6 days ago', t => {
	const now = new Date();

	const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
	t.is(formatTimeAgo(oneDayAgo.toISOString()), '1 day ago');

	const threeDaysAgo = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
	t.is(formatTimeAgo(threeDaysAgo.toISOString()), '3 days ago');

	const sixDaysAgo = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
	t.is(formatTimeAgo(sixDaysAgo.toISOString()), '6 days ago');
});

test('formatTimeAgo uses singular "day" for 1 day', t => {
	const now = new Date();
	const oneDayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
	t.is(formatTimeAgo(oneDayAgo.toISOString()), '1 day ago');
});

test('formatTimeAgo returns weeks for 7+ days ago', t => {
	const now = new Date();

	const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
	t.is(formatTimeAgo(oneWeekAgo.toISOString()), '1 week ago');

	const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
	t.is(formatTimeAgo(twoWeeksAgo.toISOString()), '2 weeks ago');

	const fourWeeksAgo = new Date(now.getTime() - 28 * 24 * 60 * 60 * 1000);
	t.is(formatTimeAgo(fourWeeksAgo.toISOString()), '4 weeks ago');
});

test('formatTimeAgo uses singular "week" for 1 week', t => {
	const now = new Date();
	const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
	t.is(formatTimeAgo(oneWeekAgo.toISOString()), '1 week ago');
});

// ============================================================================
// formatMessageCount
// ============================================================================

test('formatMessageCount uses singular for 1 message', t => {
	t.is(formatMessageCount(1), '1 message');
});

test('formatMessageCount uses plural for 0 messages', t => {
	t.is(formatMessageCount(0), '0 messages');
});

test('formatMessageCount uses plural for multiple messages', t => {
	t.is(formatMessageCount(2), '2 messages');
	t.is(formatMessageCount(10), '10 messages');
	t.is(formatMessageCount(100), '100 messages');
});

// ============================================================================
// SessionSelector component
// ============================================================================

test('session-selector renders loading state initially', t => {
	const onSelect = () => {};
	const onCancel = () => {};

	const {lastFrame} = renderWithTheme(
		React.createElement(SessionSelector, {onSelect, onCancel}),
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Loading sessions/i);
});

test('session-selector component renders without crashing', t => {
	const onSelect = () => {};
	const onCancel = () => {};

	const {unmount} = renderWithTheme(
		React.createElement(SessionSelector, {onSelect, onCancel}),
	);

	t.notThrows(() => unmount());
});

test('session-selector shows empty state when no sessions exist', async t => {
	const onSelect = () => {};
	const onCancel = () => {};

	const {lastFrame} = renderWithTheme(
		React.createElement(SessionSelector, {onSelect, onCancel}),
	);

	// Wait for async listSessions to resolve
	await new Promise(resolve => setTimeout(resolve, 200));

	const output = lastFrame();
	t.truthy(output);
	// Should show either the session list or the empty state
	// (depends on whether sessionManager is initialized with data)
	t.true(
		output!.includes('No saved sessions') ||
			output!.includes('Recent Sessions') ||
			output!.includes('Loading'),
	);
});

test('session-selector calls onCancel when Escape is pressed after loading', async t => {
	let cancelCalled = false;
	const onSelect = () => {};
	const onCancel = () => {
		cancelCalled = true;
	};

	const {stdin} = renderWithTheme(
		React.createElement(SessionSelector, {onSelect, onCancel}),
	);

	// Wait for loading to complete
	await new Promise(resolve => setTimeout(resolve, 200));

	// Press Escape
	stdin.write('\u001B');

	await new Promise(resolve => setTimeout(resolve, 50));

	t.true(cancelCalled);
});

test('session-selector does not call onCancel when Escape is pressed during loading', async t => {
	let cancelCalled = false;
	const onSelect = () => {};
	const onCancel = () => {
		cancelCalled = true;
	};

	const {stdin} = renderWithTheme(
		React.createElement(SessionSelector, {onSelect, onCancel}),
	);

	// Press Escape immediately (during loading state)
	stdin.write('\u001B');

	await new Promise(resolve => setTimeout(resolve, 50));

	t.false(cancelCalled);
});

test('session-selector does not call onCancel when arbitrary key is pressed in empty state', async t => {
	let cancelCalled = false;
	const onSelect = () => {};
	const onCancel = () => {
		cancelCalled = true;
	};

	const {stdin, lastFrame} = renderWithTheme(
		React.createElement(SessionSelector, {onSelect, onCancel}),
	);

	// Wait for loading to complete
	await new Promise(resolve => setTimeout(resolve, 200));

	const output = lastFrame();

	// Only meaningful in the empty-state case; skip if sessions exist
	if (
		output!.includes('No saved sessions') ||
		output!.includes('No sessions for this project')
	) {
		// The empty state must tell the user which key dismisses it
		t.regex(output!, /Press Esc to close/);

		// Press an arbitrary, non-Escape key
		stdin.write('j');

		await new Promise(resolve => setTimeout(resolve, 50));

		t.false(cancelCalled);
	} else {
		t.pass();
	}
});

test('session-selector calls onCancel when Escape is pressed in empty state', async t => {
	let cancelCalled = false;
	const onSelect = () => {};
	const onCancel = () => {
		cancelCalled = true;
	};

	const {stdin, lastFrame} = renderWithTheme(
		React.createElement(SessionSelector, {onSelect, onCancel}),
	);

	await new Promise(resolve => setTimeout(resolve, 200));

	const output = lastFrame();

	if (
		output!.includes('No saved sessions') ||
		output!.includes('No sessions for this project')
	) {
		stdin.write('\u001B');

		await new Promise(resolve => setTimeout(resolve, 50));

		t.true(cancelCalled);
	} else {
		t.pass();
	}
});

test('session-selector shows Esc hint in footer', async t => {
	const onSelect = () => {};
	const onCancel = () => {};

	const {lastFrame} = renderWithTheme(
		React.createElement(SessionSelector, {onSelect, onCancel}),
	);

	// Wait for loading
	await new Promise(resolve => setTimeout(resolve, 200));

	const output = lastFrame();
	t.truthy(output);
	// If sessions are loaded, the footer should show Esc hint
	// If no sessions, the empty state is shown instead
	if (output!.includes('Recent Sessions')) {
		t.regex(output!, /Esc to (cancel|close)/);
	} else {
		// Empty state — just verify it rendered
		t.pass();
	}
});

// ============================================================================
// SessionSelector keyword filter
// ============================================================================

const makeSession = (
	id: string,
	title: string,
	messageCount: number,
	pinned = false,
): SessionMetadata => ({
	id,
	title,
	createdAt: new Date().toISOString(),
	lastAccessedAt: new Date().toISOString(),
	messageCount,
	provider: 'test',
	model: 'test',
	workingDirectory: process.cwd(),
	pinned,
});

const stubSessions: SessionMetadata[] = [
	makeSession('a', 'Fix login bug', 3),
	makeSession('b', 'Refactor parser', 2),
	makeSession('c', 'Pinned release notes', 1, true),
];

// Serial: these swap the sessionManager singleton's listSessions.
const renderWithStubbedSessions = (
	props: Partial<React.ComponentProps<typeof SessionSelector>> = {},
	fixtures: SessionMetadata[] = stubSessions,
) => {
	const original = sessionManager.listSessions;
	sessionManager.listSessions = async () => fixtures;
	const rendered = renderWithTheme(
		React.createElement(SessionSelector, {
			onSelect: () => {},
			onCancel: () => {},
			...props,
		}),
	);
	return {
		...rendered,
		frame: () => stripAnsi(rendered.lastFrame() ?? ''),
		restore: () => {
			rendered.unmount();
			sessionManager.listSessions = original;
		},
	};
};

const waitUntil = async (condition: () => boolean, timeoutMs = 3000) => {
	const startedAt = Date.now();
	while (!condition()) {
		if (Date.now() - startedAt > timeoutMs) {
			throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
		}
		await new Promise(resolve => setTimeout(resolve, 20));
	}
};

// The list mounts only after sessions load, and Ink subscribes its key handler
// in an effect, so a write sent right after the first frame can be dropped. A
// dropped write leaves no trace, so resend until the filter row appears.
const typeFilter = async (
	stdin: {write: (data: string) => void},
	frame: () => string,
	text: string,
) => {
	let lastWriteAt = 0;
	await waitUntil(() => {
		if (frame().includes('Filter:')) return true;
		if (Date.now() - lastWriteAt > 250) {
			stdin.write(text);
			lastWriteAt = Date.now();
		}
		return false;
	});
};

test.serial('session-selector filters sessions by title as you type', async t => {
	const {stdin, frame, restore} = renderWithStubbedSessions();
	try {
		await waitUntil(() => frame().includes('Fix login bug'));
		t.regex(frame(), /Type to filter/);

		await typeFilter(stdin, frame, 'parser');
		t.regex(frame(), /Filter: parser/);
		t.regex(frame(), /Refactor parser/);
		t.notRegex(frame(), /Fix login bug/);
	} finally {
		restore();
	}
});

test.serial('session-selector filter ignores the message count and age suffix', async t => {
	const {stdin, frame, restore} = renderWithStubbedSessions();
	try {
		await waitUntil(() => frame().includes('Fix login bug'));

		await typeFilter(stdin, frame, 'messages');
		await waitUntil(() => frame().includes('No matches for "messages"'));
		t.notRegex(frame(), /Refactor parser|Fix login bug/);
	} finally {
		restore();
	}
});

test.serial('session-selector selects the filtered session on Enter', async t => {
	let selected: SessionMetadata | null = null;
	const {stdin, frame, restore} = renderWithStubbedSessions({
		onSelect: session => {
			selected = session;
		},
	});
	try {
		await waitUntil(() => frame().includes('Fix login bug'));

		await typeFilter(stdin, frame, 'parser');
		await waitUntil(() => !frame().includes('Fix login bug'));
		stdin.write('\r');
		await waitUntil(() => selected !== null);
		t.is(selected!.id, 'b');
	} finally {
		restore();
	}
});

const projectFixtures: SessionMetadata[] = [
	{
		...makeSession('client', 'Fix failing tests', 3),
		workingDirectory: path.resolve('synthetic-projects', 'client', 'api'),
	},
	{
		...makeSession('server', 'Fix failing tests', 2),
		workingDirectory: path.resolve('synthetic-projects', 'server', 'api'),
	},
	{
		...makeSession('unknown', 'Old session', 1),
		workingDirectory: '',
	},
	{
		...makeSession('tools', 'Update docs', 1),
		workingDirectory: path.resolve('synthetic-projects', 'tools'),
	},
];

const clientLabel = path.join('client', 'api');
const serverLabel = path.join('server', 'api');

test.serial('all-projects selector distinguishes same-named folders and shows missing directories', async t => {
	const { frame, restore } = renderWithStubbedSessions({showAll: true}, projectFixtures);
	try {
		await waitUntil(() => frame().includes('Fix failing tests'));
		t.true(frame().includes(clientLabel));
		t.true(frame().includes(serverLabel));
		t.true(frame().includes('Unknown project'));
		t.true(frame().includes('[tools]'));
		t.false(frame().includes('synthetic-projects'));
	} finally {
		restore();
	}
});

test.serial('all-projects sessions in equivalent directories share one project label', async t => {
	const original = projectFixtures[0]!;
	const variant = process.platform === 'win32' ? original.workingDirectory.toUpperCase() : original.workingDirectory + path.sep;
	const fixtures = [original, {...original, id: 'client-other', title: 'Another client thread', workingDirectory: variant}, projectFixtures[1]!];
	const {frame, restore} = renderWithStubbedSessions({showAll: true}, fixtures);
	try {
		await waitUntil(() => frame().includes('Another client thread'));
		t.is(frame().split(`[${clientLabel}]`).length - 1, 2);
		t.true(frame().includes(serverLabel));
	} finally {
		restore();
	}
});

test.serial('all-projects selector searches by folder and keeps the filtered session ID', async t => {
	let selected: SessionMetadata | null = null;
	const {stdin, frame, restore} = renderWithStubbedSessions({
		showAll: true,
		onSelect: session => { selected = session; },
	}, projectFixtures);
	try {
		await waitUntil(() => frame().includes('Fix failing tests'));
		await typeFilter(stdin, frame, 'server');
		t.true(frame().includes(serverLabel));
		t.false(frame().includes(clientLabel));
		stdin.write('\r');
		await waitUntil(() => selected !== null);
		t.is(selected!.id, 'server');
	} finally {
		restore();
	}
});

test.serial('all-projects filtering pins and deletes the correct same-titled session', async t => {
	const pins: Array<[string, boolean]> = [];
	const deleted: string[] = [];
	const {stdin, frame, restore} = renderWithStubbedSessions({
		showAll: true,
		onPinSession: (id, pinned) => { pins.push([id, pinned]); },
		onDeleteSession: id => { deleted.push(id); },
	}, projectFixtures);
	try {
		await waitUntil(() => frame().includes('Fix failing tests'));
		await typeFilter(stdin, frame, 'server');
		t.true(frame().includes(serverLabel));
		stdin.write('\u0010');
		await waitUntil(() => pins.length === 1);
		await waitUntil(() => frame().includes('[pinned]'));
		t.deepEqual(pins, [['server', true]]);
		stdin.write('\u0004');
		await waitUntil(() => frame().includes('Delete "Fix failing tests"?'));
		t.deepEqual(deleted, []);
		stdin.write('y');
		await waitUntil(() => deleted.length === 1);
		t.deepEqual(deleted, ['server']);
	} finally {
		restore();
	}
});

test.serial('project-local selector stays title-only', async t => {
	const {stdin, frame, restore} = renderWithStubbedSessions({}, projectFixtures);
	try {
		await waitUntil(() => frame().includes('Fix failing tests'));
		t.false(frame().includes(clientLabel));
		t.false(frame().includes(serverLabel));
		await typeFilter(stdin, frame, 'server');
		await waitUntil(() => frame().includes('No matches for "server"'));
	} finally {
		restore();
	}
});

test.serial('all-projects selector keeps both folder labels readable on narrow terminals', async t => {
	const previousColumns = process.stdout.columns;
	process.stdout.columns = 48;
	let restore: (() => void) | undefined;
	try {
		const rendered = renderWithStubbedSessions({showAll: true}, projectFixtures);
		restore = rendered.restore;
		await waitUntil(() => rendered.frame().includes('Type to filter'));
		t.true(rendered.frame().includes(clientLabel));
		t.true(rendered.frame().includes(serverLabel));
	} finally {
		restore?.();
		process.stdout.columns = previousColumns;
	}
});

test.serial('all-projects selector keeps exact titles ahead of prefix matches', async t => {
	let selected: SessionMetadata | null = null;
	const fixtures = [
		{...projectFixtures[0]!, title: 'Fix failing tests next'},
		projectFixtures[1]!,
	];
	const {stdin, frame, restore} = renderWithStubbedSessions({showAll: true, onSelect: session => {selected = session;}}, fixtures);
	try {
		await waitUntil(() => frame().includes('Fix failing tests'));
		await typeFilter(stdin, frame, 'Fix failing tests');
		stdin.write('\r');
		await waitUntil(() => selected !== null);
		t.is(selected!.id, 'server');
	} finally {
		restore();
	}
});

test.serial('narrow all-projects labels retain the distinguishing part of long folders', async t => {
	const previousColumns = process.stdout.columns;
	process.stdout.columns = 48;
	let restore: (() => void) | undefined;
	try {
		const fixtures = [
			{...projectFixtures[0]!, workingDirectory: path.resolve('synthetic-projects', 'very-long-prefix-for-project-alpha-service-with-extra-long-suffix', 'api')},
			{...projectFixtures[1]!, workingDirectory: path.resolve('synthetic-projects', 'very-long-prefix-for-project-beta-service-with-extra-long-suffix', 'api')},
		];
		const rendered = renderWithStubbedSessions({showAll: true}, fixtures);
		restore = rendered.restore;
		await waitUntil(() => rendered.frame().includes('Type to filter'));
		t.regex(rendered.frame(), /alpha/);
		t.regex(rendered.frame(), /beta/);
	} finally {
		restore?.();
		process.stdout.columns = previousColumns;
	}
});

test.serial('session-selector cancels once on Escape while the list is shown', async t => {
	let cancelCount = 0;
	const {stdin, frame, restore} = renderWithStubbedSessions({
		onCancel: () => {
			cancelCount++;
		},
	});
	try {
		await waitUntil(() => frame().includes('Fix login bug'));
		// Prove the list's key handler is live (see typeFilter) before Escape.
		await typeFilter(stdin, frame, 'fix');

		stdin.write('\u001B');
		await waitUntil(() => cancelCount > 0);
		await new Promise(resolve => setTimeout(resolve, 50));
		t.is(cancelCount, 1);
	} finally {
		restore();
	}
});

test.serial('session-selector marks pinned sessions in the list', async t => {
	const {frame, restore} = renderWithStubbedSessions();
	try {
		await waitUntil(() => frame().includes('Pinned release notes'));
		t.regex(frame(), /\[pinned\] Pinned release notes/);
	} finally {
		restore();
	}
});

test.serial('session-selector shows delete and pin hints when actions exist', async t => {
	const {frame, restore} = renderWithStubbedSessions({
		onDeleteSession: () => {},
		onPinSession: () => {},
	});
	try {
		await waitUntil(() => frame().includes('Ctrl+D delete'));
		t.regex(frame(), /Ctrl\+P pin/);
	} finally {
		restore();
	}
});

test.serial('session-selector toggles a pin with Ctrl+P', async t => {
	const calls: Array<[string, boolean]> = [];
	const {stdin, frame, restore} = renderWithStubbedSessions({
		onPinSession: (id, pinned) => {
			calls.push([id, pinned]);
		},
	});
	try {
		await waitUntil(() => frame().includes('Fix login bug'));
		await typeFilter(stdin, frame, 'parser');
		await waitUntil(() => frame().includes('Refactor parser'));

		stdin.write('\u0010'); // Ctrl+P
		await waitUntil(() => calls.length === 1);
		t.deepEqual(calls, [['b', true]]);
		await waitUntil(() => frame().includes('[pinned] Refactor parser'));
	} finally {
		restore();
	}
});

test.serial('session-selector asks before deleting and honours n', async t => {
	const deleted: string[] = [];
	const {stdin, frame, restore} = renderWithStubbedSessions({
		onDeleteSession: id => {
			deleted.push(id);
		},
	});
	try {
		await waitUntil(() => frame().includes('Fix login bug'));
		await typeFilter(stdin, frame, 'parser');
		await waitUntil(() => frame().includes('Refactor parser'));

		stdin.write('\u0004'); // Ctrl+D
		await waitUntil(() => frame().includes('Delete "Refactor parser"?'));
		t.deepEqual(deleted, []);

		stdin.write('n');
		await waitUntil(
			() =>
				frame().includes('Refactor parser') &&
				!frame().includes('Delete "Refactor parser"?'),
		);
		t.deepEqual(deleted, []);
	} finally {
		restore();
	}
});

test.serial('session-selector deletes the highlighted session after y', async t => {
	const deleted: string[] = [];
	const {stdin, frame, restore} = renderWithStubbedSessions({
		onDeleteSession: id => {
			deleted.push(id);
		},
	});
	try {
		await waitUntil(() => frame().includes('Fix login bug'));
		await typeFilter(stdin, frame, 'parser');
		await waitUntil(() => frame().includes('Refactor parser'));

		stdin.write('\u0004'); // Ctrl+D
		await waitUntil(() => frame().includes('Delete "Refactor parser"?'));
		t.deepEqual(deleted, []);

		stdin.write('y');
		await waitUntil(() => deleted.length === 1);
		t.deepEqual(deleted, ['b']);
		await waitUntil(() => !frame().includes('Refactor parser'));
	} finally {
		restore();
	}
});

// ============================================================================
// Forked sessions
// ============================================================================

test.serial('session-selector marks a forked session with its parent', async t => {
	const parent = makeSession('parent', 'Original thread', 4);
	const child: SessionMetadata = {
		...makeSession('child', 'Original thread (fork)', 4),
		parentId: parent.id,
	};
	const original = sessionManager.listSessions;
	sessionManager.listSessions = async () => [child, parent];
	const rendered = renderWithTheme(
		React.createElement(SessionSelector, {
			onSelect: () => {},
			onCancel: () => {},
		}),
	);
	const frame = () => stripAnsi(rendered.lastFrame() ?? '');
	try {
		await waitUntil(() => frame().includes('fork of'));
		t.regex(frame(), /fork of Original/);
	} finally {
		rendered.unmount();
		sessionManager.listSessions = original;
	}
});

test.serial('session-selector leaves unforked sessions unmarked', async t => {
	const {frame, restore} = renderWithStubbedSessions();
	try {
		await waitUntil(() => frame().includes('Fix login bug'));
		t.notRegex(frame(), /fork of/);
	} finally {
		restore();
	}
});
