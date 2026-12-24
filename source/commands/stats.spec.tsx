import test from 'ava';
import React from 'react';
import stripAnsi from 'strip-ansi';
import {StatsDisplay} from '@/components/stats/stats-display';
import {lazyCommands} from '@/commands/lazy-registry';
import {
	createStatsDisplayElement,
	parseStatsRangeArg,
	statsCommand,
} from '@/commands/stats';
import {
	applyPromptIncrement,
	applySessionIncrement,
	applyTokenIncrement,
	createEmptyLedger,
} from '@/stats/storage';
import {makePairKey} from '@/stats/types';
import {renderWithTheme} from '@/test-utils/render-with-theme';

console.log('\nstats.spec.tsx');

test('lazy registry includes stats command', t => {
	const entry = lazyCommands.find(c => c.name === 'stats');
	t.truthy(entry);
	t.regex(entry!.description.toLowerCase(), /lifetime|stats|tokens/);
});

test('statsCommand exports expected name and description', t => {
	t.is(statsCommand.name, 'stats');
	t.truthy(statsCommand.description);
	t.is(typeof statsCommand.run, 'function');
});

test('parseStatsRangeArg normalizes aliases', t => {
	t.is(parseStatsRangeArg([]), '7d');
	t.is(parseStatsRangeArg(['today']), 'today');
	t.is(parseStatsRangeArg(['TODAY']), 'today');
	t.is(parseStatsRangeArg(['3m']), '3m');
	t.is(parseStatsRangeArg(['90d']), '3m');
	t.is(parseStatsRangeArg(['all']), 'all-time');
	t.is(parseStatsRangeArg(['all-time']), 'all-time');
	t.is(parseStatsRangeArg(['unknown']), '7d');
});

test('createStatsDisplayElement returns a React element', t => {
	const element = createStatsDisplayElement({
		args: ['all-time'],
		interactive: false,
	});
	t.true(React.isValidElement(element));
});

test('StatsDisplay renders range tabs, chart, and top providers', t => {
	const ledger = createEmptyLedger(new Date(2026, 2, 1).getTime());
	applySessionIncrement(ledger, '2026-08-25');
	applyPromptIncrement(ledger, 'OpenRouter', 'gpt-5', '2026-08-25');
	applyTokenIncrement(ledger, 'OpenRouter', 'gpt-5', 550, 0.1, '2026-08-25');
	applyTokenIncrement(
		ledger,
		'OpenRouter',
		'claude-sonnet',
		300,
		0.05,
		'2026-08-25',
	);
	applyTokenIncrement(
		ledger,
		'OpenRouter',
		'deepseek-r1',
		150,
		0.02,
		'2026-08-25',
	);

	const {lastFrame} = renderWithTheme(
		<StatsDisplay
			ledger={ledger}
			initialRange="all-time"
			interactive={false}
			now={new Date(2026, 7, 25)}
		/>,
	);

	const frame = stripAnsi(lastFrame() ?? '');
	t.regex(frame, /Stats/);
	t.regex(frame, /\[all-time\]/);
	t.regex(frame, /Cumulative tokens \(all-time\)/);
	t.regex(frame, /Top providers/);
	t.regex(frame, /OpenRouter/);
	t.regex(frame, /gpt-5/);
	t.regex(frame, /Sessions/);
	t.regex(frame, /Prompts/);
	t.regex(frame, /Tokens/);
	t.regex(frame, /claude-sonnet/);
	t.regex(frame, /deepseek-r1/);
	t.true(ledger.daily[0]?.byPair[makePairKey('OpenRouter', 'gpt-5')] != null);
});

test('StatsDisplay changes range with arrow keys and closes on Escape', async t => {
	const ledger = createEmptyLedger(Date.now());
	const {lastFrame, stdin, unmount} = renderWithTheme(
		<StatsDisplay ledger={ledger} initialRange="7d" interactive />,
	);

	// A keypress reaches Ink through stdin, so the re-render lands on a later
	// tick that a fixed sleep cannot bound - on a loaded CI runner the second
	// arrow press was still unrendered after 20ms. Poll for the frame instead.
	const waitFor = async (condition: () => boolean, timeoutMs = 5000) => {
		const startedAt = Date.now();
		while (Date.now() - startedAt < timeoutMs) {
			if (condition()) return;
			await new Promise(resolve => setTimeout(resolve, 20));
		}
		throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
	};
	const frameMatches = (pattern: RegExp) => () =>
		pattern.test(stripAnsi(lastFrame() ?? ''));

	await new Promise(resolve => setTimeout(resolve, 100)); // Allow Ink to attach input listener
	stdin.write('\u001B[C');
	await waitFor(frameMatches(/\[3m\]/));
	t.regex(stripAnsi(lastFrame() ?? ''), /\[3m\]/);

	// Two presses in one tick step from the range React holds, advancing two
	// tabs: 3m -> all-time -> today.
	stdin.write('\u001B[C');
	stdin.write('\u001B[C');
	await waitFor(frameMatches(/\[today\]/));
	t.regex(stripAnsi(lastFrame() ?? ''), /\[today\]/);

	// Left wraps from today back to all-time; right wraps back to today.
	stdin.write('\u001B[D');
	await waitFor(frameMatches(/\[all-time\]/));
	t.regex(stripAnsi(lastFrame() ?? ''), /\[all-time\]/);

	stdin.write('\u001B[C');
	await waitFor(frameMatches(/\[today\]/));
	t.regex(stripAnsi(lastFrame() ?? ''), /\[today\]/);

	let closed = 0;
	unmount();
	const nextTest = renderWithTheme(
		<StatsDisplay
			ledger={ledger}
			initialRange="7d"
			interactive
			onClose={() => {
				closed++;
			}}
		/>,
	);
	await new Promise(resolve => setTimeout(resolve, 100)); // Allow Ink to attach input listener
	nextTest.stdin.write('\u001B');
	await waitFor(() => closed === 1);
	t.is(closed, 1);
});

test('StatsDisplay empty state', t => {
	const ledger = createEmptyLedger(Date.now());
	const {lastFrame} = renderWithTheme(
		<StatsDisplay ledger={ledger} initialRange="7d" interactive={false} />,
	);
	const frame = stripAnsi(lastFrame() ?? '');
	t.regex(frame, /No activity/i);
});

test("StatsDisplay today shows only today's local usage with no cumulative chart", t => {
	const ledger = createEmptyLedger(new Date(2026, 7, 24).getTime());
	applySessionIncrement(ledger, '2026-08-24');
	applyPromptIncrement(ledger, 'OpenRouter', 'yesterday-model', '2026-08-24');
	applyTokenIncrement(
		ledger,
		'OpenRouter',
		'yesterday-model',
		900,
		0.9,
		'2026-08-24',
	);
	applySessionIncrement(ledger, '2026-08-25');
	applyPromptIncrement(ledger, 'Ollama', 'qwen3', '2026-08-25');
	applyPromptIncrement(ledger, 'OpenRouter', 'gpt-5', '2026-08-25');
	applyTokenIncrement(ledger, 'Ollama', 'qwen3', 250, 0, '2026-08-25');
	applyTokenIncrement(ledger, 'OpenRouter', 'gpt-5', 150, 0.05, '2026-08-25');

	const {lastFrame} = renderWithTheme(
		<StatsDisplay
			ledger={ledger}
			initialRange="today"
			interactive={false}
			now={new Date(2026, 7, 25)}
		/>,
	);

	const frame = stripAnsi(lastFrame() ?? '');
	t.regex(frame, /\[today\]/);
	t.regex(frame, /Sessions\s+1/);
	t.regex(frame, /Prompts\s+2/);
	t.regex(frame, /Tokens\s+400/);
	t.regex(frame, /Top providers/);
	t.regex(frame, /Ollama/);
	t.regex(frame, /qwen3/);
	t.regex(frame, /gpt-5/);
	t.notRegex(frame, /yesterday-model/);
	t.notRegex(frame, /Cumulative tokens/);
});

test('StatsDisplay today shows the empty state on a quiet local day', t => {
	const ledger = createEmptyLedger(new Date(2026, 7, 24).getTime());
	applyTokenIncrement(
		ledger,
		'OpenRouter',
		'gpt-5',
		900,
		0.1,
		'2026-08-24',
	);

	const {lastFrame} = renderWithTheme(
		<StatsDisplay
			ledger={ledger}
			initialRange="today"
			interactive={false}
			now={new Date(2026, 7, 25)}
		/>,
	);

	const frame = stripAnsi(lastFrame() ?? '');
	t.regex(frame, /\[today\]/);
	t.regex(frame, /No activity/i);
	t.notRegex(frame, /Cumulative tokens/);
	t.notRegex(frame, /gpt-5/);
});
