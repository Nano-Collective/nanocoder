import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import stripAnsi from 'strip-ansi';
import {themes} from '../config/themes';
import {ThemeContext} from '../hooks/useTheme';
import {TitleShapeContext} from '../hooks/useTitleShape';
import {UIStateProvider} from '../hooks/useUIState';
import {
	cleanupSubagentSession,
	initSubagentSession,
} from '../services/subagent-session-store';
import {SubagentView} from './subagent-view';

const themeValue = {
	currentTheme: 'tokyo-night' as const,
	colors: themes['tokyo-night'].colors,
	setCurrentTheme: () => {},
};

const titleShapeValue = {
	currentTitleShape: 'pill' as const,
	setCurrentTitleShape: () => {},
	commitTitleShape: () => {},
};

const wrap = (element: React.ReactElement) => (
	<TitleShapeContext.Provider value={titleShapeValue}>
		<ThemeContext.Provider value={themeValue}>
			<UIStateProvider>{element}</UIStateProvider>
		</ThemeContext.Provider>
	</TitleShapeContext.Provider>
);

const tick = () => new Promise(resolve => setTimeout(resolve, 10));

const allOutput = (frames: string[]) => stripAnsi(frames.join('\n'));

test.afterEach(() => {
	cleanupSubagentSession('agent-a');
	cleanupSubagentSession('agent-b');
});

test.serial('renders the attached agent transcript and header', async t => {
	initSubagentSession('agent-a', 'explorer', [
		{role: 'system', content: 'system prompt'},
		{role: 'user', content: 'find the auth flow'},
	]);

	const {frames, lastFrame, unmount} = render(
		wrap(
			<SubagentView
				agentId="agent-a"
				onDetach={() => {}}
				reasoningExpanded={false}
			/>,
		),
	);
	await tick();

	t.regex(stripAnsi(lastFrame() ?? ''), /Explorer/);
	t.regex(allOutput(frames), /find the auth flow/);
	unmount();
});

// Regression: the transcript renders through <Static>, which only ever
// appends past its internal item index. Without remounting it per agent
// (clearKey), cycling from a longer session to another agent printed
// nothing — Ctrl+S appeared to not cycle between parallel subagents.
test.serial(
	'cycling to another agent renders that agent transcript',
	async t => {
		initSubagentSession('agent-a', 'explorer', [
			{role: 'system', content: 'system prompt'},
			{role: 'user', content: 'agent A task one'},
			{role: 'assistant', content: 'agent A reply one'},
			{role: 'assistant', content: 'agent A reply two'},
		]);
		initSubagentSession('agent-b', 'reviewer', [
			{role: 'system', content: 'system prompt'},
			{role: 'user', content: 'agent B task'},
		]);

		const {frames, lastFrame, rerender, unmount} = render(
			wrap(
				<SubagentView
					agentId="agent-a"
					onDetach={() => {}}
					reasoningExpanded={false}
				/>,
			),
		);
		await tick();
		t.regex(allOutput(frames), /agent A task one/);
		t.notRegex(allOutput(frames), /agent B task/);

		rerender(
			wrap(
				<SubagentView
					agentId="agent-b"
					onDetach={() => {}}
					reasoningExpanded={false}
				/>,
			),
		);
		await tick();

		t.regex(stripAnsi(lastFrame() ?? ''), /Reviewer/);
		t.regex(allOutput(frames), /agent B task/);
		unmount();
	},
);

test.serial('detaches when the session no longer exists', async t => {
	let detached = false;

	const {unmount} = render(
		wrap(
			<SubagentView
				agentId="agent-gone"
				onDetach={() => {
					detached = true;
				}}
				reasoningExpanded={false}
			/>,
		),
	);
	await tick();

	t.true(detached);
	unmount();
});

// App.tsx leaves Ctrl+C to this view while it is open.
test.serial('Ctrl+C cancels the turn and detaches; Esc only detaches', async t => {
	initSubagentSession('agent-a', 'explorer', [
		{role: 'user', content: 'find the auth flow'},
	]);
	const calls: string[] = [];
	const {stdin, unmount} = render(
		wrap(
			<SubagentView
				agentId="agent-a"
				onDetach={() => calls.push('detach')}
				onCancel={() => calls.push('cancel')}
				reasoningExpanded={false}
			/>,
		),
	);
	t.teardown(unmount);
	await tick();

	stdin.write('\u001B'); // Esc
	await new Promise(resolve => setTimeout(resolve, 50));
	t.deepEqual(calls, ['detach']);

	stdin.write('\u0003'); // Ctrl+C
	await tick();
	t.deepEqual(calls, ['detach', 'cancel', 'detach']);
});

// The transcript used to print the first 100 characters of every result, so a
// file read filled the screen with pieces of code.
test.serial('each tool call is one line naming what it did, not its output', async t => {
	const call = (id: string, name: string, args: Record<string, unknown>) => ({
		id,
		function: {name, arguments: args},
	});
	initSubagentSession('agent-a', 'code-explorer', [
		{role: 'user', content: 'map the engine'},
		{
			role: 'assistant',
			content: 'Reading.',
			tool_calls: [
				call('1', 'read_file', {path: 'src/engine.ts'}),
				call('2', 'search_file_contents', {query: 'run\nTurn', path: 'src'}),
				call('3', 'execute_bash', {command: 'npm test'}),
				call('4', 'read_file', {path: 'gone.ts'}),
			],
		},
		{role: 'tool', tool_call_id: '1', name: 'read_file', content: 'import a;\nimport b;'},
		{role: 'tool', tool_call_id: '2', name: 'search_file_contents', content: 'Found 5 matches'},
		{role: 'tool', tool_call_id: '3', name: 'execute_bash', content: 'EXIT_CODE: 1\nboom'},
		{role: 'tool', tool_call_id: '4', name: 'read_file', content: 'Error: no such file'},
	]);

	const {frames, unmount} = render(
		wrap(
			<SubagentView
				agentId="agent-a"
				onDetach={() => {}}
				reasoningExpanded={false}
			/>,
		),
	);
	await tick();

	const output = allOutput(frames);
	t.regex(output, /^\s*Task:$/m);
	t.regex(output, /^\s*Code explorer:$/m);
	t.regex(output, /⚒ Read src\/engine\.ts\s*$/m);
	t.regex(output, /⚒ Searched for "run Turn" in src\s*$/m);
	t.regex(output, /⚒ Ran npm test \(failed\)/);
	t.regex(output, /⚒ Read gone\.ts \(failed\)/);
	t.notRegex(output, /import a|Found 5|boom/);
	unmount();
});
