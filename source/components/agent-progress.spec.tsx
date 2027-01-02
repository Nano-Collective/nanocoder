import test from 'ava';
import React from 'react';
import stripAnsi from 'strip-ansi';
import {renderWithTheme} from '../test-utils/render-with-theme.js';
import AgentProgress from './agent-progress.js';

test('AgentProgress renders a string description', t => {
	const {lastFrame} = renderWithTheme(
		React.createElement(AgentProgress, {
			subagentName: 'explorer',
			description: 'investigate the auth flow',
		}),
	);
	const output = stripAnsi(lastFrame()!);
	t.regex(output, /investigate the auth flow/);
	t.regex(output, /⚒ Explorer/);
});

// Regression: a weak model can emit the agent tool's `description` arg as a
// non-string (e.g. a nested object). That must not crash the renderer — it
// previously surfaced as "Objects are not valid as a React child (found:
// object with keys {description})" and took down the whole TUI.
test('AgentProgress does not crash when description is a non-string object', t => {
	t.notThrows(() => {
		const {lastFrame} = renderWithTheme(
			React.createElement(AgentProgress, {
				subagentName: 'explorer',
				description: {description: 'nested'} as unknown as string,
			}),
		);
		lastFrame();
	});
});

test('AgentProgress does not crash when description is undefined', t => {
	t.notThrows(() => {
		const {lastFrame} = renderWithTheme(
			React.createElement(AgentProgress, {
				subagentName: 'explorer',
				description: undefined as unknown as string,
			}),
		);
		lastFrame();
	});
});

test('AgentProgress sums up a finished run in readable lines', t => {
	const {lastFrame} = renderWithTheme(
		React.createElement(AgentProgress, {
			subagentName: 'code-reviewer',
			description: 'Review the diff',
			completedState: {
				toolCallCount: 7,
				tokenCount: 37_653,
				success: true,
				toolHistory: [
					'git_diff',
					'read_file',
					'read_file',
					'search_file_contents',
					'read_file',
				],
			},
		}),
	);
	const lines = stripAnsi(lastFrame()!)
		.split('\n')
		.map(line => line.trimEnd())
		.filter(Boolean);
	t.deepEqual(lines, [
		'⚒ Code reviewer · Review the diff',
		'  ✓ Done · 7 tool calls · ~37.7k tokens',
		'  ↳ 1 earlier',
		'  ↳ Read 2 files',
		'  ↳ Searched for 1 pattern',
		'  ↳ Read 1 file',
	]);
});
