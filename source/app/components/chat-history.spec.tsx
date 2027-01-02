import test from 'ava';
import {Box, Text} from 'ink';
import React from 'react';
import {wheelEvents} from '@/terminal/terminal-mouse';
import {renderWithTheme} from '../../test-utils/render-with-theme';
import {ChatHistory} from './chat-history';
import type {ChatHistoryProps} from './chat-history';

const tick = () => new Promise(resolve => setTimeout(resolve, 30));

function createDefaultProps(
	overrides: Partial<ChatHistoryProps> = {},
): ChatHistoryProps {
	return {
		startChat: true,
		staticComponents: [],
		queuedComponents: [],
		...overrides,
	};
}

test('ChatHistory renders without error', t => {
	const props = createDefaultProps();
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	const output = lastFrame();
	// Empty components render as empty string, which is valid
	t.is(typeof output, 'string');
	unmount();
});

test('ChatHistory renders static components', t => {
	const props = createDefaultProps({
		staticComponents: [<div key="static-1">Static Content</div>],
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	const output = lastFrame();
	t.truthy(output);
	unmount();
});

test('ChatHistory renders queued components', t => {
	const props = createDefaultProps({
		queuedComponents: [<div key="queued-1">Queued Content</div>],
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	const output = lastFrame();
	t.truthy(output);
	unmount();
});

test('ChatHistory does not render content when startChat is false', t => {
	const props = createDefaultProps({
		startChat: false,
		staticComponents: [<div key="static-1">Should Not Show</div>],
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	const output = lastFrame();
	// Should render empty when startChat is false
	t.is(typeof output, 'string');
	// Content should not include the static component text
	t.false(output?.includes('Should Not Show'));
	unmount();
});

// ============================================================================
// Fullscreen mode: banner splitting, scroll gating (PageUp/PageDown, mouse
// wheel), and the /clear reset key.
// ============================================================================

test('fullscreen mode splits the first static component out as the banner', t => {
	const props = createDefaultProps({
		fullscreen: true,
		staticComponents: [
			<div key="banner">BANNER-MARKER</div>,
			<div key="rest">REST-MARKER</div>,
		],
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	const output = lastFrame() ?? '';
	t.regex(output, /BANNER-MARKER/);
	t.regex(output, /REST-MARKER/);
	unmount();
});

test('inline mode keeps the banner as part of staticComponents (not split out)', t => {
	const props = createDefaultProps({
		fullscreen: false,
		staticComponents: [<div key="banner">BANNER-MARKER</div>],
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	t.regex(lastFrame() ?? '', /BANNER-MARKER/);
	unmount();
});

test('fullscreen + scrollActive does not crash on PageUp/PageDown and stays stable when nothing overflows', t => {
	const props = createDefaultProps({
		fullscreen: true,
		scrollActive: true,
		staticComponents: [<div key="only">short content</div>],
	});
	const {stdin, lastFrame, unmount} = renderWithTheme(
		<ChatHistory {...props} />,
	);
	const before = lastFrame();
	t.notThrows(() => stdin.write('[5~')); // PageUp
	t.notThrows(() => stdin.write('[6~')); // PageDown
	t.truthy(before);
	unmount();
});

test('PageUp is ignored (no crash, no indicator) when scrollActive is false, even in fullscreen', async t => {
	const props = createDefaultProps({
		fullscreen: true,
		scrollActive: false,
		staticComponents: Array.from({length: 5}, (_, i) => (
			<div key={i}>{`line-${i}`}</div>
		)),
	});
	const {stdin, lastFrame, unmount} = renderWithTheme(
		<ChatHistory {...props} />,
	);
	const before = lastFrame();
	stdin.write('[5~'); // PageUp
	await tick();
	const after = lastFrame();
	// No scroll-position indicator text should ever appear — the useInput
	// handler is inactive (isActive: fullscreen && scrollActive).
	t.notRegex(after ?? '', /PgUp\/PgDn/);
	t.is(before, after);
	unmount();
});

test('PageUp is ignored (no crash) when fullscreen is false, even if scrollActive is true', async t => {
	const props = createDefaultProps({
		fullscreen: false,
		scrollActive: true,
		staticComponents: [<div key="only">inline content</div>],
	});
	const {stdin, lastFrame, unmount} = renderWithTheme(
		<ChatHistory {...props} />,
	);
	stdin.write('[5~');
	await tick();
	t.notRegex(lastFrame() ?? '', /PgUp\/PgDn/);
	unmount();
});

test('mouse wheel ticks are ignored when scrollActive is false (no subscription side effects)', async t => {
	const props = createDefaultProps({
		fullscreen: true,
		scrollActive: false,
		staticComponents: [<div key="only">content</div>],
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	const before = lastFrame();
	t.notThrows(() => {
		wheelEvents.emit('wheel', 'up');
		wheelEvents.emit('wheel', 'down');
	});
	await tick();
	t.is(lastFrame(), before);
	unmount();
});

test('mouse wheel ticks do not throw when active in fullscreen mode', async t => {
	const props = createDefaultProps({
		fullscreen: true,
		scrollActive: true,
		staticComponents: [<div key="only">content</div>],
	});
	const {unmount} = renderWithTheme(<ChatHistory {...props} />);
	t.notThrows(() => {
		wheelEvents.emit('wheel', 'up');
		wheelEvents.emit('wheel', 'down');
	});
	await tick();
	unmount();
});

test('unmounting a fullscreen+scrollActive instance detaches its wheel listener (no leak across instances)', async t => {
	const propsA = createDefaultProps({
		fullscreen: true,
		scrollActive: true,
		staticComponents: [<div key="a">A</div>],
	});
	const before = wheelEvents.listenerCount('wheel');
	const {unmount} = renderWithTheme(<ChatHistory {...propsA} />);
	t.true(wheelEvents.listenerCount('wheel') > before);
	unmount();
	await tick();
	t.is(wheelEvents.listenerCount('wheel'), before);
});

test('clearKey prop is accepted and does not change output for equal transcripts', t => {
	const propsA = createDefaultProps({
		clearKey: 'session-1',
		staticComponents: [<div key="s">same content</div>],
	});
	const propsB = createDefaultProps({
		clearKey: 'session-2',
		staticComponents: [<div key="s">same content</div>],
	});
	const a = renderWithTheme(<ChatHistory {...propsA} />);
	const b = renderWithTheme(<ChatHistory {...propsB} />);
	t.is(a.lastFrame(), b.lastFrame());
	a.unmount();
	b.unmount();
});

test('fullscreen mode shows welcome banner before first prompt', t => {
	const props = createDefaultProps({
		fullscreen: true,
		staticComponents: [<div key="welcome">WELCOME-BANNER</div>],
		queuedComponents: [],
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	const output = lastFrame() ?? '';
	t.regex(output, /WELCOME-BANNER/);
	unmount();
});

test('fullscreen mode hides welcome banner once queuedComponents are present', t => {
	const props = createDefaultProps({
		fullscreen: true,
		staticComponents: [<div key="welcome">WELCOME-BANNER</div>],
		queuedComponents: [<div key="msg-1">USER-PROMPT</div>],
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	const output = lastFrame() ?? '';
	t.notRegex(output, /WELCOME-BANNER/);
	t.regex(output, /USER-PROMPT/);
	unmount();
});

test('fullscreen mode hides welcome banner while liveComponent is active', t => {
	const props = createDefaultProps({
		fullscreen: true,
		staticComponents: [<div key="welcome">WELCOME-BANNER</div>],
		queuedComponents: [],
		liveComponent: <div key="live">LIVE-STREAMING</div>,
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	const output = lastFrame() ?? '';
	t.notRegex(output, /WELCOME-BANNER/);
	t.regex(output, /LIVE-STREAMING/);
	unmount();
});

// ============================================================================
// Regression: inline-mode prompt duplication (#1174, fixed in chat-history.tsx
// by gating renderLastQueuedComponentLive to fullscreen-only). Ink <Static>
// appends a trailing newline after each item; the live flow region does not.
// When renderLastQueuedComponentLive was honoured in inline mode, the last
// queued component sat in the live flow (no trailing newline), then moved
// into <Static> as soon as streaming began — Ink wrote it to stdout twice
// and the user saw the prompt duplicated in scrollback. The gate forces the
// last queued component through <Static> from the start, so it carries the
// Static trailing-newline marker in the initial frame and the rendered
// output is identical regardless of the prop value.
// ============================================================================

test('inline mode keeps queued components in static queue even if renderLastQueuedComponentLive is passed', t => {
	const props = createDefaultProps({
		fullscreen: false,
		queuedComponents: [
			<Text key="msg1">Message 1</Text>,
			<Text key="msg2">Message 2</Text>,
		],
		renderLastQueuedComponentLive: true,
	});
	const {frames, unmount} = renderWithTheme(<ChatHistory {...props} />);
	// Assert against the accumulated stdout frames log rather than lastFrame():
	// the duplication is a scrollback artifact, which lastFrame() structurally
	// cannot observe. <Static> output carries a trailing newline; live flow
	// output does not. With the gate active, Message 2 must be rendered via
	// <Static> in inline mode even when the prop is true, so the initial
	// frame contains "Message 2\n" rather than "Message 2".
	t.regex(frames[0] ?? '', /Message 2\n/);
	unmount();
});

test('inline mode renders renderLastQueuedComponentLive=true and =false identically to prevent the live->static reprint', t => {
	const queuedComponents = [
		<Text key="msg1">Message 1</Text>,
		<Text key="msg2">Message 2</Text>,
	];
	const live = renderWithTheme(
		<ChatHistory
			{...createDefaultProps({
				fullscreen: false,
				queuedComponents,
				renderLastQueuedComponentLive: true,
			})}
		/>,
	);
	const staticRender = renderWithTheme(
		<ChatHistory
			{...createDefaultProps({
				fullscreen: false,
				queuedComponents,
				renderLastQueuedComponentLive: false,
			})}
		/>,
	);
	// Two separate mounts exercise the live -> static transition that
	// triggers the regression: in pre-fix code, mounting one tree with the
	// prop true and another with the prop false produced different first
	// frames because the last queued component moved between the flow
	// region and <Static>; with the gate active chatQueueProps is identical
	// for both props in inline mode, so Ink writes the same bytes to stdout.
	t.is(live.frames[0], staticRender.frames[0]);
	t.regex(live.frames[0] ?? '', /Message 2\n/);
	live.unmount();
	staticRender.unmount();
});
// Fullscreen tail cap: ChatHistory derives ChatQueue's mounted-tail cap from
// terminal height (computeFullscreenTailCap) instead of a flat 60, so Yoga
// layout cost stops scaling with total session length (#1274).
// ============================================================================

test('fullscreen mode mounts fewer than the flat 60-item tail on a short terminal', t => {
	const originalRows = process.stdout.rows;
	process.stdout.rows = 24; // computeFullscreenTailCap(24) === 12

	try {
		const components = Array.from({length: 30}, (_, i) => (
			<div key={`turn-${i}`}>{`turn-${i}`}</div>
		));
		const props = createDefaultProps({
			fullscreen: true,
			staticComponents: [<div key="welcome">WELCOME-BANNER</div>],
			queuedComponents: components,
		});
		const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
		const output = lastFrame() ?? '';

		// Only the last 12 turns (18..29) should be mounted; the flat-60 cap
		// this replaces would have kept all 30.
		t.notRegex(output, /\bturn-17\b/);
		t.regex(output, /\bturn-18\b/);
		t.regex(output, /\bturn-29\b/);
		unmount();
	} finally {
		process.stdout.rows = originalRows;
	}
});

test('inline mode is unaffected by terminal height - still keeps the flat 60-item tail', t => {
	const originalRows = process.stdout.rows;
	process.stdout.rows = 24;

	try {
		// isFreshInline (disableStatic without fullscreen) keeps ChatQueue's own
		// default cap rather than the terminal-derived one - only fullscreen
		// mode has the render-cost problem #1274 reports.
		const components = Array.from({length: 30}, (_, i) => (
			<div key={`turn-${i}`}>{`turn-${i}`}</div>
		));
		const props = createDefaultProps({
			fullscreen: false,
			staticComponents: [<div key="welcome">WELCOME-BANNER</div>],
			queuedComponents: components,
		});
		const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
		const output = lastFrame() ?? '';

		t.regex(output, /\bturn-0\b/);
		t.regex(output, /\bturn-29\b/);
		unmount();
	} finally {
		process.stdout.rows = originalRows;
	}
});


// Transcript mode: jump keys, prompt jumps, search, dump and the Ctrl+/ toggle.
// ============================================================================

const manyLines = (count: number) =>
	Array.from({length: count}, (_, i) => (
		<Text key={`line-${i}`}>{`line-${i}`}</Text>
	));

test('fullscreen transcript mode renders the navigation hint', t => {
	const props = createDefaultProps({
		fullscreen: true,
		scrollActive: true,
		transcriptMode: true,
		staticComponents: manyLines(3),
	});
	const {lastFrame, unmount} = renderWithTheme(<ChatHistory {...props} />);
	t.regex(lastFrame() ?? '', /TRANSCRIPT · Home\/End/);
	unmount();
});

test('inline mode never renders transcript mode UI or reacts to its keys', async t => {
	const props = createDefaultProps({
		fullscreen: false,
		scrollActive: true,
		transcriptMode: true,
		staticComponents: manyLines(3),
	});
	const {stdin, lastFrame, unmount} = renderWithTheme(
		<ChatHistory {...props} />,
	);
	stdin.write('g');
	await tick();
	t.notRegex(lastFrame() ?? '', /TRANSCRIPT/);
	t.notRegex(lastFrame() ?? '', /── ↑ /);
	unmount();
});

test('Ctrl+/ toggles transcript mode through the callback', async t => {
	const changes: boolean[] = [];
	const props = createDefaultProps({
		fullscreen: true,
		scrollActive: true,
		staticComponents: manyLines(3),
		onTranscriptModeChange: active => changes.push(active),
	});
	const {stdin, unmount} = renderWithTheme(<ChatHistory {...props} />);
	stdin.write('\u001f');
	await tick();
	t.deepEqual(changes, [true]);
	unmount();
});

test('transcript mode keys do nothing while transcript mode is off', async t => {
	const props = createDefaultProps({
		fullscreen: true,
		scrollActive: true,
		staticComponents: manyLines(20),
	});
	const {stdin, lastFrame, unmount} = renderWithTheme(
		<ChatHistory {...props} />,
	);
	const before = lastFrame();
	stdin.write('g');
	await tick();
	t.is(lastFrame(), before);
	unmount();
});

test('g jumps to the oldest content and G returns to the bottom', async t => {
	const originalRows = process.stdout.rows;
	process.stdout.rows = 10;
	try {
		const props = createDefaultProps({
			fullscreen: true,
			scrollActive: true,
			transcriptMode: true,
			staticComponents: manyLines(30),
		});
		const {stdin, lastFrame, unmount} = renderWithTheme(
			<Box height={8}>
				<ChatHistory {...props} />
			</Box>,
		);
		stdin.write('g');
		await tick();
		t.regex(lastFrame() ?? '', /── ↑ /);
		stdin.write('G');
		await tick();
		t.notRegex(lastFrame() ?? '', /── ↑ /);
		unmount();
	} finally {
		process.stdout.rows = originalRows;
	}
});

test('{ and } jump between user prompts', async t => {
	const originalRows = process.stdout.rows;
	process.stdout.rows = 12;
	try {
		const props = createDefaultProps({
			fullscreen: true,
			scrollActive: true,
			transcriptMode: true,
			queuedComponents: [
				<Text key="a-user-1">first prompt</Text>,
				<Text key="a-assistant-2">{'reply\n'.repeat(10)}</Text>,
				<Text key="a-user-3">second prompt</Text>,
				<Text key="a-assistant-4">{'reply\n'.repeat(10)}</Text>,
			],
		});
		const {stdin, lastFrame, unmount} = renderWithTheme(
			<Box height={12}>
				<ChatHistory {...props} />
			</Box>,
		);
		stdin.write('{');
		await tick();
		t.regex(lastFrame() ?? '', /── ↑ /);
		unmount();
	} finally {
		process.stdout.rows = originalRows;
	}
});

test('search highlights the hit, n/N cycle matches and Esc restores the view', async t => {
	const originalRows = process.stdout.rows;
	process.stdout.rows = 12;
	try {
		const props = createDefaultProps({
			fullscreen: true,
			scrollActive: true,
			transcriptMode: true,
			queuedComponents: [
				<Text key="m-1">alpha needle beta</Text>,
				<Text key="m-2">{'padding\n'.repeat(8)}</Text>,
				<Text key="m-3">second needle</Text>,
			],
		});
		const {stdin, lastFrame, unmount} = renderWithTheme(
			<Box height={12}>
				<ChatHistory {...props} />
			</Box>,
		);
		stdin.write('/');
		await tick();
		stdin.write('needle');
		await tick();
		t.regex(lastFrame() ?? '', /1\/2/);
		stdin.write('\r');
		await tick();
		stdin.write('n');
		await tick();
		t.regex(lastFrame() ?? '', /2\/2/);
		stdin.write('N');
		await tick();
		t.regex(lastFrame() ?? '', /1\/2/);
		stdin.write('\u001b');
		await tick();
		t.notRegex(lastFrame() ?? '', /\/needle/);
		unmount();
	} finally {
		process.stdout.rows = originalRows;
	}
});

test('[ dumps the plain transcript through the callback', async t => {
	const dumped: string[] = [];
	const props = createDefaultProps({
		fullscreen: true,
		scrollActive: true,
		transcriptMode: true,
		staticComponents: [<Text key="a">alpha content</Text>],
		onDumpTranscript: text => dumped.push(text),
	});
	const {stdin, unmount} = renderWithTheme(<ChatHistory {...props} />);
	stdin.write('[');
	await tick();
	t.is(dumped.length, 1);
	t.true(dumped[0]?.includes('alpha content'));
	unmount();
});

test('v without an editor leaves an error notice instead of crashing', async t => {
	const original = {...process.env};
	process.env.VISUAL = '';
	process.env.EDITOR = 'definitely-not-an-editor-xyz';
	process.env.TERM_PROGRAM = '';
	try {
		const props = createDefaultProps({
			fullscreen: true,
			scrollActive: true,
			transcriptMode: true,
			staticComponents: [<Text key="a">alpha content</Text>],
		});
		const {stdin, lastFrame, unmount} = renderWithTheme(
			<ChatHistory {...props} />,
		);
		stdin.write('v');
		await tick();
		t.regex(lastFrame() ?? '', /ENOENT|not found/i);
		unmount();
	} finally {
		for (const key of ['VISUAL', 'EDITOR', 'TERM_PROGRAM'] as const) {
			if (original[key] === undefined) delete process.env[key];
			else process.env[key] = original[key];
		}
	}
});
=======
test('fullscreen keeps a startup notice visible when a tall banner mounts after it', async t => {
	const banner = [
		<Box key="welcome" height={30} flexShrink={0}>
			<Text>WELCOME-BANNER</Text>
		</Box>,
	];
	const queuedComponents = [<Text key="notice">STARTUP-NOTICE</Text>];
	const noBanner: React.ReactNode[] = [];
	let mountBanner!: () => void;
	const Harness = () => {
		const [mounted, setMounted] = React.useState(false);
		mountBanner = () => setMounted(true);
		return (
			<Box height={12} flexDirection="column">
				<ChatHistory
					{...createDefaultProps({
						fullscreen: true,
						staticComponents: mounted ? banner : noBanner,
						queuedComponents,
						welcomeModulesPending: !mounted,
						hasConversationMessages: false,
					})}
				/>
			</Box>
		);
	};
	const {lastFrame, unmount} = renderWithTheme(<Harness />);
	await tick();
	mountBanner();
	const deadline = Date.now() + 9000;
	while (!/STARTUP-NOTICE/.test(lastFrame() ?? '') && Date.now() < deadline) {
		await tick();
	}

	t.regex(lastFrame() ?? '', /STARTUP-NOTICE/);
	unmount();
});

// The viewport also shrinks when something opens below it (an approval, a
// picker), with no new message. The newest rows have to stay on screen.
test('fullscreen keeps the newest rows when the footer grows', async t => {
	const queuedComponents = Array.from({length: 6}, (_, i) => (
		<Box key={`row-${i}`} marginBottom={i === 5 ? 1 : 0}>
			<Text>row-{i}</Text>
		</Box>
	));
	const props = createDefaultProps({fullscreen: true, queuedComponents});
	let setFooter!: (rows: number) => void;
	const Harness = () => {
		const [rows, setRows] = React.useState(1);
		setFooter = setRows;
		return (
			<Box height={12} flexDirection="column">
				<ChatHistory {...props} />
				<Box flexShrink={0} height={rows}>
					<Text>FOOTER</Text>
				</Box>
			</Box>
		);
	};
	const {lastFrame, unmount} = renderWithTheme(<Harness />);
	await tick();
	const lines = () => (lastFrame() ?? '').split('\n').map(line => line.trim());
	t.is(lines()[0], 'row-0', 'a short transcript starts at the top');

	setFooter(8);
	await tick();
	t.deepEqual(lines().slice(0, 5), ['row-3', 'row-4', 'row-5', '', 'FOOTER']);
	unmount();
});

// =====================================================================