import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import {themes} from '../config/themes';
import {ThemeContext} from '../hooks/useTheme';
import {setGlobalQuestionHandler} from './runtime/question-queue';
import {
	getToolJsonSchema,
	validateArgsAgainstSchema,
} from './runtime/schema-validate';
import {askQuestionTool} from './ask-question';

console.log(`\nask-question.spec.tsx – ${React.version}`);

// ============================================================================
// Test Helpers
// ============================================================================

function TestThemeProvider({children}: {children: React.ReactNode}) {
	const themeContextValue = {
		currentTheme: 'tokyo-night' as const,
		colors: themes['tokyo-night'].colors,
		setCurrentTheme: () => {},
	};

	return (
		<ThemeContext.Provider value={themeContextValue}>
			{children}
		</ThemeContext.Provider>
	);
}

// ============================================================================
// Tests for Tool Configuration
// ============================================================================

test('ask_user tool has correct name', t => {
	t.is(askQuestionTool.name, 'ask_user');
});

test('ask_user tool does not require approval', t => {
	t.is(askQuestionTool.approval, false);
});

test('ask_user tool has execute function', t => {
	t.is(typeof askQuestionTool.tool.execute, 'function');
});

test('ask_user tool has formatter function', t => {
	t.is(typeof askQuestionTool.formatter, 'function');
});

// ============================================================================
// Tests for Schema Validation
// ============================================================================

// Regression: the withValidation wrapper type-checks args against the tool's
// schema BEFORE the handler runs. With options declared as string[], MiniMax M3
// (which emits {label, value} objects) failed validation and never reached the
// handler's toOptionString coercion — looping forever on "expected string,
// received object". The schema must accept object-shaped options too.
test('ask_user schema accepts object-shaped options without validation errors', t => {
	const schema = getToolJsonSchema(askQuestionTool.tool);
	t.truthy(schema);

	const errors = validateArgsAgainstSchema(
		{
			question: 'Which cards?',
			options: [
				{value: 'quicklinks_only', label: 'Just the quick-link cards'},
				{value: 'all_cards_blue', label: 'All cards'},
			],
		},
		schema,
	);

	t.deepEqual(errors, []);
});

test('ask_user schema still accepts plain string options', t => {
	const schema = getToolJsonSchema(askQuestionTool.tool);

	const errors = validateArgsAgainstSchema(
		{question: 'Which database?', options: ['PostgreSQL', 'SQLite']},
		schema,
	);

	t.deepEqual(errors, []);
});

// ============================================================================
// Tests for Tool Execution
// ============================================================================

test('ask_user execute returns error for fewer than 2 options', async t => {
	setGlobalQuestionHandler(async _q => 'should not be called');

	const result = await askQuestionTool.tool.execute!(
		{question: 'Pick one', options: ['Only one']},
		{toolCallId: 'test', messages: []},
	);

	t.regex(result, /Error.*2-6/);
});

test('ask_user execute returns error for more than 6 options', async t => {
	setGlobalQuestionHandler(async _q => 'should not be called');

	const result = await askQuestionTool.tool.execute!(
		{
			question: 'Pick one',
			options: ['A', 'B', 'C', 'D', 'E', 'F', 'G'],
		},
		{toolCallId: 'test', messages: []},
	);

	t.regex(result, /Error.*2-6/);
});

test('ask_user execute calls signalQuestion and returns answer', async t => {
	setGlobalQuestionHandler(async q => {
		t.is(q.question, 'Which database?');
		t.deepEqual(q.options, ['PostgreSQL', 'SQLite']);
		t.true(q.allowFreeform);
		return 'PostgreSQL';
	});

	const result = await askQuestionTool.tool.execute!(
		{
			question: 'Which database?',
			options: ['PostgreSQL', 'SQLite'],
		},
		{toolCallId: 'test', messages: []},
	);

	t.is(result, 'PostgreSQL');
});

// Regression: some models emit options as objects ({value: "..."} / {label:
// "..."}) instead of strings. They must be normalised to clean strings so the
// prompt doesn't show JSON blobs and the selected answer isn't a JSON blob.
test('ask_user execute normalises object-shaped options to strings', async t => {
	setGlobalQuestionHandler(async q => {
		t.deepEqual(q.options, ['All cards', 'Only muted icons']);
		return 'All cards';
	});

	const result = await askQuestionTool.tool.execute!(
		{
			question: 'How to update icons?',
			// Schema says string[], but a model can send objects — cast for the test.
			options: [{value: 'All cards'}, {label: 'Only muted icons'}] as unknown as string[],
		},
		{toolCallId: 'test', messages: []},
	);

	t.is(result, 'All cards');
});

// The standard {label, value} select shape: the readable label is shown (and
// returned), not the machine id in `value` (regression: options rendered as
// "quicklinks_only" etc.).
test('ask_user execute prefers the readable label over the value id', async t => {
	setGlobalQuestionHandler(async q => {
		t.deepEqual(q.options, [
			'Just the quick-link cards',
			'All cards → primary blue',
		]);
		return q.options[0];
	});

	const result = await askQuestionTool.tool.execute!(
		{
			question: 'Which cards?',
			options: [
				{value: 'quicklinks_only', label: 'Just the quick-link cards'},
				{value: 'all_cards_blue', label: 'All cards → primary blue'},
			] as unknown as string[],
		},
		{toolCallId: 'test', messages: []},
	);

	t.is(result, 'Just the quick-link cards');
});

test('ask_user execute respects allowFreeform=false', async t => {
	setGlobalQuestionHandler(async q => {
		t.false(q.allowFreeform);
		return 'Option A';
	});

	const result = await askQuestionTool.tool.execute!(
		{
			question: 'Pick',
			options: ['Option A', 'Option B'],
			allowFreeform: false,
		},
		{toolCallId: 'test', messages: []},
	);

	t.is(result, 'Option A');
});

test('ask_user execute defaults allowFreeform to true', async t => {
	setGlobalQuestionHandler(async q => {
		t.true(q.allowFreeform);
		return 'answer';
	});

	await askQuestionTool.tool.execute!(
		{
			question: 'Pick',
			options: ['A', 'B'],
		},
		{toolCallId: 'test', messages: []},
	);

	t.pass();
});

// ============================================================================
// Tests for rich-option metadata normalisation
// ============================================================================

// Regression: models emit pros/cons as a bare string ("Scalable") instead of a
// list. That reached the renderer and crashed it (`meta.pros.map is not a
// function`). The tool must normalise a string into a one-item array.
test('ask_user normalises pros/cons given as bare strings into arrays', async t => {
	let captured: unknown;
	setGlobalQuestionHandler(async q => {
		captured = q.optionMeta;
		return 'JWT';
	});

	await askQuestionTool.tool.execute!(
		{
			question: 'Which auth?',
			options: [
				{label: 'JWT', description: 'Stateless', pros: 'Scalable', cons: 'Revocation'},
				{label: 'Session'},
			],
		} as never,
		{toolCallId: 'test', messages: []},
	);

	const meta = captured as Array<{pros?: string[]; cons?: string[]}>;
	t.deepEqual(meta[0].pros, ['Scalable']);
	t.deepEqual(meta[0].cons, ['Revocation']);
});

test('ask_user keeps array pros/cons and drops non-list junk', async t => {
	let captured: unknown;
	setGlobalQuestionHandler(async q => {
		captured = q.optionMeta;
		return 'A';
	});

	await askQuestionTool.tool.execute!(
		{
			question: 'Pick',
			options: [
				{label: 'A', pros: ['Fast', 'Simple'], cons: 42},
				{label: 'B'},
			],
		} as never,
		{toolCallId: 'test', messages: []},
	);

	const meta = captured as Array<{pros?: string[]; cons?: string[]}>;
	t.deepEqual(meta[0].pros, ['Fast', 'Simple']);
	t.is(meta[0].cons, undefined);
});

// ============================================================================
// Tests for Formatter
// ============================================================================

test('ask_user formatter renders question and answer', t => {
	const formatter = askQuestionTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{question: 'Which framework?', options: ['React', 'Vue']},
		'React',
	);
	const {lastFrame} = render(
		<TestThemeProvider>{element}</TestThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /ask_user/);
	t.regex(output!, /Which framework/);
	t.regex(output!, /React/);
});

test('ask_user formatter renders question without answer when result is undefined', t => {
	const formatter = askQuestionTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{question: 'Which framework?', options: ['React', 'Vue']},
		undefined,
	);
	const {lastFrame} = render(
		<TestThemeProvider>{element}</TestThemeProvider>,
	);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Which framework/);
});

test('ask_user formatter returns empty fragment for error results', t => {
	const formatter = askQuestionTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{question: 'Pick', options: ['A', 'B']},
		'Error: something broke',
	);
	const {lastFrame} = render(element);

	const output = lastFrame();
	t.is(output, '');
});

test.serial('cancelling the turn reaches the waiting question', async t => {
	const controller = new AbortController();
	let received: AbortSignal | undefined;
	setGlobalQuestionHandler(async (_question, abortSignal) => {
		received = abortSignal;
		return 'answer';
	});

	await askQuestionTool.tool.execute!(
		{question: 'Which?', options: ['a', 'b']},
		{toolCallId: 'c1', messages: [], abortSignal: controller.signal},
	);

	t.is(received, controller.signal);
});
