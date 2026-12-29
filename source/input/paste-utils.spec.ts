import type {PastePlaceholderContent, PlaceholderContent} from '@/types/hooks';
import {PlaceholderType} from '@/types/hooks';
import {existsSync, mkdirSync, rmSync, writeFileSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import test from 'ava';
import {handlePaste, resizePasteDisplayText} from './paste-utils';
import {assemblePrompt} from './prompt-processor';
import {clearAppConfig, reloadAppConfig} from '../config';

// Tests for handlePaste utility function
// Validates paste handling logic and placeholder creation

console.log(`\npaste-utils.spec.ts`);

const testDir = join(tmpdir(), `nanocoder-paste-test-${Date.now()}`);

test.before(() => {
	mkdirSync(testDir, {recursive: true});
});

test.after.always(() => {
	if (existsSync(testDir)) {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.afterEach(() => {
	// Clear config cache after each test to avoid cross-test contamination
	clearAppConfig();
});

test('handlePaste returns null for empty pastes', t => {
	const pastedText = '';
	const currentDisplayValue = 'existing content';
	const currentPlaceholderContent: Record<string, PlaceholderContent> = {};

	const result = handlePaste(
		pastedText,
		currentDisplayValue,
		currentPlaceholderContent,
	);

	t.is(result, null);
});

test('handlePaste returns null for small pastes (no placeholder)', t => {
	const pastedText = 'small text';
	const currentDisplayValue = 'existing content';
	const currentPlaceholderContent: Record<string, PlaceholderContent> = {};

	const result = handlePaste(
		pastedText,
		currentDisplayValue,
		currentPlaceholderContent,
	);

	// With default threshold (800), small pastes should return null (no placeholder)
	t.is(result, null);
});

test('handlePaste creates placeholder for large pastes', t => {
	const pastedText = 'a'.repeat(801);
	const currentDisplayValue = 'existing content';
	const currentPlaceholderContent: Record<string, PlaceholderContent> = {};

	const result = handlePaste(
		pastedText,
		currentDisplayValue,
		currentPlaceholderContent,
	);

	t.truthy(result);
	t.is(typeof result!.displayValue, 'string');
	t.true(result!.displayValue.includes('[Paste #'));
	t.true(result!.displayValue.includes('801 chars]'));

	// Should contain the pasted content in the map
	const pasteIds = Object.keys(result!.placeholderContent);
	t.is(pasteIds.length, 1);
	const pasteContent = result!.placeholderContent[
		pasteIds[0]
	] as PastePlaceholderContent;
	t.is(pasteContent.content, pastedText);
	t.is(pasteContent.type, PlaceholderType.PASTE);
});

test('handlePaste replaces pasted text with placeholder in display value', t => {
	const pastedText = 'x'.repeat(802);
	const currentDisplayValue = `prefix ${pastedText} suffix`;
	const currentPlaceholderContent: Record<string, PlaceholderContent> = {};

	const result = handlePaste(
		pastedText,
		currentDisplayValue,
		currentPlaceholderContent,
	);

	t.truthy(result);
	t.true(result!.displayValue.startsWith('prefix [Paste #'));
	t.true(result!.displayValue.endsWith('802 chars] suffix'));
	t.false(result!.displayValue.includes('x'.repeat(10))); // Original text should be gone
});

test('repeated pasted text survives the complete prompt round trip', t => {
	const pastedText = 'x'.repeat(802);
	const currentDisplayValue = `prefix ${pastedText} middle ${pastedText} suffix`;
	const currentPlaceholderContent: Record<string, PlaceholderContent> = {};

	const result = handlePaste(
		pastedText,
		currentDisplayValue,
		currentPlaceholderContent,
	);

	t.truthy(result);
	const placeholder = result!.placeholderContent.paste_1.displayText;
	t.is(
		result!.displayValue,
		`prefix ${placeholder} middle ${placeholder} suffix`,
	);
	t.false(result!.displayValue.includes(pastedText));
	t.is(assemblePrompt(result!), currentDisplayValue);
});

test('back-to-back pastes stay separated in the assembled prompt', t => {
	// The composer shows two tidy placeholders, but with nothing between them
	// they expanded flush against each other at submit, so the last line of the
	// first paste fused with the first line of the second.
	const first = 'first line\nAAA';
	const second = 'BBB\nsecond line';

	const afterFirst = handlePaste(first, '', {});
	t.truthy(afterFirst);
	t.false(
		afterFirst!.displayValue.startsWith('\n'),
		'an empty composer must not gain a leading newline',
	);

	const afterSecond = handlePaste(
		second,
		afterFirst!.displayValue,
		afterFirst!.placeholderContent,
	);
	t.truthy(afterSecond);

	const assembled = assemblePrompt(afterSecond!);
	t.false(assembled.includes('AAABBB'), 'the paste boundary must survive');
	t.true(assembled.includes('AAA\nBBB'));
});

test('a composer already ending in whitespace gains no extra separator', t => {
	// The separator exists to keep blocks apart, so whitespace the user typed
	// is left as it is rather than doubled.
	const pastedText = 'BBB\nsecond line';

	const afterSpace = handlePaste(pastedText, 'look at this: ', {});
	t.truthy(afterSpace);
	t.true(
		assemblePrompt(afterSpace!).startsWith('look at this: BBB'),
		'a trailing space must carry the paste on the same line',
	);

	const afterNewline = handlePaste(pastedText, 'look at this:\n', {});
	t.truthy(afterNewline);
	t.true(
		assemblePrompt(afterNewline!).startsWith('look at this:\nBBB'),
		'a trailing newline must not be doubled',
	);
});

test('handlePaste preserves existing pasted content', t => {
	const existingPlaceholderContent: Record<string, PlaceholderContent> = {
		'123': {
			type: PlaceholderType.PASTE,
			displayText: '[Paste #123: 24 chars]',
			content: 'previous paste content',
			originalSize: 24,
		} as PastePlaceholderContent,
	};
	const pastedText = 'b'.repeat(801);
	const currentDisplayValue = 'some text';

	const result = handlePaste(
		pastedText,
		currentDisplayValue,
		existingPlaceholderContent,
	);

	t.truthy(result);
	t.is(Object.keys(result!.placeholderContent).length, 2);
	const existingContent = result!.placeholderContent[
		'123'
	] as PastePlaceholderContent;
	t.is(existingContent.content, 'previous paste content');

	// Find the new paste ID
	const newPasteId = Object.keys(result!.placeholderContent).find(
		id => id !== '123',
	);
	t.truthy(newPasteId);
	const newContent = result!.placeholderContent[
		newPasteId!
	] as PastePlaceholderContent;
	t.is(newContent.content, pastedText);
});

test('handlePaste respects custom threshold - high threshold prevents placeholder', t => {
	// Create a config with high threshold (1000)
	const configPath = join(testDir, 'nanocoder-preferences.json');
	writeFileSync(
		configPath,
		JSON.stringify({
			nanocoder: {
				paste: {
					singleLineThreshold: 1000,
				},
			},
		}),
		'utf-8',
	);

	// Change to test directory to pick up the config
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		clearAppConfig();
		reloadAppConfig();

		// 100-char paste with 1000 threshold should return null (no placeholder)
		const pastedText = 'x'.repeat(100);
		const currentDisplayValue = 'existing content';
		const currentPlaceholderContent: Record<string, PlaceholderContent> = {};

		const result = handlePaste(
			pastedText,
			currentDisplayValue,
			currentPlaceholderContent,
		);

		t.is(result, null);
	} finally {
		process.chdir(originalCwd);
		clearAppConfig();
	}
});

test('handlePaste respects custom threshold - low threshold creates placeholder', t => {
	// Create a config with low threshold (50)
	const configPath = join(testDir, 'nanocoder-preferences.json');
	writeFileSync(
		configPath,
		JSON.stringify({
			nanocoder: {
				paste: {
					singleLineThreshold: 50,
				},
			},
		}),
		'utf-8',
	);

	// Change to test directory to pick up the config
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		clearAppConfig();
		reloadAppConfig();

		// 100-char paste with 50 threshold SHOULD create placeholder
		const pastedText = 'x'.repeat(100);
		const currentDisplayValue = 'existing content';
		const currentPlaceholderContent: Record<string, PlaceholderContent> = {};

		const result = handlePaste(
			pastedText,
			currentDisplayValue,
			currentPlaceholderContent,
		);

		t.truthy(result);
		t.true(result!.displayValue.includes('[Paste #'));
		t.true(result!.displayValue.includes('100 chars]'));
		t.is(Object.keys(result!.placeholderContent).length, 1);
	} finally {
		process.chdir(originalCwd);
		clearAppConfig();
	}
});

test('handlePaste namespaces paste ids so file mentions cannot collide', t => {
	const currentPlaceholderContent: Record<string, PlaceholderContent> = {
		file_1: {
			type: PlaceholderType.FILE,
			displayText: '[@src/app.tsx]',
			filePath: '/repo/src/app.tsx',
			content: 'file body',
		},
	};

	const result = handlePaste(
		'c'.repeat(801),
		'[@src/app.tsx] ',
		currentPlaceholderContent,
	);

	t.truthy(result);
	t.deepEqual(Object.keys(result!.placeholderContent).sort(), [
		'file_1',
		'paste_1',
	]);
	t.truthy(result!.placeholderContent.file_1, 'the file mention survives');
});

test('handlePaste does not reuse the id of a deleted paste', t => {
	const first = handlePaste('a'.repeat(801), '', {})!;
	const second = handlePaste(
		'b'.repeat(802),
		first.displayValue,
		first.placeholderContent,
	)!;

	t.deepEqual(Object.keys(second.placeholderContent), ['paste_1', 'paste_2']);

	// The user deletes the first paste, then pastes again.
	const surviving = {paste_2: second.placeholderContent.paste_2};
	const third = handlePaste(
		'c'.repeat(803),
		second.placeholderContent.paste_2.displayText,
		surviving,
	)!;

	t.deepEqual(Object.keys(third.placeholderContent), ['paste_2', 'paste_3']);
	t.is(
		(third.placeholderContent.paste_2 as PastePlaceholderContent).content,
		'b'.repeat(802),
		'the surviving paste keeps its own content',
	);
	t.is(
		(third.placeholderContent.paste_3 as PastePlaceholderContent).content,
		'c'.repeat(803),
	);
});

test('handlePaste continues numbering past legacy bare-numeric paste ids', t => {
	// Prompt history persists InputState, so pre-namespacing keys can come back.
	const legacy: Record<string, PlaceholderContent> = {
		'2': {
			type: PlaceholderType.PASTE,
			displayText: '[Paste #2: 900 chars]',
			content: 'x'.repeat(900),
			originalSize: 900,
		} as PastePlaceholderContent,
	};

	const result = handlePaste('d'.repeat(801), '[Paste #2: 900 chars]', legacy)!;

	t.deepEqual(Object.keys(result.placeholderContent).sort(), ['2', 'paste_3']);
	t.true(result.displayValue.includes('[Paste #3: 801 chars]'));
});

test('handlePaste labels a multi-line paste with its line count', t => {
	const pastedText = Array.from({length: 7}, (_, i) => `line ${i + 1}`).join(
		'\n',
	);

	const result = handlePaste(pastedText, '', {})!;

	t.is(result.displayValue, '[Paste #1: 7 lines]');
});

test('handlePaste does not count a trailing line break as a line', t => {
	const result = handlePaste('first\nsecond\n', '', {})!;

	t.is(result.displayValue, '[Paste #1: 2 lines]');
});

test('handlePaste counts CRLF line breaks', t => {
	const result = handlePaste('a\r\nb\r\nc', '', {})!;

	t.is(result.displayValue, '[Paste #1: 3 lines]');
});

test('handlePaste keeps the char count for one long line ending in a line break', t => {
	const result = handlePaste(`${'a'.repeat(801)}\n`, '', {})!;

	t.is(result.displayValue, '[Paste #1: 802 chars]');
});

test('resizePasteDisplayText switches to lines once a chunked paste spans lines', t => {
	t.is(
		resizePasteDisplayText('[Paste #4: 900 chars]', `${'a'.repeat(900)}\nmore`),
		'[Paste #4: 2 lines]',
	);
	t.is(
		resizePasteDisplayText('[Paste #4: 2 lines]', 'one\ntwo\nthree'),
		'[Paste #4: 3 lines]',
	);
});

// ============================================================================
// Cursor-aware splicing (bracketed paste at the caret, not at end of value)
// ============================================================================

test('handlePaste with cursorOffset splices a short paste in place', t => {
	const pasted = 'pasted snippet';
	const result = handlePaste(pasted, 'hello world', {}, 'bracketed', 5)!;

	t.truthy(result);
	t.is(result.displayValue, 'hellopasted snippet world');
	t.deepEqual(result.placeholderContent, {});
});

test('handlePaste with cursorOffset at start inserts at index 0', t => {
	const result = handlePaste('x', 'abc', {}, 'bracketed', 0)!;
	t.is(result.displayValue, 'xabc');
});

test('handlePaste with cursorOffset at end is equivalent to appending', t => {
	const value = 'abc';
	const result = handlePaste('xyz', value, {}, 'bracketed', value.length)!;
	t.is(result.displayValue, 'abcxyz');
});

test('handlePaste with cursorOffset clamps out-of-range offsets', t => {
	const tooSmall = handlePaste('x', 'abc', {}, 'bracketed', -5)!;
	t.is(tooSmall.displayValue, 'xabc');

	const tooLarge = handlePaste('x', 'abc', {}, 'bracketed', 99)!;
	t.is(tooLarge.displayValue, 'abcx');
});

test('handlePaste with cursorOffset creates a placeholder at the caret', t => {
	const pasted = 'a'.repeat(801);
	const result = handlePaste(pasted, 'hello world', {}, 'bracketed', 5)!;

	t.truthy(result);
	// Placeholder lands between "hello" and " world", not at the end, on its
	// own line because "hello" would otherwise fuse with the paste.
	const idx = result.displayValue.indexOf('[Paste #');
	t.is(result.displayValue.slice(0, idx), 'hello\n');
	t.is(result.displayValue.slice(idx).startsWith('[Paste #1: 801 chars]'), true);
	t.is(result.displayValue.endsWith(' world'), true);

	// Placeholder content is registered.
	t.is(Object.keys(result.placeholderContent).length, 1);
});

test('handlePaste with cursorOffset does not trigger the dedup replaceAll', t => {
	// The legacy path replaced every occurrence of pastedText in the value to
	// avoid double-pasting. With a known cursor the splice is the source of
	// truth, so any second copy of pastedText elsewhere in the value is left
	// alone — only the splice at the caret becomes a placeholder.
	const marker = 'X'.repeat(801);
	const value = `prefix ${marker} middle ${marker}`;
	const cursorBetween = 'prefix '.length + marker.length + ' middle '.length;
	const result = handlePaste(marker, value, {}, 'bracketed', cursorBetween)!;

	t.truthy(result);
	// Placeholder spliced between the two markers; both X-runs are preserved.
	t.true(result.displayValue.startsWith(`prefix ${marker} middle `));
	t.true(
		result.displayValue.endsWith(`[Paste #1: 801 chars]\n${marker}`),
	);
});

test('back-to-back pastes at the caret stay separated in the assembled prompt', t => {
	// Bracketed paste always supplies the caret, so this is the path a real
	// terminal paste takes.
	const afterFirst = handlePaste('first line\nAAA', '', {}, 'bracketed', 0)!;
	t.false(afterFirst.displayValue.startsWith('\n'));

	const afterSecond = handlePaste(
		'BBB\nsecond line',
		afterFirst.displayValue,
		afterFirst.placeholderContent,
		'bracketed',
		afterFirst.displayValue.length,
	)!;

	t.is(assemblePrompt(afterSecond), 'first line\nAAA\nBBB\nsecond line');
});

test('a paste at the caret before an existing placeholder stays separated', t => {
	const afterFirst = handlePaste('BBB\nsecond line', '', {}, 'bracketed', 0)!;

	const afterSecond = handlePaste(
		'first line\nAAA',
		afterFirst.displayValue,
		afterFirst.placeholderContent,
		'bracketed',
		0,
	)!;

	t.is(assemblePrompt(afterSecond), 'first line\nAAA\nBBB\nsecond line');
});

test('a paste at the caret between whitespace gains no separator', t => {
	const value = 'look at this:  please';
	const result = handlePaste('AAA\nBBB', value, {}, 'bracketed', 14)!;

	t.is(assemblePrompt(result), 'look at this: AAA\nBBB please');
});

test('handlePaste turns the CR line endings a terminal sends into newlines', t => {
	for (const pasted of ['a = 1\rb = 2\rc = 3', 'a = 1\r\nb = 2\r\nc = 3']) {
		const result = handlePaste(pasted, '', {}, 'bracketed', 0);
		t.is(assemblePrompt(result!), 'a = 1\nb = 2\nc = 3');
		t.is(result!.displayValue, '[Paste #1: 3 lines]');
	}
});

test('handlePaste inserts one copied line without its line break', t => {
	t.deepEqual(handlePaste('npm run build\r', 'run  now', {}, 'bracketed', 4), {
		displayValue: 'run npm run build now',
		placeholderContent: {},
	});
});
