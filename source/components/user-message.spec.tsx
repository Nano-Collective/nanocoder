import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import stripAnsi from 'strip-ansi';
import {themes} from '../config/themes';
import {ThemeContext} from '../hooks/useTheme';
import AssistantMessage from './assistant-message';
import UserMessage from './user-message';

console.log(`\nuser-message.spec.tsx – ${React.version}`);

// Mock ThemeProvider for testing
const MockThemeProvider = ({children}: {children: React.ReactNode}) => {
	const mockTheme = {
		currentTheme: 'tokyo-night' as const,
		colors: themes['tokyo-night'].colors,
		setCurrentTheme: () => {},
	};

	return (
		<ThemeContext.Provider value={mockTheme}>{children}</ThemeContext.Provider>
	);
};

// ============================================================================
// Component Rendering Tests
// ============================================================================

test('UserMessage renders with basic message', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Hello world" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /You:/);
	t.regex(output!, /Hello world/);
});

test('UserMessage renders without file placeholders', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="This is a normal message" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /This is a normal message/);
});

test('UserMessage renders with file placeholder', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Check [@src/app.tsx] for details" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@src\/app\.tsx\]/);
	t.regex(output!, /Check/);
	t.regex(output!, /for details/);
});

test('UserMessage renders with file placeholder with line range', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Look at [@file.ts:10-20] please" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@file\.ts:10-20\]/);
});

test('UserMessage renders with file placeholder with single line', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Check [@utils.ts:42] specifically" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@utils\.ts:42\]/);
});

test('UserMessage renders with multiple file placeholders', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Compare [@src/app.tsx] with [@src/index.tsx]" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@src\/app\.tsx\]/);
	t.regex(output!, /\[@src\/index\.tsx\]/);
	t.regex(output!, /Compare/);
	t.regex(output!, /with/);
});

test('UserMessage renders multi-line message', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Line 1\nLine 2\nLine 3" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Line 1/);
	t.regex(output!, /Line 2/);
	t.regex(output!, /Line 3/);
});

test('UserMessage renders multi-line message with file placeholders', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Check these files:\n[@src/app.tsx]\n[@src/utils.ts]" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Check these files:/);
	t.regex(output!, /\[@src\/app\.tsx\]/);
	t.regex(output!, /\[@src\/utils\.ts\]/);
});

test('UserMessage renders file placeholder at start of message', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="[@package.json] shows dependencies" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@package\.json\]/);
});

test('UserMessage renders file placeholder at end of message', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Check the config in [@tsconfig.json]" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@tsconfig\.json\]/);
});

test('UserMessage renders with empty message', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /You:/);
});

test('UserMessage handles file placeholder with special characters in path', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Check [@src/my-file.spec.ts:100-200]" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@src\/my-file\.spec\.ts:100-200\]/);
});

test('UserMessage handles multiple placeholders on same line', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Compare [@a.ts] and [@b.ts] and [@c.ts]" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@a\.ts\]/);
	t.regex(output!, /\[@b\.ts\]/);
	t.regex(output!, /\[@c\.ts\]/);
});

test('UserMessage does not render @ symbols that are not placeholders', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Email me at user@example.com" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /user@example\.com/);
	// Should NOT have placeholder styling since it's not in [@...] format
});

test('UserMessage renders paragraphs with spacing', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="First paragraph\n\nSecond paragraph\n\nThird paragraph" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /First paragraph/);
	t.regex(output!, /Second paragraph/);
	t.regex(output!, /Third paragraph/);
});

test('UserMessage renders without crashing', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Test" />
		</MockThemeProvider>,
	);

	t.truthy(lastFrame());
});

// ============================================================================
// VS Code Context Stripping Tests
// ============================================================================

test('UserMessage strips VS Code context markers from display', t => {
	const message = `What does this do?

[@App.tsx (lines 149-155)]<!--vscode-context-->
\`\`\`
const vscodeServer = useVSCodeServer({
    enabled: vscodeMode,
});
\`\`\`<!--/vscode-context-->`;

	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	// Should show the question and placeholder
	t.regex(output!, /What does this do/);
	t.regex(output!, /\[@App\.tsx \(lines 149-155\)\]/);
	// Should NOT show the context markers or code block
	t.false(output!.includes('<!--vscode-context-->'));
	t.false(output!.includes('<!--/vscode-context-->'));
	t.false(output!.includes('useVSCodeServer'));
});

test('UserMessage strips VS Code context but preserves placeholder tag', t => {
	const message = `Explain this

[@utils.ts (lines 10-20)]<!--vscode-context-->
\`\`\`
function helper() {}
\`\`\`<!--/vscode-context-->`;

	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@utils\.ts \(lines 10-20\)\]/);
	t.false(output!.includes('function helper'));
});

test('UserMessage strips VS Code file-metadata context block from display', t => {
	const message = `yes

[@settings-selector.tsx]<!--vscode-context-->
File: source/app/components/settings-selector.tsx<!--/vscode-context-->`;

	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@settings-selector\.tsx\]/);
	t.false(output!.includes('<!--vscode-context-->'));
	t.false(output!.includes('File: source/app/components'));
});

test('UserMessage handles message without VS Code context normally', t => {
	const message = 'Regular message without VS Code context';

	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Regular message without VS Code context/);
});

test('UserMessage displays approximate token count', t => {
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message="Hello world" />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /~\d+ tokens/);
});

test('UserMessage renders nothing under NonInteractiveRenderContext', async t => {
	const {NonInteractiveRenderContext} = await import(
		'../hooks/useNonInteractiveRender'
	);
	const {lastFrame} = render(
		<MockThemeProvider>
			<NonInteractiveRenderContext.Provider value={true}>
				<UserMessage message="this prompt should not be echoed" />
			</NonInteractiveRenderContext.Provider>
		</MockThemeProvider>,
	);

	const output = lastFrame();
	// Nothing visible — the user already knows what they typed.
	t.is((output ?? '').trim(), '');
});

test('UserMessage handles multiple VS Code context blocks', t => {
	const message = `Compare these:

[@file1.ts (lines 1-5)]<!--vscode-context-->
\`\`\`
code1
\`\`\`<!--/vscode-context-->

[@file2.ts (lines 10-15)]<!--vscode-context-->
\`\`\`
code2
\`\`\`<!--/vscode-context-->`;

	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /\[@file1\.ts \(lines 1-5\)\]/);
	t.regex(output!, /\[@file2\.ts \(lines 10-15\)\]/);
	t.false(output!.includes('code1'));
	t.false(output!.includes('code2'));
});
// ============================================================================
// Long message collapse tests
// ============================================================================

test('UserMessage does not collapse a message at 40 words', t => {
	const message = Array.from({length: 40}, (_, index) => `word${index + 1}`).join(
		' ',
	);
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);
	const output = lastFrame() ?? '';

	t.true(output.includes('word40'));
	t.false(output.includes('Full prompt: ↑ history'));
	t.false(output.includes('...'));
});

test('UserMessage collapses a message over 40 words and points to history', t => {
	const message = Array.from({length: 41}, (_, index) => `word${index + 1}`).join(
		' ',
	);
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);
	const output = lastFrame() ?? '';

	t.true(output.includes('word40'));
	t.false(output.includes('word41'));
	t.true(output.includes('Full prompt: ↑ history'));
});

test('UserMessage does not collapse a message at 300 characters', t => {
	const message = `hello ${'a'.repeat(294)}`;
	t.is(message.length, 300);
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);

	t.false((lastFrame() ?? '').includes('Full prompt: ↑ history'));
});

test('UserMessage collapses a message over 300 characters', t => {
	const message = `hello ${'a'.repeat(301)}`;
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);
	const output = lastFrame() ?? '';

	t.true(output.includes('...'));
	t.true(output.includes('Full prompt: ↑ history'));
	t.false(output.includes(message));
});

test('UserMessage enforces the character limit for long words', t => {
	const message = Array.from(
		{length: 41},
		(_, index) => `word${String(index + 1).padStart(2, '0')}-${'x'.repeat(12)}`,
	).join(' ');
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);
	const output = lastFrame() ?? '';

	t.true(output.includes('word01-'));
	// The first 40 words exceed 300 characters, so the character cap must
	// truncate before word20 rather than merely hiding word41.
	t.false(output.includes('word20-'));
	t.false(output.includes('word41-'));
	t.true(output.includes('...'));
});

test('UserMessage collapses long unbroken strings', t => {
	const message = `hello ${'s'.repeat(500)}`;
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);
	const output = lastFrame() ?? '';

	t.true(output.includes('...'));
	t.false(output.includes(message));
});

test('UserMessage ignores inline VS Code context when deciding to collapse', t => {
	const message = `hello world\n\n[@App.tsx]<!--vscode-context-->\n\`\`\`\n${'x'.repeat(500)}\n\`\`\`<!--/vscode-context-->`;
	const {lastFrame} = render(
		<MockThemeProvider>
			<UserMessage message={message} />
		</MockThemeProvider>,
	);
	const output = lastFrame() ?? '';

	t.true(output.includes('hello world'));
	t.false(output.includes('Full prompt: ↑ history'));
	t.false(output.includes('x'.repeat(100)));
});
test('UserMessage shows a compaction summary as one line', t => {
	for (const message of [
		'<conversation-summary>\n## Context\nSECRETDETAIL\n</conversation-summary>\n\n(The above is an automated summary of earlier conversation. Continue from the most recent message.)',
		'<external_content source="compaction">\nSECRETDETAIL\n</external_content>\n\n(The above is an automated summary.)',
	]) {
		const {lastFrame} = render(
			<MockThemeProvider>
				<UserMessage message={message} />
			</MockThemeProvider>,
		);
		const output = lastFrame()!;
		t.regex(output, /Earlier conversation compacted into a summary/);
		t.notRegex(output, /You:|<|SECRETDETAIL/);
		t.is(output.trim().split('\n').length, 1);
	}
});

test('UserMessage and AssistantMessage share one layout', t => {
	const linesOf = (element: React.ReactElement) =>
		stripAnsi(render(<MockThemeProvider>{element}</MockThemeProvider>).lastFrame()!)
			.trim()
			.split('\n')
			.map(line => line.trimEnd());

	t.deepEqual(linesOf(<UserMessage message={'Hello\n\nworld'} />), [
		'You:',
		'',
		'┃ Hello',
		'┃',
		'┃ world',
		'',
		'~3 tokens',
	]);
	t.deepEqual(linesOf(<AssistantMessage message="Hi" model="m" />), [
		'm:',
		'',
		'┃ Hi',
		'',
		'~1 tokens',
	]);
});
