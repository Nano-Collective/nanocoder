import '../test-utils/isolated-config-dir';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {useInput} from 'ink';
import {render} from 'ink-testing-library';
import React from 'react';
import stripAnsi from 'strip-ansi';
import {themes} from '../config/themes';
import {ThemeContext} from '../hooks/useTheme';
import {TitleShapeContext} from '../hooks/useTitleShape';
import {UIStateProvider, useUIStateContext} from '../hooks/useUIState';
import {clearFileListCache} from '../input/file-autocomplete';
import {pasteEvents} from '../terminal/terminal-paste';
import {KEYBOARD_SHORTCUTS} from './composer/keymap';
import {SHORTCUTS_OVERHEAD_ROWS} from './composer/useShortcutsOverlay';
import {findReverseMatch} from './composer/useReverseSearch';
import {isExitKeyPress} from '../app/utils/exit-keys';
import UserInput, {type ComposerHandle} from './user-input';
import {getClosestConfigFile} from '../config/index';
import {promptHistory} from '../prompt-history';

console.log(`\nuser-input.spec.tsx – ${React.version}`);

// Mock ThemeProvider for testing
const MockThemeProvider = ({children}: {children: React.ReactNode}) => {
	const mockTheme = {
		currentTheme: 'tokyo-night' as const,
		colors: themes['tokyo-night'].colors,
		setCurrentTheme: () => {},
	};

	return (
		<ThemeContext.Provider value={mockTheme}>
			{/* The `?` shortcuts overlay renders a titled box, which reads this. */}
			<TitleShapeContext.Provider
				value={{currentTitleShape: 'pill', setCurrentTitleShape: () => {}}}
			>
				{children}
			</TitleShapeContext.Provider>
		</ThemeContext.Provider>
	);
};

// Wrapper with all required providers
const TestWrapper = ({children}: {children: React.ReactNode}) => (
	<MockThemeProvider>
		<UIStateProvider>{children}</UIStateProvider>
	</MockThemeProvider>
);

// Helper for async tests that need proper context and more time
const wait = async (ms = 200) => new Promise(resolve => setTimeout(resolve, ms));

const waitForCondition = async (
	condition: () => boolean,
	// Generous ceiling: these polls resolve as soon as the condition holds, so a
	// higher deadline only matters when the file's concurrent tests starve each
	// other under load - which is exactly when the old 1000ms budget flaked.
	timeoutMs = 3000,
) => {
	const startedAt = Date.now();

	while (Date.now() - startedAt < timeoutMs) {
		if (condition()) {
			return;
		}

		await wait(25);
	}

	throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
};

// Frames are matched with ANSI stripped. Under a colour-capable stdout (CI sets
// FORCE_COLOR) the caret renders as an inverse-video run, so the escape codes
// land INSIDE the text: "abcde" with the caret on "a" is "\x1b[7ma\x1b[27mbcde",
// which /abcde/ does not match. Stripping keeps assertions about visible text
// independent of where the caret happens to sit.
const waitForFrame = async (
	lastFrame: () => string | undefined,
	pattern: RegExp,
	timeoutMs = 3000,
) => {
	await waitForCondition(
		() => pattern.test(stripAnsi(lastFrame() ?? '')),
		timeoutMs,
	);
};

// ============================================================================
// Component Rendering Tests
// ============================================================================

test('UserInput renders without crashing', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	t.truthy(lastFrame());
	unmount();
});

test('UserInput renders with placeholder text', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput placeholder="Custom placeholder" />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	// Placeholder text should be visible
	unmount();
});

test('UserInput renders prompt symbol', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, />/); // Prompt symbol
	unmount();
});

test('UserInput renders with disabled state', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput disabled={true} />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	// Shows a spinner when disabled (dots spinner uses braille characters like ⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏)
	t.regex(output!, /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
	unmount();
});

test('UserInput shows a suggested command in the empty prompt and inserts it on Tab', async t => {
	let dismissed = 0;
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				suggestedCommand="/checkpoint create"
				onDismissSuggestion={() => {
					dismissed++;
				}}
			/>
		</TestWrapper>,
	);

	await waitForCondition(() =>
		/Try \/checkpoint create · Tab to insert · Esc to dismiss/.test(
			stripAnsi(lastFrame() ?? ''),
		),
	);

	stdin.write('\t');
	await waitForCondition(() => dismissed === 1);
	await waitForCondition(
		() =>
			stripAnsi(lastFrame() ?? '').includes('/checkpoint create') &&
			!stripAnsi(lastFrame() ?? '').includes('Try /checkpoint create'),
	);
	t.is(dismissed, 1);
	unmount();
});

test('UserInput dismisses the suggested command on Esc in an empty prompt', async t => {
	let dismissed = 0;
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				suggestedCommand="/commit"
				onDismissSuggestion={() => {
					dismissed++;
				}}
			/>
		</TestWrapper>,
	);

	await waitForCondition(() =>
		stripAnsi(lastFrame() ?? '').includes('Try /commit'),
	);

	stdin.write('\x1B');
	await waitForCondition(() => dismissed === 1);
	// The first Esc went to the suggestion, not the clear-input double press.
	t.notRegex(stripAnsi(lastFrame() ?? ''), /Press escape again to clear/);
	unmount();
});

test('UserInput clears the suggested command when a message is submitted', async t => {
	let dismissed = 0;
	let submittedMessage = '';
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				suggestedCommand="/commit"
				onDismissSuggestion={() => {
					dismissed++;
				}}
				onSubmit={message => {
					submittedMessage = message;
				}}
			/>
		</TestWrapper>,
	);

	await waitForCondition(() =>
		stripAnsi(lastFrame() ?? '').includes('Try /commit'),
	);

	stdin.write('hello');
	await waitForFrame(lastFrame, /hello/);
	stdin.write('\r');
	await waitForCondition(() => submittedMessage === 'hello');
	await waitForCondition(() => dismissed === 1);
	t.is(dismissed, 1);
	unmount();
});

test('UserInput submits an inserted suggested command on Enter and clears the suggestion', async t => {
	let dismissed = 0;
	let submittedMessage = '';
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				suggestedCommand="/commit"
				onDismissSuggestion={() => {
					dismissed++;
				}}
				onSubmit={message => {
					submittedMessage = message;
				}}
			/>
		</TestWrapper>,
	);

	await waitForCondition(() =>
		stripAnsi(lastFrame() ?? '').includes('Try /commit'),
	);

	stdin.write('\t');
	await waitForCondition(() => dismissed === 1);
	// Wait for the inserted value itself, not the "Try /commit" placeholder.
	await waitForCondition(
		() =>
			stripAnsi(lastFrame() ?? '').includes('/commit') &&
			!stripAnsi(lastFrame() ?? '').includes('Try /commit'),
	);
	stdin.write('\r');
	await waitForCondition(() => submittedMessage === '/commit');
	// Tab dismissed once on insert; submitting dismisses again.
	await waitForCondition(() => dismissed === 2);
	t.is(submittedMessage, '/commit');
	t.is(dismissed, 2);
	unmount();
});

test('UserInput opens the shortcuts overlay on ? in an empty prompt and closes it on Esc', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	stdin.write('?');
	await waitForFrame(lastFrame, /Keyboard Shortcuts/);
	// The legend row, not the status row's "(Shift+Tab to cycle)" hint below it.
	t.regex(lastFrame()!, /Cycle development mode/);
	t.notRegex(stripAnsi(lastFrame()!), /Ask anything/);

	// Keys are swallowed while the overlay is open, so the prompt stays empty
	// (the placeholder only renders for an empty value).
	stdin.write('x');
	stdin.write('\x1B');
	await waitForCondition(() => !/Keyboard Shortcuts/.test(lastFrame() ?? ''));
	await waitForCondition(() =>
		/Ask anything/.test(stripAnsi(lastFrame() ?? '')),
	);
	unmount();
});

test('UserInput closes the shortcuts overlay on a second ?', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	stdin.write('?');
	await waitForFrame(lastFrame, /Keyboard Shortcuts/);
	stdin.write('?');
	await waitForCondition(() =>
		/Ask anything/.test(stripAnsi(lastFrame() ?? '')),
	);
	t.notRegex(lastFrame()!, /Keyboard Shortcuts/);
	unmount();
});

test('UserInput reports the shortcuts overlay opening and closing, including on unmount', async t => {
	const changes: boolean[] = [];
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				onShortcutsOverlayChange={open => changes.push(open)}
			/>
		</TestWrapper>,
	);

	stdin.write('?');
	await waitForFrame(lastFrame, /Keyboard Shortcuts/);
	stdin.write('\x1B');
	await waitForFrame(lastFrame, /Ask anything/);
	stdin.write('?');
	await waitForFrame(lastFrame, /Keyboard Shortcuts/);
	// Unmounting with the overlay open, as when a tool confirmation replaces
	// the composer, must still report it closed.
	unmount();
	await waitForCondition(() => changes.length === 4);
	t.deepEqual(changes, [true, false, true, false]);
});

// The overlay sizes itself from process.stdout.rows; run serially so another
// test's terminal size never leaks into the frame being measured.
const withTerminalRows = async (rows: number, run: () => Promise<void>) => {
	const originalRows = process.stdout.rows;
	process.stdout.rows = rows;
	try {
		await run();
	} finally {
		process.stdout.rows = originalRows;
	}
};

// The app frame pads the live area with one row above and one below.
const APP_FRAME_PADDING_ROWS = 2;

// Windows and rows below are derived from the legend, so adding a shortcut
// does not break these tests.
const SHORTCUT_COUNT = KEYBOARD_SHORTCUTS.length;
const visibleShortcuts = (rows: number) =>
	Math.max(1, Math.min(SHORTCUT_COUNT, rows - SHORTCUTS_OVERHEAD_ROWS));
// The overlay's position label for a window whose top row is `start` (0-based),
// clamped to the last full window like the overlay does.
const shortcutsWindow = (rows: number, start: number) => {
	const visible = visibleShortcuts(rows);
	const first = Math.min(start, SHORTCUT_COUNT - visible);
	return new RegExp(`${first + 1}-${first + visible} of ${SHORTCUT_COUNT}`);
};
const escapeRegExp = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
// Matches the start of the row: a long row is cut with "…" to fit the box,
// and 40 characters always fit and still tell every row apart.
const shortcutRow = (index: number) => {
	const entry = KEYBOARD_SHORTCUTS.at(index);
	if (!entry) throw new Error(`No shortcut at index ${index}`);
	return new RegExp(escapeRegExp(`${entry[0]} — ${entry[1]}`.slice(0, 40)));
};

test.serial('UserInput fits the shortcuts overlay and its close hint on a short terminal', async t => {
	await withTerminalRows(18, async () => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		stdin.write('?');
		await waitForFrame(lastFrame, /Keyboard Shortcuts/);
		const frame = stripAnsi(lastFrame() ?? '');
		t.regex(frame, /\? or Esc to close/);
		t.regex(frame, /↑\/↓ scroll/);
		t.notRegex(frame, shortcutRow(-1));
		t.true(frame.split('\n').length <= 18 - APP_FRAME_PADDING_ROWS);
		unmount();
	});
});

test.serial('UserInput keeps each shortcut on one row on a narrow terminal', async t => {
	const originalColumns = process.stdout.columns;
	process.stdout.columns = 60;
	try {
		await withTerminalRows(18, async () => {
			const {stdin, lastFrame, unmount} = render(
				<TestWrapper>
					<UserInput forceFocus={true} />
				</TestWrapper>,
			);

			stdin.write('?');
			await waitForFrame(lastFrame, /Keyboard Shortcuts/);
			const frame = stripAnsi(lastFrame() ?? '');
			// "Tab — Accept suggestion / insert suggested command" is wider than
			// the box at 60 columns; it must be cut, not wrapped onto a second row.
			t.regex(frame, /Tab — Accept suggestion/);
			t.notRegex(frame, /^\s*│\s+command\s+│/m);
			t.regex(frame, /\? or Esc to close/);
			t.regex(frame, /╰─+╯/);
			t.true(frame.split('\n').length <= 18 - APP_FRAME_PADDING_ROWS);
			unmount();
		});
	} finally {
		process.stdout.columns = originalColumns;
	}
});

test.serial('UserInput scrolls the shortcuts overlay with the arrow and page keys', async t => {
	await withTerminalRows(18, async () => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		stdin.write('?');
		await waitForFrame(lastFrame, /Keyboard Shortcuts/);
		t.regex(stripAnsi(lastFrame() ?? ''), shortcutRow(0));

		stdin.write('\x1B[B');
		await waitForCondition(
			() => !shortcutRow(0).test(stripAnsi(lastFrame() ?? '')),
		);

		// Page Down past the end clamps to the last window.
		const pages = Math.ceil(SHORTCUT_COUNT / visibleShortcuts(18));
		for (let i = 0; i < pages; i++) stdin.write('\x1B[6~');
		await waitForFrame(lastFrame, shortcutsWindow(18, SHORTCUT_COUNT));
		t.regex(stripAnsi(lastFrame() ?? ''), shortcutRow(-2));
		t.regex(stripAnsi(lastFrame() ?? ''), shortcutRow(-1));

		for (let i = 0; i < pages; i++) stdin.write('\x1B[5~');
		await waitForFrame(lastFrame, shortcutRow(0));
		t.regex(stripAnsi(lastFrame() ?? ''), shortcutsWindow(18, 0));
		unmount();
	});
});

test.serial('UserInput keeps the shortcuts overlay top row across a grow-then-shrink resize', async t => {
	await withTerminalRows(18, async () => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		stdin.write('?');
		await waitForFrame(lastFrame, /Keyboard Shortcuts/);
		const pages = Math.ceil(SHORTCUT_COUNT / visibleShortcuts(18));
		for (let i = 0; i < pages; i++) stdin.write('\x1B[6~');
		await waitForFrame(lastFrame, shortcutsWindow(18, SHORTCUT_COUNT));

		// Growing pulls the top row up so the taller window still ends on the
		// last shortcut.
		const topAfterGrow = SHORTCUT_COUNT - visibleShortcuts(24);
		process.stdout.rows = 24;
		process.stdout.emit('resize');
		await waitForFrame(lastFrame, shortcutsWindow(24, topAfterGrow));

		// Shrinking again keeps that top row instead of jumping back down.
		process.stdout.rows = 16;
		process.stdout.emit('resize');
		await waitForFrame(lastFrame, shortcutsWindow(16, topAfterGrow));
		t.regex(stripAnsi(lastFrame() ?? ''), shortcutRow(topAfterGrow));
		unmount();
	});
});

test.serial('UserInput shows every shortcut without a scroll hint on a tall terminal', async t => {
	await withTerminalRows(60, async () => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		stdin.write('?');
		await waitForFrame(lastFrame, /Keyboard Shortcuts/);
		const frame = stripAnsi(lastFrame() ?? '');
		t.regex(frame, shortcutRow(0));
		t.regex(frame, shortcutRow(-1));
		t.regex(frame, /Press \? or Esc to close/);
		t.notRegex(frame, /↑\/↓ scroll/);
		unmount();
	});
});

test.serial('UserInput keeps the voice state on the one mode line under the shortcuts overlay', async t => {
	const originalColumns = process.stdout.columns;
	process.stdout.columns = 60;
	try {
		await withTerminalRows(18, async () => {
			const {stdin, lastFrame, unmount} = render(
				<TestWrapper>
					<UserInput
						forceFocus={true}
						voice={{state: 'listening'}}
					/>
				</TestWrapper>,
			);

			stdin.write('?');
			await waitForFrame(lastFrame, /Keyboard Shortcuts/);
			const frame = stripAnsi(lastFrame() ?? '');
			const lines = frame.split('\n');
			// The voice state shares the status row the overlay already budgets
			// for, so it stays visible and adds no rows.
			const modeLine = lines.find(line => /● listening/.test(line));
			t.truthy(modeLine);
			t.regex(modeLine ?? '', /normal/);
			t.regex(frame, /\? or Esc to close/);
			t.regex(frame, /╰─+╯/);
			t.true(lines.length <= 18 - APP_FRAME_PADDING_ROWS);
			unmount();
		});
	} finally {
		process.stdout.columns = originalColumns;
	}
});

test('UserInput types ? literally when the prompt is not empty', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	stdin.write('why');
	await waitForFrame(lastFrame, /why/);
	stdin.write('?');
	await waitForFrame(lastFrame, /why\?/);
	t.notRegex(lastFrame()!, /Keyboard Shortcuts/);
	unmount();
});

test('UserInput renders development mode indicator', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput developmentMode="normal" />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /normal mode on/); // Development mode indicator
	unmount();
});

// Serial: this test mutates the global process.stdout.columns. Run alone so the
// forced width can't leak into a concurrently-rendering sibling test.
// Inline mode: the transcript is printed by Ink's <Static> at column 0, which
// no wrapper can shift, so the prompt box drops its centring to share that
// left edge instead of sitting a couple of columns inside it.
test.serial('UserInput sits flush left when it is not centered', t => {
	const originalColumns = process.stdout.columns;
	Object.defineProperty(process.stdout, 'columns', {
		value: 100,
		configurable: true,
	});

	try {
		const indents = (centered: boolean) => {
			const {lastFrame, unmount} = render(
				<TestWrapper>
					<UserInput developmentMode="normal" centered={centered} />
				</TestWrapper>,
			);
			const lines = stripAnsi(lastFrame() ?? '').split('\n');
			const border = lines.find(line => line.includes('╭'))!.indexOf('╭');
			const mode = lines
				.find(line => line.includes('normal mode on'))!
				.search(/\S/);
			unmount();
			return {border, mode};
		};

		t.deepEqual(indents(false), {border: 0, mode: 1});
		// Centred is the default and keeps its inset, one step for the indicator.
		const centred = indents(true);
		t.true(centred.border > 0);
		t.is(centred.mode, centred.border + 1);
	} finally {
		Object.defineProperty(process.stdout, 'columns', {
			value: originalColumns,
			configurable: true,
		});
	}
});

test.serial(
	'UserInput aligns the mode indicator with the input box left border',
	t => {
		const originalColumns = process.stdout.columns;
		Object.defineProperty(process.stdout, 'columns', {
			value: 100,
			configurable: true,
		});

		try {
			const {lastFrame, unmount} = render(
				<TestWrapper>
					<UserInput developmentMode="normal" />
				</TestWrapper>,
			);

			const output = stripAnsi(lastFrame() ?? '');
			const lines = output.split('\n');

			const borderLine = lines.find(line => line.includes('╭'));
			const modeLine = lines.find(line => line.includes('normal mode on'));
			t.truthy(borderLine, 'Should find the input box top border');
			t.truthy(modeLine, 'Should find the mode indicator line');

			const borderIndent = borderLine!.indexOf('╭');
			const modeIndent = modeLine!.search(/\S/);
			t.is(
				modeIndent,
				borderIndent + 1,
				'Mode indicator text should start one step to the right of the input box border',
			);

			unmount();
		} finally {
			Object.defineProperty(process.stdout, 'columns', {
				value: originalColumns,
				configurable: true,
			});
		}
	},
);

// Serial: these mutate the global process.stdout.columns. Run alone so the
// forced width can't leak into a concurrently-rendering sibling test.
test.serial(
	'UserInput keeps the left border, prompt marker, and placeholder start visible below the 40-col width floor',
	t => {
		const originalColumns = process.stdout.columns;
		// Narrower than PROMPT_WIDTH_MIN (40): before the fix, the box's width
		// floor exceeded the terminal it was centered in, so Ink gave it a
		// negative left offset and clipped the border/marker/placeholder start.
		Object.defineProperty(process.stdout, 'columns', {
			value: 30,
			configurable: true,
		});

		try {
			const {lastFrame, unmount} = render(
				<TestWrapper>
					<UserInput forceFocus={true} />
				</TestWrapper>,
			);

			const output = stripAnsi(lastFrame() ?? '');
			t.regex(output, /╭/, 'left border must be on-screen, not clipped');
			t.regex(output, />\s/, 'prompt marker must be on-screen, not clipped');
			t.regex(
				output,
				/Ask/,
				'the start of the placeholder must be visible, not cut off from the left',
			);
			unmount();
		} finally {
			Object.defineProperty(process.stdout, 'columns', {
				value: originalColumns,
				configurable: true,
			});
		}
	},
);

test.serial(
	'UserInput input box never exceeds the terminal width it is centered in',
	t => {
		const originalColumns = process.stdout.columns;
		Object.defineProperty(process.stdout, 'columns', {
			value: 20,
			configurable: true,
		});

		try {
			const {lastFrame, unmount} = render(
				<TestWrapper>
					<UserInput forceFocus={true} />
				</TestWrapper>,
			);

			const output = stripAnsi(lastFrame() ?? '');
			const borderLine = output.split('\n').find(line => line.includes('╭'));
			t.truthy(borderLine, 'left border must be on-screen, not clipped');
			// The old unclamped floor (40) would have pushed this line's rendered
			// content well past the 20-column terminal; every line must fit.
			for (const line of output.split('\n')) {
				t.true(
					line.length <= 20,
					`line exceeds the 20-column terminal width: ${JSON.stringify(line)}`,
				);
			}
			unmount();
		} finally {
			Object.defineProperty(process.stdout, 'columns', {
				value: originalColumns,
				configurable: true,
			});
		}
	},
);

test('UserInput renders auto-accept mode indicator', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput developmentMode="auto-accept" />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /auto-accept mode/); // Auto-accept mode indicator
	unmount();
});

test('UserInput renders plan mode indicator', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput developmentMode="plan" />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /plan mode/); // Plan mode indicator
	unmount();
});

test('UserInput renders with custom commands', t => {
	const customCommands = ['custom-command', 'another-command'];
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput customCommands={customCommands} />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	unmount();
});

test('UserInput calls onSubmit when message is submitted', t => {
	let submittedMessage = '';
	const handleSubmit = (message: string) => {
		submittedMessage = message;
	};

	const {lastFrame, stdin, unmount} = render(
		<TestWrapper>
			<UserInput onSubmit={handleSubmit} />
		</TestWrapper>,
	);

	t.truthy(lastFrame());
	// Note: Testing actual user interaction with stdin is complex
	// This test verifies the component renders with onSubmit callback
	unmount();
});

test('UserInput renders while busy (Escape deferred to global handler)', t => {
	// When busy, UserInput no longer owns cancellation; the section-level handler
	// does. UserInput just swallows Escape so it doesn't clear the input.
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput isBusy={true} disabled={true} />
		</TestWrapper>,
	);

	t.truthy(lastFrame());
	unmount();
});

test('UserInput reports and restores submitted drafts with attachments', async t => {
	let submittedMessage = '';
	let submittedDraft:
		| Parameters<
				NonNullable<React.ComponentProps<typeof UserInput>['onSubmittedDraft']>
		  >[0]
		| null = null;

	const restoreDraft = {
		id: 1,
		inputState: {
			displayValue: 'edit this request',
			placeholderContent: {},
		},
		attachments: [{data: 'abc', mediaType: 'image/png'}],
	};

	const {stdin, lastFrame, rerender, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				onSubmit={message => {
					submittedMessage = message;
				}}
				onSubmittedDraft={draft => {
					submittedDraft = draft;
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('original');
	await waitForFrame(lastFrame, /original/);
	stdin.write('\r');
	await waitForCondition(() => submittedMessage === 'original');

	t.is(submittedDraft?.inputState.displayValue, 'original');
	t.deepEqual(submittedDraft?.inputState.placeholderContent, {});
	t.deepEqual(submittedDraft?.attachments, []);

	rerender(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				onSubmit={message => {
					submittedMessage = message;
				}}
				restoreSubmittedDraft={restoreDraft}
			/>
		</TestWrapper>,
	);
	await waitForFrame(lastFrame, /edit this request/);

	t.regex(lastFrame()!, /\[image #1: image\]/);
	unmount();
});

test('UserInput reports a restored draft as applied so a remount cannot apply it again', async t => {
	let applied = 0;
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				onSubmit={() => {}}
				restoreSubmittedDraft={{
					id: 1,
					inputState: {displayValue: 'cancelled prompt', placeholderContent: {}},
					attachments: [],
				}}
				onRestoreSubmittedDraftApplied={() => {
					applied++;
				}}
			/>
		</TestWrapper>,
	);
	await waitForFrame(lastFrame, /cancelled prompt/);
	await waitForCondition(() => applied > 0);

	t.is(applied, 1);
	unmount();
});

test('UserInput queues submitted messages while busy', async t => {
	let submittedMessage = '';
	let queuedMessage = '';
	let queuedDisplay = '';

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				isBusy={true}
				onSubmit={message => {
					submittedMessage = message;
				}}
				onQueueMessage={message => {
					queuedMessage = message.message;
					queuedDisplay = message.displayValue;
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('queued while busy');
	await waitForFrame(lastFrame, /queued while busy/);
	stdin.write('\r');
	await waitForCondition(() => queuedMessage === 'queued while busy');

	t.is(submittedMessage, '');
	t.is(queuedMessage, 'queued while busy');
	t.is(queuedDisplay, 'queued while busy');
	unmount();
});

test('UserInput submits slash commands immediately while busy', async t => {
	let submittedMessage = '';
	let queuedMessage = '';

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				isBusy={true}
				onSubmit={message => {
					submittedMessage = message;
				}}
				onQueueMessage={message => {
					queuedMessage = message.message;
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('/help');
	await waitForFrame(lastFrame, /\/help/);
	stdin.write('\r');
	await waitForCondition(() => submittedMessage === '/help');

	t.is(submittedMessage, '/help');
	t.is(queuedMessage, '');
	unmount();
});

test('UserInput renders queued messages while busy', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				isBusy={true}
				queuedMessages={[
					{
						id: 'queued-1',
						message: 'first full message',
						displayValue: 'first queued message',
					},
					{
						id: 'queued-2',
						message: 'second full message',
						displayValue: 'second queued message',
						images: [{data: 'abc', mediaType: 'image/png'}],
					},
				]}
			/>
		</TestWrapper>,
	);

	const output = lastFrame()!;
	t.regex(output, /Queued messages/);
	t.regex(output, /first queued message/);
	t.regex(output, /second queued message/);
	t.regex(output, /1 image/);
	unmount();
});

// Serial: this test mutates the global process.stdout.columns. Run alone so the
// narrowed width can't leak into a concurrently-rendering sibling test.
test.serial('UserInput truncates long queued messages on narrow terminals', t => {
	const originalColumns = process.stdout.columns;
	// Force a narrow terminal so width-based truncation must kick in.
	Object.defineProperty(process.stdout, 'columns', {
		value: 40,
		configurable: true,
	});

	try {
		const longMessage =
			'this is a very long queued message that should be truncated because it far exceeds the narrow terminal width available';
		const {lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput
					forceFocus={true}
					isBusy={true}
					queuedMessages={[
						{id: 'queued-1', message: longMessage, displayValue: longMessage},
					]}
				/>
			</TestWrapper>,
		);

		const output = lastFrame() ?? '';
		// Truncated with the shared ellipsis, and the tail is dropped.
		t.regex(output, /\.\.\./);
		t.notRegex(output, /terminal width available/);
		// The queued-message line itself fits within the terminal width. Scope to
		// that line rather than every rendered line: the component truncates the
		// message deterministically, whereas the decorative section header relies
		// on Ink's ambient wrapping, which can flake under deferred re-layout.
		const messageLine = output
			.split('\n')
			.find(line => line.includes('this is a very long'));
		t.truthy(messageLine);
		t.true(stripAnsi(messageLine ?? '').length <= 40);
		unmount();
	} finally {
		Object.defineProperty(process.stdout, 'columns', {
			value: originalColumns,
			configurable: true,
		});
	}
});

// Serial: this test mutates the global process.stdout.columns. Run alone so the
// narrowed width can't leak into a concurrently-rendering sibling test.
test.serial('UserInput keeps a long CJK queued message on a single row', t => {
	const originalColumns = process.stdout.columns;
	Object.defineProperty(process.stdout, 'columns', {
		value: 80,
		configurable: true,
	});

	try {
		// Every character here is a CJK ideograph, 2 terminal columns wide -
		// the exact repro from the bug report. formatQueuedMessage budgeted the
		// truncation in UTF-16 units, so this ran to roughly twice the terminal
		// width and wrapped: two full rows plus a dangling row of only "...".
		const cjkMessage = '请把所有的测试用例都重新运行一遍然后告诉我结果'.repeat(4);
		const {lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput
					forceFocus={true}
					isBusy={true}
					queuedMessages={[
						{id: 'queued-1', message: cjkMessage, displayValue: cjkMessage},
					]}
				/>
			</TestWrapper>,
		);

		const lines = stripAnsi(lastFrame() ?? '').split('\n');
		// Rows are bordered ("│ ... │") and right-padded to the box width, so
		// isolate each row's content before checking it - a naive trim() leaves
		// the border character behind and never matches a bare "...".
		const rowContent = (line: string) =>
			line.replace(/^\s*│\s?/, '').replace(/\s*│\s*$/, '').trim();
		t.true(lines.some(line => rowContent(line).includes('...')));
		t.false(lines.some(line => rowContent(line) === '...'));
		unmount();
	} finally {
		Object.defineProperty(process.stdout, 'columns', {
			value: originalColumns,
			configurable: true,
		});
	}
});

// Serial: this test mutates the global process.stdout.columns. Run alone so the
// narrowed width can't leak into a concurrently-rendering sibling test.
test.serial('UserInput keeps queued messages on one row inside the prompt box at 60 cols', t => {
	const originalColumns = process.stdout.columns;
	Object.defineProperty(process.stdout, 'columns', {
		value: 60,
		configurable: true,
	});

	try {
		// formatQueuedMessage used to budget against the terminal width, but the
		// row renders inside the prompt box, which is 4 columns narrower plus its
		// own border and padding, so the "..." wrapped onto a second row.
		const ascii =
			'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike';
		const cjk = '请把所有的测试用例都重新运行一遍然后告诉我结果'.repeat(4);
		const {lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput
					forceFocus={true}
					isBusy={true}
					queuedMessages={[
						{id: 'q-ascii', message: ascii, displayValue: ascii},
						{
							id: 'q-cjk',
							message: cjk,
							displayValue: cjk,
							images: [{data: 'abc', mediaType: 'image/png'}],
						},
					]}
				/>
			</TestWrapper>,
		);

		const lines = stripAnsi(lastFrame() ?? '').split('\n');
		const asciiRow = lines.find(line => line.includes('alpha bravo'));
		const cjkRow = lines.find(line => line.includes('请把所有'));
		t.truthy(asciiRow);
		t.truthy(cjkRow);
		// The ellipsis (and the image suffix) land on the message's own row.
		t.true(asciiRow!.includes('...'), asciiRow);
		t.true(cjkRow!.includes('...'), cjkRow);
		t.true(cjkRow!.includes('(1 image)'), cjkRow);
		unmount();
	} finally {
		Object.defineProperty(process.stdout, 'columns', {
			value: originalColumns,
			configurable: true,
		});
	}
});

test('UserInput navigates queued messages while busy with empty input', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				isBusy={true}
				queuedMessages={[
					{id: 'queued-1', message: 'first', displayValue: 'first queued'},
					{id: 'queued-2', message: 'second', displayValue: 'second queued'},
				]}
			/>
		</TestWrapper>,
	);

	stdin.write('\u001B[B');
	await wait(50);

	const output = lastFrame()!;
	t.regex(output, /▸ first queued/);
	t.notRegex(output, /▸ second queued/);
	unmount();
});

test('UserInput loads selected queued message for editing while idle', async t => {
	let removedId = '';

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				queuedMessages={[
					{id: 'queued-1', message: 'first', displayValue: 'first queued'},
					{id: 'queued-2', message: 'second', displayValue: 'second queued'},
				]}
				onRemoveQueuedMessage={id => {
					removedId = id;
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('\u001B[B');
	await wait(50);
	stdin.write('\u001B[B');
	await wait(50);
	stdin.write('\r');
	await wait(50);

	t.is(removedId, 'queued-2');
	t.regex(lastFrame()!, /second queued/);
	unmount();
});

test('UserInput loads selected queued message for editing while busy', async t => {
	let removedId = '';

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				isBusy={true}
				queuedMessages={[
					{id: 'queued-1', message: 'first', displayValue: 'first queued'},
					{id: 'queued-2', message: 'second', displayValue: 'second queued'},
				]}
				onRemoveQueuedMessage={id => {
					removedId = id;
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('\u001B[B');
	await wait(50);
	stdin.write('\u001B[B');
	await wait(50);
	stdin.write('\r');
	await wait(50);

	t.is(removedId, 'queued-2');
	t.regex(lastFrame()!, /second queued/);
	unmount();
});

test('UserInput up arrow returns from the first queued message to the input', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				isBusy={true}
				queuedMessages={[
					{id: 'queued-1', message: 'first', displayValue: 'first queued'},
					{id: 'queued-2', message: 'second', displayValue: 'second queued'},
				]}
			/>
		</TestWrapper>,
	);

	// Enter the queue, then step back up to the input.
	stdin.write('\u001B[B');
	await wait(50);
	t.regex(lastFrame()!, /▸ first queued/);

	stdin.write('\u001B[A');
	await wait(50);

	const output = lastFrame()!;
	t.notRegex(output, /▸ first queued/);
	t.notRegex(output, /▸ second queued/);
	unmount();
});

test('UserInput moves the selected queued message with Left and Right', async t => {
	const moves: string[] = [];
	const {stdin, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				isBusy={true}
				queuedMessages={[
					{id: 'queued-1', message: 'first', displayValue: 'first queued'},
				]}
				onMoveQueuedMessage={(id, direction) => {
					moves.push(`${id} ${direction}`);
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('\u001B[D'); // nothing selected yet
	await wait(50);
	stdin.write('\u001B[B');
	await wait(50);
	stdin.write('\u001B[D');
	await wait(50);
	stdin.write('\u001B[C');
	await waitForCondition(() => moves.length === 2);

	t.deepEqual(moves, ['queued-1 earlier', 'queued-1 later']);
	unmount();
});

test('UserInput removes selected queued message with Delete', async t => {
	let removedId = '';
	const QueueHarness = () => {
		const [messages, setMessages] = React.useState([
			{id: 'queued-1', message: 'first', displayValue: 'first queued'},
			{id: 'queued-2', message: 'second', displayValue: 'second queued'},
		]);

		return (
			<UserInput
				forceFocus={true}
				isBusy={true}
				queuedMessages={messages}
				onRemoveQueuedMessage={id => {
					removedId = id;
					setMessages(current =>
						current.filter(message => message.id !== id),
					);
				}}
			/>
		);
	};

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<QueueHarness />
		</TestWrapper>,
	);

	stdin.write('\u001B[B');
	await wait(50);
	stdin.write('\u001B[3;5~');
	await wait(50);

	t.is(removedId, 'queued-1');
	t.notRegex(lastFrame()!, /first queued/);

	unmount();
});

test('UserInput calls onToggleMode when provided', t => {
	let toggleCalled = false;
	const handleToggle = () => {
		toggleCalled = true;
	};

	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput onToggleMode={handleToggle} />
		</TestWrapper>,
	);

	t.truthy(lastFrame());
	// Note: Actual toggle invocation requires Shift+Tab simulation
	unmount();
});

test('UserInput renders bash mode indicator when input starts with !', t => {
	// This test verifies the component can handle bash mode
	// Actual input testing requires stdin manipulation
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	t.truthy(lastFrame());
	unmount();
});

test('UserInput renders help text when not disabled', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	// New design: heading removed, shorter placeholder inside rounded border
	t.regex(output!, /Ask anything\.\.\./);
	t.notRegex(output!, /What would you like me to help with\?/);
	unmount();
});

test('UserInput hides help text when disabled', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput disabled={true} />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /What would you like me to help with\?/);
	t.notRegex(output!, /Ask anything\.\.\./);
	unmount();
});

test('UserInput renders with all props provided', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				onSubmit={() => {}}
				placeholder="Test"
				customCommands={['test']}
				disabled={false}
				onToggleMode={() => {}}
				developmentMode="normal"
			/>
		</TestWrapper>,
	);

	t.truthy(lastFrame());
	unmount();
});

// ============================================================================
// File Autocomplete UI Tests
// ============================================================================

test('UserInput renders file autocomplete suggestions header', t => {
	// Note: Testing file autocomplete requires state manipulation
	// This test verifies the component structure supports it
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	// File suggestions would appear when @ is typed and files are found
	unmount();
});

test('UserInput responsive placeholder for narrow terminals', t => {
	// Test that placeholder adapts to terminal width
	// The actual implementation uses useResponsiveTerminal hook
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	// Placeholder text should be present (either long or short version)
	unmount();
});

// ============================================================================
// Integration Tests
// ============================================================================

test('UserInput maintains state across renders', t => {
	const {lastFrame, rerender, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	const firstRender = lastFrame();
	t.truthy(firstRender);

	rerender(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	const secondRender = lastFrame();
	t.truthy(secondRender);
	unmount();
});

test('UserInput renders with default development mode', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	// Default mode is 'normal'
	t.regex(output!, /normal mode/);
	unmount();
});

test('UserInput handles empty custom commands array', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput customCommands={[]} />
		</TestWrapper>,
	);

	t.truthy(lastFrame());
	unmount();
});

test('UserInput component structure is valid', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.true(output!.length > 0);
	unmount();
});

test('UserInput does not treat carriage return as a multiline shortcut', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>,
	);

	stdin.write('a');
	await new Promise(resolve => setTimeout(resolve, 20));
	stdin.write('\r');
	await new Promise(resolve => setTimeout(resolve, 20));
	stdin.write('b');
	await new Promise(resolve => setTimeout(resolve, 20));

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /b/);
	unmount();
});

// ============================================================================
// Compact Tool Display Tests
// ============================================================================

test('UserInput shows Ctrl+O expand hint when disabled with compact display on', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				disabled={true}
				onToggleCompactDisplay={() => {}}
				compactToolDisplay={true}
			/>
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Ctrl\+O.*expand/);
	unmount();
});

test('UserInput shows Ctrl+O compact hint when disabled with compact display off', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				disabled={true}
				onToggleCompactDisplay={() => {}}
				compactToolDisplay={false}
			/>
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Ctrl\+O.*compact/);
	unmount();
});

test('UserInput does not show Ctrl+O hint when onToggleCompactDisplay is not provided', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput disabled={true} />
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /Ctrl\+O|ctrl-o/i);
	unmount();
});

test('UserInput renders the task badge when taskInfo is provided', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				onToggleTaskList={() => {}}
				taskInfo={{
					totalCount: 4,
					completedCount: 2,
					inProgressCount: 1,
					isHidden: true,
					hasUnread: false,
				}}
			/>
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Tasks \(~2\/4 Ctrl\+T\)/);
	unmount();
});

test('UserInput renders the task badge when disabled and taskInfo is provided', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				disabled={true}
				onToggleTaskList={() => {}}
				taskInfo={{
					totalCount: 3,
					completedCount: 1,
					inProgressCount: 1,
					isHidden: true,
					hasUnread: true,
				}}
			/>
		</TestWrapper>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Tasks \(~1\/3\* Ctrl\+T\)/);
	unmount();
});

test('UserInput calls onToggleTaskList when ctrl+t is pressed', async t => {
	let toggles = 0;

	const {stdin, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} onToggleTaskList={() => toggles++} />
		</TestWrapper>,
	);

	stdin.write('\u0014');
	await waitForCondition(() => toggles === 1);

	t.is(toggles, 1);
	unmount();
});

test('UserInput calls onToggleTaskList when ctrl+t is pressed while disabled', async t => {
	// The task list is on screen precisely while the agent is working, which is
	// when the input is disabled - so the binding has to survive that guard.
	let toggles = 0;

	const {stdin, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				disabled={true}
				onToggleTaskList={() => toggles++}
			/>
		</TestWrapper>,
	);

	stdin.write('\u0014');
	await waitForCondition(() => toggles === 1);

	t.is(toggles, 1);
	unmount();
});

test('UserInput does not insert a literal character when ctrl+t is pressed', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} onToggleTaskList={() => {}} />
		</TestWrapper>,
	);

	stdin.write('hi');
	await waitForFrame(lastFrame, /hi/);
	stdin.write('\u0014');
	await wait(50);

	t.notRegex(lastFrame()!, /hit/);
	unmount();
});

test('UserInput calls onToggleReasoningExpanded when ctrl+n is pressed', async t => {
	let toggles = 0;

	const {stdin, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				onToggleReasoningExpanded={() => toggles++}
			/>
		</TestWrapper>,
	);

	stdin.write('\u000e');
	await waitForCondition(() => toggles === 1);

	t.is(toggles, 1);
	unmount();
});

test('UserInput does not insert a literal character when ctrl+n is pressed', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} onToggleReasoningExpanded={() => {}} />
		</TestWrapper>,
	);

	stdin.write('hi');
	await waitForFrame(lastFrame, /hi/);
	stdin.write('\u000e');
	await wait(50);

	t.notRegex(lastFrame()!, /hig/);
	unmount();
});

// ============================================================================
// Undo / Redo (Ctrl+Z / Ctrl+Y) Tests
// ============================================================================

test('UserInput undoes the last edit with ctrl+z', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	stdin.write('abcde');
	await waitForFrame(lastFrame, /abcde/);

	// Ctrl+Z (0x1A) should revert the last edit. Watch for a frame WITHOUT the
	// full value: the value must shrink (how far depends on paste detection,
	// which may collapse a rapid keystroke run into one edit).
	stdin.write('\u001a');
	await waitForCondition(() => !/abcde/.test(lastFrame() ?? ''));
	await wait(50);

	t.notRegex(lastFrame()!, /abcde/);
	unmount();
});

test('UserInput redoes an undone edit with ctrl+y', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	stdin.write('abcde');
	await waitForFrame(lastFrame, /abcde/);

	// Undo with Ctrl+Z, settle so the redo stack commits, then redo with Ctrl+Y.
	stdin.write('\u001a');
	await waitForCondition(() => !/abcde/.test(stripAnsi(lastFrame() ?? '')));
	await wait(100);

	stdin.write('\u0019');
	await wait(100);
	await waitForCondition(() => /abcde/.test(stripAnsi(lastFrame() ?? '')));

	t.regex(stripAnsi(lastFrame()!), /abcde/);
	unmount();
});

test('UserInput puts the caret at the end of a redone edit', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	stdin.write('abcde');
	await waitForFrame(lastFrame, /abcde/);

	stdin.write('\u001a');
	await waitForCondition(() => !/abcde/.test(stripAnsi(lastFrame() ?? '')));
	await wait(100);

	stdin.write('\u0019');
	await waitForFrame(lastFrame, /abcde/);
	await wait(100);

	// Undo/redo restore a whole value and carry no caret of their own, so the
	// caret must land at the end. It used to keep the offset the undo clamped it
	// to (0), which sent the next keystroke to the front: "Xabcde".
	stdin.write('X');
	await waitForFrame(lastFrame, /abcdeX/);

	t.regex(stripAnsi(lastFrame()!), /abcdeX/);
	t.notRegex(stripAnsi(lastFrame()!), /Xabcde/);
	unmount();
});

test('UserInput ctrl+z does not insert a literal character', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	// Not 'ab': the status row's "(Shift+Tab to cycle)" hint contains it.
	stdin.write('xy');
	await waitForFrame(lastFrame, /xy/);
	stdin.write('\u001a');
	await wait(50);

	// Undo should remove "y", not append a control character.
	t.notRegex(lastFrame()!, /xy/);
	unmount();
});

// ============================================================================
// Command Completion Navigation Tests
// ============================================================================

// Test commands to ensure completions appear in test environment
const TEST_COMMANDS = ['test-clear', 'test-help', 'test-exit'];

test('arrow key navigation updates the selected completion', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} customCommands={TEST_COMMANDS} />
		</TestWrapper>,
	);

	stdin.write('/');
	await wait();
	await wait();

	const beforeNav = lastFrame()!;
	t.regex(beforeNav, /Available commands:/);
	t.regex(beforeNav, /▸ \//);

	stdin.write('\u001B[B');
	await wait();

	const afterDown = lastFrame()!;
	t.regex(afterDown, /Available commands:/);
	t.notRegex(afterDown, /^.*▸ \/.*\n.*▸ \//s);

	unmount();
});

test('Enter selects the highlighted completion and populates the input', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} customCommands={TEST_COMMANDS} />
		</TestWrapper>,
	);

	stdin.write('/');
	await wait();
	await wait();

	t.regex(lastFrame()!, /Available commands:/);

	stdin.write('\r');
	await wait();

	const afterEnter = lastFrame()!;
	t.notRegex(afterEnter, /Available commands:/);
	t.regex(afterEnter, /\/\w+/);

	unmount();
});

test('typing a space after a command hides completions so args submit', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} customCommands={TEST_COMMANDS} />
		</TestWrapper>,
	);

	stdin.write('/test');
	await wait();
	await wait();

	// While still typing the command name, completions are visible
	t.regex(lastFrame()!, /Available commands:/);

	// Once a space is typed, the user is entering arguments - completions hide
	// so Enter submits the full `/test arg` instead of selecting `/test`
	stdin.write(' arg');
	await wait();

	const afterArg = lastFrame()!;
	t.notRegex(afterArg, /Available commands:/);
	t.regex(afterArg, /\/test arg/);

	unmount();
});

test('Enter submits a command typed in full on the first press', async t => {
	// The highlighted completion is exactly what was typed, so there is nothing
	// to select. Enter used to "select" it anyway, close the menu and stop,
	// needing a second Enter to run the command.
	let submitted: string | null = null;
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				customCommands={TEST_COMMANDS}
				onSubmit={message => {
					submitted = message;
				}}
			/>
		</TestWrapper>,
	);
	t.teardown(unmount);

	stdin.write('/test-help');
	await waitForFrame(lastFrame, /Available commands:/);
	await wait(50);
	stdin.write('\r');
	await waitForCondition(() => submitted !== null);

	t.is(submitted, '/test-help');
});

test('Enter on a partly typed command still completes it without submitting', async t => {
	let submitted: string | null = null;
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				customCommands={TEST_COMMANDS}
				onSubmit={message => {
					submitted = message;
				}}
			/>
		</TestWrapper>,
	);
	t.teardown(unmount);

	stdin.write('/test-he');
	await waitForFrame(lastFrame, /Available commands:/);
	await wait(50);
	stdin.write('\r');
	await waitForCondition(
		() => !/Available commands:/.test(stripAnsi(lastFrame() ?? '')),
	);
	await wait(50);

	t.regex(stripAnsi(lastFrame()!), /\/test-help/);
	t.is(submitted, null);
});

test('Escape on an empty composer does not offer to clear', async t => {
	// Nothing to clear: no text, no attachments, no active editor pill.
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	stdin.write('\u001B');
	// Can't synchronize on a second keystroke here: any other key - including
	// one sent purely to prove Escape's handler has run - dismisses the hint
	// itself (user-input.tsx's own "clear clear message on other input"), so
	// it would pass whether or not Escape actually skipped showing it. 500ms
	// is generous slack for a synchronous state update with no async work in
	// between.
	await wait(500);

	t.notRegex(lastFrame()!, /Press escape again to clear/);
	unmount();
});

test('Escape still offers to clear when the composer has text', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	stdin.write('hello');
	await waitForFrame(lastFrame, /hello/);
	stdin.write('\u001B');
	await waitForFrame(lastFrame, /Press escape again to clear/);

	stdin.write('\u001B');
	await waitForCondition(
		() => !/hello/.test(stripAnsi(lastFrame() ?? '')),
	);

	t.notRegex(stripAnsi(lastFrame()!), /Press escape again to clear/);
	unmount();
});

test('Escape with only an active editor pill still offers to clear, and clearing dismisses it', async t => {
	// The pill is the only clearable thing here - an empty-input skip must not
	// strand it undismissable.
	let dismissed = 0;
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				activeEditor={{fileName: 'app.ts'}}
				onDismissActiveEditor={() => {
					dismissed++;
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('\u001B');
	await waitForFrame(lastFrame, /Press escape again to clear/);

	stdin.write('\u001B');
	await waitForCondition(() => dismissed > 0);

	t.is(dismissed, 1);
	unmount();
});

test('completion menu dismissal/reset after selection or escape', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} customCommands={TEST_COMMANDS} />
		</TestWrapper>,
	);

	stdin.write('/');
	await wait();
	await wait();

	t.regex(lastFrame()!, /Available commands:/);

	stdin.write('\r');
	await wait();

	t.notRegex(lastFrame()!, /Available commands:/);

	// After Enter selects, input has the command - press Escape TWICE to clear it
	stdin.write('\u001B');
	await wait();
	stdin.write('\u001B');
	await wait();

	stdin.write('/');
	await wait();
	await wait();

	t.regex(lastFrame()!, /Available commands:/);

	stdin.write('\u001B');
	await wait();
	stdin.write('\u001B');
	await wait();

	const afterEsc = lastFrame()!;
	t.notRegex(afterEsc, /Available commands:/);

	unmount();
});

test('UserInput renders completions text when typing /', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput customCommands={['help', 'model']} />
		</TestWrapper>
	);

	await new Promise(resolve => setTimeout(resolve, 50));
	stdin.write('/');
	await new Promise(resolve => setTimeout(resolve, 150));
	await wait();

	const output = lastFrame()!;
	t.truthy(output);
	t.regex(output, /Available commands:/);
	unmount();
});

test('UserInput windows long slash completion lists', async t => {
	const commands = Array.from(
		{length: 14},
		(_, index) => `zz-window-${String(index).padStart(2, '0')}`,
	);
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} customCommands={commands} />
		</TestWrapper>,
	);

	stdin.write('/zz');
	await wait();
	await wait();

	const firstFrame = lastFrame()!;
	const firstVisibleCommands = firstFrame
		.split('\n')
		.filter(line => /\/zz-window-\d{2}/.test(line));

	t.is(firstVisibleCommands.length, 10);
	t.regex(firstFrame, /\/zz-window-00/);
	t.regex(firstFrame, /\/zz-window-09/);
	t.notRegex(firstFrame, /\/zz-window-10/);
	t.regex(firstFrame, /Showing 1-10 of 14/);

	for (let i = 0; i < 11; i++) {
		stdin.write('\u001B[B');
		await wait(25);
	}

	const laterFrame = lastFrame()!;
	t.notRegex(laterFrame, /\/zz-window-00/);
	t.regex(laterFrame, /▸ \/zz-window-11/);
	t.regex(laterFrame, /Showing 5-14 of 14/);

	unmount();
});

test.serial('UserInput warns about an unresolved @mention, then sends it with a note', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'unresolved-mention-'));
	writeFileSync(join(dir, 'notes.txt'), '');
	const cwd = process.cwd();
	process.chdir(dir);
	clearFileListCache();
	t.teardown(() => {
		process.chdir(cwd);
		clearFileListCache();
		rmSync(dir, {recursive: true, force: true});
	});

	const submitted: string[] = [];
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				onSubmit={message => {
					submitted.push(message);
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('read @missing.ts');
	await waitForFrame(lastFrame, /read @missing\.ts/);

	stdin.write('\r');
	await waitForFrame(
		lastFrame,
		/Could not attach @missing\.ts: file not found/,
	);
	t.deepEqual(submitted, [], 'the first Enter must not send the message');

	// Editing the prompt clears the warning instead of letting a stale one
	// apply to the corrected text.
	stdin.write('x');
	await waitForCondition(
		() => !/Could not attach @missing\.ts/.test(stripAnsi(lastFrame() ?? '')),
	);

	stdin.write('\r');
	await waitForFrame(
		lastFrame,
		/Could not attach @missing\.tsx: file not found/,
	);
	t.deepEqual(submitted, []);

	// A second Enter on the unchanged prompt sends it, with a note so the
	// model knows the mention was not attached.
	stdin.write('\r');
	await waitForCondition(() => submitted.length === 1);
	t.true(submitted[0]!.startsWith('Note: these @file mentions'));
	t.true(submitted[0]!.includes('- @missing.tsx: file not found'));
	t.true(submitted[0]!.includes('read @missing.tsx'));
	unmount();
});

test('UserInput windows long file mention lists', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'file-window-'));
	for (let i = 1; i <= 8; i++) writeFileSync(join(dir, `zzfile${i}.txt`), '');
	const cwd = process.cwd();
	process.chdir(dir);
	clearFileListCache();
	t.teardown(() => {
		process.chdir(cwd);
		clearFileListCache();
		rmSync(dir, {recursive: true, force: true});
	});

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	stdin.write('@zzfile');
	// The file walk is async; wait for the list rather than a fixed delay.
	for (let i = 0; i < 40 && !/Showing/.test(lastFrame()!); i++) {
		await wait(50);
	}
	t.regex(lastFrame()!, /Showing 1-5 of 8/);

	// Moving past the fifth row scrolls the list, so the highlight stays on a
	// drawn file instead of moving onto ones that are not shown.
	for (let i = 0; i < 7; i++) {
		stdin.write('\u001B[B');
		await wait(50);
		t.regex(lastFrame()!, /▸ zzfile\d\.txt/);
	}
	t.notRegex(lastFrame()!, /Showing 1-5 of 8/);

	unmount();
});

// Regression (#1557): a multi-line draft taller than the terminal grew the
// composer past the screen instead of capping its height and scrolling to
// the cursor, pushing the box's bottom border and the mode line off screen.
test.serial(
	'UserInput caps a tall multi-line draft and keeps the cursor in view',
	async t => {
		const originalRows = process.stdout.rows;
		process.stdout.rows = 24; // maxComposerLines = min(10, 24 - 6) = 10
		try {
			const lineCount = 23;
			const draft = Array.from(
				{length: lineCount},
				(_, i) => `line${i}`,
			).join('\n');
			// Preloaded via restoreSubmittedDraft rather than typed: TextInput
			// mounts cursor-at-end on the restored value, matching a user who
			// just finished typing it, without stdin simulation (a single
			// multi-line write reads as a legacy paste and collapses into a
			// placeholder instead of literal text).
			const restoreSubmittedDraft = {
				id: 1,
				inputState: {displayValue: draft, placeholderContent: {}},
				attachments: [],
			};

			const {lastFrame, unmount} = render(
				<TestWrapper>
					<UserInput
						forceFocus={true}
						restoreSubmittedDraft={restoreSubmittedDraft}
					/>
				</TestWrapper>,
			);
			try {
				await waitForFrame(lastFrame, /line22/);

				// Rows are bordered ("│ ... │"), so isolate each row's content
				// before checking it - a naive trim() leaves the border behind.
				const rowContent = (line: string) =>
					line
						.replace(/^\s*│\s?/, '')
						.replace(/\s*│\s*$/, '')
						.trim();
				const shownLines = stripAnsi(lastFrame() ?? '')
					.split('\n')
					.map(rowContent)
					.filter(line => /^line\d+$/.test(line));

				// All 23 lines would overflow a 24-row terminal; only the last 10
				// (ending on the cursor's line) must render.
				t.deepEqual(
					shownLines,
					Array.from({length: 10}, (_, i) => `line${i + 13}`),
				);
			} finally {
				unmount();
			}
		} finally {
			process.stdout.rows = originalRows;
		}
	},
);

test('UserInput renders completions BEFORE the mode indicator (inside the input box)', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput developmentMode="normal" customCommands={['help', 'model']} />
		</TestWrapper>
	);

	await new Promise(resolve => setTimeout(resolve, 50));
	stdin.write('/');
	await new Promise(resolve => setTimeout(resolve, 150));
	await wait();

	const output = lastFrame()!;
	t.truthy(output);

	const completionsIdx = output.indexOf('Available commands:');
	const modeIdx = output.indexOf('normal mode');
	t.true(completionsIdx > -1, 'Completions text should be present');
	t.true(modeIdx > -1, 'Mode indicator should be present');
	t.true(
		completionsIdx < modeIdx,
		'Completions must render before the mode indicator (inside the bordered input box)',
	);
	unmount();
});

test('UserInput completions appear on a line above the mode indicator', async t => {
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput developmentMode="normal" customCommands={['help', 'model']} />
		</TestWrapper>
	);

	await new Promise(resolve => setTimeout(resolve, 50));
	stdin.write('/');
	await new Promise(resolve => setTimeout(resolve, 150));
	await wait();

	const output = lastFrame()!;
	const lines = output.split('\n');

	let completionLine = -1;
	let modeLine = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].includes('Available commands:')) completionLine = i;
		if (lines[i].includes('normal mode')) modeLine = i;
	}

	t.true(completionLine > -1, 'Should find completions line');
	t.true(modeLine > -1, 'Should find mode indicator line');
	t.true(
		completionLine < modeLine,
		`Completions (line ${completionLine}) must be above mode indicator (line ${modeLine})`,
	);
	unmount();
});

test('UserInput does not show completions when input is empty', t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput />
		</TestWrapper>
	);

	const output = lastFrame()!;
	t.truthy(output);
	t.notRegex(output, /Available commands:/);
	unmount();
});

// pasteEvents is a module singleton, so these run serially: a concurrently
// mounted UserInput would also receive the payload and corrupt its frame.

test.serial(
	'UserInput collapses a multi-line terminal paste into a placeholder without submitting',
	async t => {
		// The bug this guards: without bracketed paste the CR between lines
		// reached Ink as Enter and submitted the prompt mid-paste.
		let submitted = 0;

		const {lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} onSubmit={() => submitted++} />
			</TestWrapper>,
		);

		await wait(50);
		pasteEvents.emit('paste', 'line one\nline two\nline three');
		await waitForFrame(lastFrame, /\[Paste #\d+: 3 lines\]/);

		t.is(submitted, 0, 'a pasted newline must not submit the prompt');
		unmount();
	},
);

test.serial('UserInput inserts a short single-line paste literally', async t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	await wait(50);
	pasteEvents.emit('paste', 'pasted inline');
	await waitForFrame(lastFrame, /pasted inline/);

	t.notRegex(lastFrame()!, /\[Paste #/, 'short pastes stay visible as text');
	unmount();
});

test.serial('UserInput ignores terminal pastes while disabled', async t => {
	const {lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} disabled={true} />
		</TestWrapper>,
	);

	await wait(50);
	pasteEvents.emit('paste', 'should not appear');
	await wait(100);

	t.notRegex(lastFrame()!, /should not appear/);
	unmount();
});

// Serial: this sweeps timing-sensitive keystrokes across seven renders, so keep
// it from starving (or being starved by) the file's concurrent tests.
test.serial('Enter right after typing a command fragment never submits the fragment', async t => {
	// The menu opens in an effect that runs a commit after the keystroke, so an
	// Enter in that gap used to see the previous input's closed menu and submit
	// the raw fragment (#1327). The gap lasts a few event-loop turns, so sweep
	// Enter across them rather than betting on one exact timing.
	const nextTurn = () => new Promise(resolve => setImmediate(resolve));
	for (let turns = 0; turns <= 6; turns++) {
		const submitted: string[] = [];
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput
					forceFocus={true}
					customCommands={TEST_COMMANDS}
					onSubmit={message => {
						submitted.push(message);
					}}
				/>
			</TestWrapper>,
		);

		stdin.write('/test-h');
		while (!lastFrame()?.includes('/test-h')) await nextTurn();
		for (let i = 0; i < turns; i++) await nextTurn();
		stdin.write('\r');
		await wait();

		t.false(
			submitted.includes('/test-h'),
			`Enter ${turns} turn(s) after the fragment rendered must not submit it`,
		);
		unmount();
	}
});

// The kitty keyboard protocol (negotiated in 'auto' mode with kitty,
// WezTerm, Ghostty, foot and recent VS Code terminals) encodes bare Enter as
// CSI-u `\x1b[13u` instead of CR. The fragment-completion gate must treat it
// exactly like CR — otherwise `/ex` + Enter neither completes nor submits and
// the prompt looks frozen. ESC+CR is deliberately absent: `isNewlineKey`
// classifies it as Shift+Enter (Option+Enter on macOS), so it inserts a line.
for (const [label, enterSequence] of [
	['kitty CSI-u', '\u001b[13u'],
	['kitty CSI-u with modifier field', '\u001b[13;1u'],
] as const) {
	test(`Enter on a command fragment (${label}) completes it instead of vanishing`, async t => {
		const submitted: string[] = [];
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput
					forceFocus={true}
					customCommands={TEST_COMMANDS}
					onSubmit={message => {
						submitted.push(message);
					}}
				/>
			</TestWrapper>,
		);

		stdin.write('/test-h');
		await waitForFrame(lastFrame, /test-help/);
		stdin.write(enterSequence);
		await wait();

		t.deepEqual(submitted, [], 'a fragment must never be submitted');
		t.true(
			(lastFrame() ?? '').includes('/test-help'),
			`the fragment must complete to the highlighted command (${label})`,
		);
		unmount();
	});
}

test('kitty-encoded Enter submits a fully typed command', async t => {
	const submitted: string[] = [];
	const {stdin, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				customCommands={TEST_COMMANDS}
				onSubmit={message => {
					submitted.push(message);
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('/test-help');
	await wait();
	stdin.write('\u001b[13u');
	await waitForCondition(() => submitted.length > 0);
	t.deepEqual(submitted, ['/test-help']);
	unmount();
});

test('Enter submits a command once its completion has been selected', async t => {
	const submitted: string[] = [];
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				customCommands={TEST_COMMANDS}
				onSubmit={message => {
					submitted.push(message);
				}}
			/>
		</TestWrapper>,
	);

	stdin.write('/test-h');
	await waitForFrame(lastFrame, /Available commands:/);
	stdin.write('\r');
	await waitForCondition(
		() =>
			(lastFrame() ?? '').includes('/test-help') &&
			!(lastFrame() ?? '').includes('Available commands:'),
	);

	// The completed command still has completions; Enter must submit it rather
	// than select it again.
	stdin.write('\r');
	await waitForCondition(() => submitted.length > 0);
	t.deepEqual(submitted, ['/test-help']);
	unmount();
});

// Shift+Enter used to be appended to the END of the value by UserInput while
// the caret stayed put, so each following word was spliced in at the stale
// offset: `one`, `two`, `three` submitted as `onetwothree\n\n`. The insert
// now happens at the caret, inside TextInput, which owns it.
test('Shift+Enter inserts a line break instead of scrambling the message', async t => {
	// CSI-u encoding, which is what kitty/WezTerm/Ghostty/iTerm2 actually send.
	const SHIFT_ENTER = '\u001b[13;2u';
	let submittedMessage = '';

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				onSubmit={message => {
					submittedMessage = message;
				}}
			/>
		</TestWrapper>,
	);
	t.teardown(unmount);

	// Each key gets its own settle: a word (or the submit) arriving in the same
	// stdin batch as the break before it would be applied to the pre-break
	// value, which is a race in the test, not the behaviour under test.
	stdin.write('one');
	await waitForFrame(lastFrame, /one/);
	stdin.write(SHIFT_ENTER);
	await wait(50);
	stdin.write('two');
	await waitForFrame(lastFrame, /two/);
	stdin.write(SHIFT_ENTER);
	await wait(50);
	stdin.write('three');
	await waitForFrame(lastFrame, /three/);
	await wait(50);
	stdin.write('\r');
	await waitForCondition(() => submittedMessage !== '');

	t.is(submittedMessage, 'one\ntwo\nthree');
});

test('Ctrl+J still inserts a line break in both encodings', async t => {
	// Most terminals send a literal LF for Ctrl+J; under the kitty keyboard
	// protocol it arrives as CSI-u instead, which used to be dropped entirely.
	for (const CTRL_J of ['\n', '\u001b[106;5u']) {
		let submittedMessage = '';

		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput
					forceFocus={true}
					onSubmit={message => {
						submittedMessage = message;
					}}
				/>
			</TestWrapper>,
		);

		stdin.write('one');
		await waitForFrame(lastFrame, /one/);
		stdin.write(CTRL_J);
		await wait(50);
		stdin.write('two');
		await waitForFrame(lastFrame, /two/);
		await wait(50);
		stdin.write('\r');
		await waitForCondition(() => submittedMessage !== '');

		t.is(submittedMessage, 'one\ntwo');
		unmount();
	}
});

// Regression for the cursor-mid-paste bug: a terminal paste used to leave the
// caret at end-of-value regardless of where it started, so any keystroke after
// the paste landed at the end instead of next to the inserted text. The
// post-paste caret position is the bug; ink-testing-library strips inverse
// styling from the frame, so we verify by typing one more character and
// checking where it lands.
test.serial(
	'UserInput parks the caret after the splice when pasting mid-string',
	async t => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		await wait(50);
		stdin.write('abc');
		await waitForFrame(lastFrame, /abc/);

		// Move caret to offset 1 (between 'a' and 'bc').
		stdin.write('\x1B[D');
		stdin.write('\x1B[D');

		pasteEvents.emit('paste', 'XY');
		await waitForFrame(lastFrame, /aXYbc/);

		// One more keystroke lands immediately after the splice, not at the end.
		stdin.write('Z');
		await waitForFrame(lastFrame, /aXYZbc/);

		// Match against the stripped frame: inverse ANSI on the cursor
		// character interleaves with the surrounding text in the raw output,
		// which makes a contiguous /aXYZbc/ regex miss. waitForFrame strips
		// before matching for the same reason.
		t.regex(stripAnsi(lastFrame()!), /aXYZbc/);
		unmount();
	},
);

test.serial(
	'UserInput parks the caret after a multi-line placeholder splice',
	async t => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		await wait(50);
		stdin.write('hello world');
		await waitForFrame(lastFrame, /hello world/);

		// Move caret to offset 5 (between 'hello' and ' world').
		for (let i = 0; i < 6; i++) {
			stdin.write('\x1B[D');
		}

		pasteEvents.emit('paste', 'line1\nline2\nline3');
		await waitForFrame(lastFrame, /\[Paste #\d+: 3 lines\]/);

		// Next keystroke lands immediately after the placeholder, before ' world'.
		stdin.write('!');
		await waitForFrame(lastFrame, /\[Paste #\d+: 3 lines\]! world/);
		t.notRegex(lastFrame()!, /!\[Paste/);
		unmount();
	},
);

// A paste lands out of band, while TextInput still holds the value it last
// rendered. Keys that arrive before the re-render must build on the paste,
// not on that stale value. No awaits between the paste and the keys: that
// gap is the race.
const PASTE = 'line one\nline two\nline three';

test.serial(
	'UserInput keeps a paste placeholder when typing lands immediately after it',
	async t => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		await wait(50);
		pasteEvents.emit('paste', PASTE);
		stdin.write('x');

		await waitForFrame(lastFrame, /\[Paste #\d+: [^\]]+\]x/);
		t.pass();
		unmount();
	},
);

test.serial(
	'UserInput keeps a paste and key order when several keys land immediately after it',
	async t => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		await wait(50);
		pasteEvents.emit('paste', PASTE);
		stdin.write('x');
		stdin.write('y');
		stdin.write('z');

		await waitForFrame(lastFrame, /\[Paste #\d+: [^\]]+\]xyz/);
		t.pass();
		unmount();
	},
);

test.serial(
	'UserInput applies a Backspace that lands immediately after a paste at the post-paste caret',
	async t => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		await wait(50);
		stdin.write('abc');
		await waitForFrame(lastFrame, /abc/);
		pasteEvents.emit('paste', PASTE);
		// The caret is parked after the placeholder, so the Backspace removes
		// it whole - as it would once the paste is shown - and "abc" survives.
		// It must not be swallowed (placeholder left behind) or applied to the
		// pre-paste value.
		stdin.write('\u007F');

		await waitForCondition(() => !(lastFrame() ?? '').includes('[Paste #'));
		await wait(50);
		const frame = stripAnsi(lastFrame()!);
		t.notRegex(frame, /\[Paste #/);
		t.regex(frame, /abc/);
		unmount();
	},
);

test.serial(
	'UserInput puts a key that lands immediately after a mid-string paste right after the splice',
	async t => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		await wait(50);
		stdin.write('abc');
		await waitForFrame(lastFrame, /abc/);
		// Caret to offset 1 (between 'a' and 'bc').
		stdin.write('\x1B[D');
		stdin.write('\x1B[D');
		await wait(50);

		// No await between the paste and the key.
		pasteEvents.emit('paste', 'XY');
		stdin.write('Z');

		await waitForFrame(lastFrame, /aXYZbc/);
		t.regex(stripAnsi(lastFrame()!), /aXYZbc/);
		unmount();
	},
);

test.serial(
	'UserInput submits a paste when Enter lands immediately after it',
	async t => {
		let submittedDisplay: string | undefined;

		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput
					forceFocus={true}
					onSubmit={(_message, display) => {
						submittedDisplay = display;
					}}
				/>
			</TestWrapper>,
		);

		await wait(50);
		pasteEvents.emit('paste', PASTE);
		stdin.write('\r');

		await waitForCondition(() => submittedDisplay !== undefined);
		t.regex(submittedDisplay!, /\[Paste #\d+: [^\]]+\]/);
		t.notRegex(lastFrame()!, /\[Paste #/);
		unmount();
	},
);

// ============================================================================
// Reverse History Search (Ctrl+R / bck-i-search) Tests
// ============================================================================

// Start every history-dependent test from an empty history. This only touches
// the temp config dir set up by test-utils/isolated-config-dir, never the
// developer's real prompt history.
async function resetPromptHistory(): Promise<void> {
	writeFileSync(
		getClosestConfigFile('.nano-coder-history'),
		'---JSON_FORMAT---[]',
		'utf8',
	);
	await promptHistory.loadHistory();
}

test('findReverseMatch finds matches backwards from newest to oldest', t => {
	const history = [
		{displayValue: 'git log', placeholderContent: {}},
		{displayValue: 'npm test', placeholderContent: {}},
		{displayValue: 'git status', placeholderContent: {}},
	];

	// Search from newest (index 2)
	const match1 = findReverseMatch(history, 'git', 2);
	t.truthy(match1);
	t.is(match1?.index, 2);
	t.is(match1?.match.displayValue, 'git status');

	// Search backwards from index 1
	const match2 = findReverseMatch(history, 'git', 1);
	t.truthy(match2);
	t.is(match2?.index, 0);
	t.is(match2?.match.displayValue, 'git log');

	// Search non-matching
	const matchNone = findReverseMatch(history, 'python', 2);
	t.is(matchNone, null);
});

test('findReverseMatch is case-insensitive', t => {
	const history = [
		{displayValue: 'Git Commit -m "feat"', placeholderContent: {}},
	];
	const match = findReverseMatch(history, 'git commit', 0);
	t.truthy(match);
	t.is(match?.match.displayValue, 'Git Commit -m "feat"');
});

test.serial('UserInput enters reverse prompt search on ctrl+r and displays matched prompt', async t => {
	await resetPromptHistory();
	promptHistory.addPrompt('seed alpha prompt');
	promptHistory.addPrompt('seed beta prompt');
	await promptHistory.saveHistory();

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	await wait(50);
	stdin.write('\u0012');
	await waitForFrame(lastFrame, /seed beta prompt/);
	t.regex(lastFrame()!, /\(reverse-i-search\)`/);
	unmount();
});

test.serial('UserInput filters history during reverse search as query is typed', async t => {
	await resetPromptHistory();
	promptHistory.addPrompt('special deploy command');
	promptHistory.addPrompt('common test command');
	await promptHistory.saveHistory();

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	await wait(50);
	stdin.write('\u0012');
	await waitForFrame(lastFrame, /\(reverse-i-search\)`/);

	stdin.write('deploy');
	await waitForFrame(lastFrame, /special deploy command/);
	t.regex(stripAnsi(lastFrame() ?? ''), /\(reverse-i-search\)`deploy':/);
	unmount();
});

test.serial('UserInput cycles older matches on repeated ctrl+r', async t => {
	promptHistory.addPrompt('echo first unique');
	promptHistory.addPrompt('echo second unique');
	promptHistory.addPrompt('echo third unique');
	await promptHistory.saveHistory();

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	await wait(50);
	stdin.write('\u0012');
	await waitForFrame(lastFrame, /\(reverse-i-search\)`/);

	stdin.write('echo');
	await waitForFrame(lastFrame, /echo third unique/);

	// Press Ctrl+R to cycle to older match
	stdin.write('\u0012');
	await waitForFrame(lastFrame, /echo second unique/);

	// Press Ctrl+R again to cycle to oldest match
	stdin.write('\u0012');
	await waitForFrame(lastFrame, /echo first unique/);

	// Press Ctrl+R again - stops at oldest match
	stdin.write('\u0012');
	await wait(50);
	t.regex(lastFrame()!, /echo first unique/);

	unmount();
});

test.serial('UserInput commits matched prompt into input on Enter', async t => {
	promptHistory.addPrompt('confirmed reusable command');
	await promptHistory.saveHistory();

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	await wait(50);
	stdin.write('\u0012');
	await waitForFrame(lastFrame, /\(reverse-i-search\)`/);

	stdin.write('reusable');
	await waitForFrame(lastFrame, /confirmed reusable command/);

	// Press Enter to accept
	stdin.write('\r');
	await wait(50);

	// Search UI should be dismissed and input should contain the accepted prompt
	t.notRegex(lastFrame()!, /\(reverse-i-search\)/);
	t.regex(lastFrame()!, /confirmed reusable command/);
	unmount();
});

test.serial('UserInput cancels reverse search on Escape and restores original draft', async t => {
	await resetPromptHistory();
	promptHistory.addPrompt('history command to ignore');
	await promptHistory.saveHistory();

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	// Type initial draft
	stdin.write('my in-progress draft');
	await waitForFrame(lastFrame, /my in-progress draft/);

	// Open reverse search
	stdin.write('\u0012');
	await waitForFrame(lastFrame, /\(reverse-i-search\)`/);

	// Press Escape to cancel
	stdin.write('\u001b');
	await wait(50);

	// Search UI should be dismissed and draft restored
	t.notRegex(lastFrame()!, /\(reverse-i-search\)/);
	t.regex(lastFrame()!, /my in-progress draft/);
	unmount();
});

// App.tsx routes Ctrl+C to clearDraft (see InteractiveApp).
test.serial('UserInput clearDraft leaves reverse search like Escape, then clears the draft', async t => {
	await resetPromptHistory();
	promptHistory.addPrompt('history command to ignore');
	await promptHistory.saveHistory();

	const composer = React.createRef<ComposerHandle>();
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput ref={composer} forceFocus={true} />
		</TestWrapper>,
	);
	t.teardown(unmount);

	stdin.write('my in-progress draft');
	await waitForFrame(lastFrame, /my in-progress draft/);
	stdin.write('\u0012'); // Ctrl+R
	await waitForFrame(lastFrame, /\(reverse-i-search\)`/);

	t.true(composer.current!.clearDraft());
	await wait(50);
	t.notRegex(lastFrame()!, /\(reverse-i-search\)/);
	t.regex(lastFrame()!, /my in-progress draft/);

	// The next press clears the draft itself; with nothing left it reports false.
	t.true(composer.current!.clearDraft());
	await wait(50);
	t.notRegex(lastFrame()!, /my in-progress draft/);
	t.false(composer.current!.clearDraft());
});

test.serial('Ctrl+D does not exit while the draft holds only an image attachment', async t => {
	const composer = React.createRef<ComposerHandle>();
	let exits = 0;
	// App.tsx's routing, with InteractiveApp's promptIsEmpty reading this composer.
	const AppKeys = () => {
		useInput((input, key) => {
			const chat = {
				handleCtrlC: () => true,
				promptIsEmpty: () => composer.current?.isEmpty() ?? false,
			};
			if (isExitKeyPress(input, key, {exiting: false, subagentAttached: false, chat})) {
				exits++;
			}
		});
		return (
			<UserInput
				ref={composer}
				forceFocus={true}
				restoreSubmittedDraft={{
					id: 1,
					inputState: {displayValue: '', placeholderContent: {}},
					attachments: [{data: 'abc', mediaType: 'image/png'}],
				}}
			/>
		);
	};
	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<AppKeys />
		</TestWrapper>,
	);
	t.teardown(unmount);
	await waitForFrame(lastFrame, /\[image #1/);

	stdin.write('\u0004'); // Ctrl+D
	await wait(50);
	t.is(exits, 0);
	t.regex(lastFrame()!, /\[image #1/);

	stdin.write('\u0018'); // Ctrl+X removes the image, leaving the prompt empty
	await waitForCondition(() => !/\[image #1/.test(lastFrame() ?? ''));
	stdin.write('\u0004');
	await wait(50);
	t.is(exits, 1);
});

test.serial('UserInput shows failed reverse search and handles backspace in search mode', async t => {
	await resetPromptHistory();
	promptHistory.addPrompt('unique testing match');
	await promptHistory.saveHistory();

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	await wait(50);
	stdin.write('\u0012');
	await waitForFrame(lastFrame, /\(reverse-i-search\)`/);

	// Type non-matching character
	stdin.write('z');
	await waitForFrame(lastFrame, /failed reverse-i-search/);
	t.regex(
		stripAnsi(lastFrame() ?? ''),
		/\(failed reverse-i-search\)`z':/,
	);

	// Backspace to remove non-matching character, restoring empty query
	stdin.write('\u0008');
	await waitForCondition(() => /`':/.test(stripAnsi(lastFrame() ?? '')));

	// Type matching query
	stdin.write('testing');
	await waitForCondition(() =>
		/`testing':/.test(stripAnsi(lastFrame() ?? '')),
	);
	t.regex(lastFrame()!, /unique testing match/);
	unmount();
});


test.serial('UserInput types ? into the reverse-search query instead of opening the shortcuts overlay', async t => {
	await resetPromptHistory();
	promptHistory.addPrompt('why does this fail?');
	await promptHistory.saveHistory();

	const {stdin, lastFrame, unmount} = render(
		<TestWrapper>
			<UserInput forceFocus={true} />
		</TestWrapper>,
	);

	await wait(50);
	stdin.write('\u0012');
	await waitForFrame(lastFrame, /\(reverse-i-search\)`/);

	// The prompt is empty here, which is exactly when a bare ? opens the overlay.
	stdin.write('?');
	// The empty query already shows the newest entry, so wait for the query
	// itself to gain the ? rather than for the match text.
	await waitForCondition(() =>
		/\(reverse-i-search\)`\?':/.test(stripAnsi(lastFrame() ?? '')),
	);

	const frame = stripAnsi(lastFrame() ?? '');
	t.regex(frame, /why does this fail\?/);
	t.notRegex(frame, /Keyboard Shortcuts/);
	unmount();
});

// The overlay only shows as many shortcuts as the terminal height allows, so
// these legend checks render tall enough to see every entry.
test.serial('UserInput lists Ctrl+N for reasoning and Ctrl+R for history search in the shortcuts overlay', async t => {
	await withTerminalRows(60, async () => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		await wait(50);
		stdin.write('?');
		await waitForFrame(lastFrame, /Keyboard Shortcuts/);

		const frame = stripAnsi(lastFrame() ?? '');
		t.regex(frame, /Ctrl\+N — Toggle reasoning traces/);
		t.regex(frame, /Ctrl\+R — Reverse search prompt history/);
		unmount();
	});
});

test.serial('UserInput lists Ctrl+G voice push-to-talk in the shortcuts overlay', async t => {
	await withTerminalRows(60, async () => {
		const {stdin, lastFrame, unmount} = render(
			<TestWrapper>
				<UserInput forceFocus={true} />
			</TestWrapper>,
		);

		await wait(50);
		stdin.write('?');
		await waitForFrame(lastFrame, /Keyboard Shortcuts/);

		const frame = stripAnsi(lastFrame() ?? '');
		t.regex(frame, /Ctrl\+G — Voice push-to-talk \(when \/voice is on\)/);
		unmount();
	});
});

test('findReverseMatch skips malformed history entries instead of throwing', t => {
	const history = [
		{displayValue: 'git log', placeholderContent: {}},
		null,
		'bare string',
		{placeholderContent: {}},
	] as unknown as Parameters<typeof findReverseMatch>[0];

	t.notThrows(() => findReverseMatch(history, 'git', history.length - 1));
	t.is(findReverseMatch(history, 'git', history.length - 1)?.index, 0);
});

test('UserInput leaves Ctrl+G alone so voice push-to-talk keeps working', async t => {
	let toggles = 0;
	const {stdin, unmount} = render(
		<TestWrapper>
			<UserInput
				forceFocus={true}
				onToggleReasoningExpanded={() => toggles++}
			/>
		</TestWrapper>,
	);

	stdin.write('\u0007');
	await wait(100);

	t.is(toggles, 0);
	unmount();
});

// --- The `?` legend covers every bound key ---

// Ctrl+<letter> bindings handled by the composer and the app around it. A new
// `key.ctrl && input === 'x'` check, or a `ctrl('x')` binding in the
// composer keymap, without a legend row fails here.
const LEGEND_SOURCES = [
	'./user-input.tsx',
	'./composer/keymap.ts',
	'../app/App.tsx',
	'../app/sections/interactive-app.tsx',
];

test('every Ctrl binding in the composer and app is in the ? legend', t => {
	const legend = KEYBOARD_SHORTCUTS.map(([keybind]) => keybind).join(' ');
	const bound = new Set<string>();
	for (const file of LEGEND_SOURCES) {
		const code = readFileSync(new URL(file, import.meta.url), 'utf8');
		for (const [, direct, viaKeymap] of code.matchAll(
			/key\.ctrl && (?:inputChar|input) === '([a-z])'|\bctrl\('([a-z])'\)/g,
		)) {
			bound.add((direct ?? viaKeymap)!);
		}
	}

	t.true(bound.size >= 10, `only found ${bound.size} bindings`);
	for (const letter of bound) {
		t.true(
			legend.includes(`Ctrl+${letter.toUpperCase()}`),
			`Ctrl+${letter.toUpperCase()} is bound but missing from KEYBOARD_SHORTCUTS`,
		);
	}
});

test('the composer dispatches its Ctrl bindings through the keymap', t => {
	// A raw check in user-input.tsx would bypass COMPOSER_BINDINGS, which is
	// what generates the legend and its coverage checks.
	const code = readFileSync(new URL('./user-input.tsx', import.meta.url), 'utf8');
	t.notRegex(code, /key\.ctrl && inputChar === '[a-z]'/);
});

test('the ? legend lists the non-Ctrl bindings users asked about', t => {
	const legend = KEYBOARD_SHORTCUTS.map(row => row.join(' ')).join('\n');
	t.regex(legend, /PgUp \/ PgDn/);
	t.regex(legend, /wheel/);
	t.regex(legend, /queued message/);
	t.regex(legend, /Delete/);
	t.regex(legend, /Esc.*back to your prompt/);
});

// Files that show a key hint on screen. Each must write keys the way the
// legend does (`Ctrl+X`), not as `ctrl-x` or `Ctrl-x`.
const KEY_HINT_SOURCES = [
	'./status-bar.tsx',
	'./user-input.tsx',
	'./composer/attachment-pills.tsx',
	'./composer/command-completion-list.tsx',
	'./composer/file-mention-list.tsx',
	'./composer/reverse-search-prompt.tsx',
	'./composer/shortcuts-overlay.tsx',
];

test('the ? legend and on-screen hints write keys as Ctrl+X, never Ctrl-x', t => {
	for (const [keybind] of KEYBOARD_SHORTCUTS) {
		t.notRegex(keybind, /Ctrl-/i);
	}
	for (const file of KEY_HINT_SOURCES) {
		const code = readFileSync(new URL(file, import.meta.url), 'utf8');
		t.notRegex(code, /ctrl-[a-z]/i, `${file} writes a key as ctrl-x`);
	}
});

test('every ? legend row has a unique key', t => {
	const keys = KEYBOARD_SHORTCUTS.map(([keybind]) => keybind);
	t.is(new Set(keys).size, keys.length);
});
