import {mkdtemp, readFile, rm, utimes, writeFile} from 'node:fs/promises';
import {join, relative} from 'node:path';
import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import {themes} from '../../config/themes.js';
import {MAX_CACHEABLE_FILE_SIZE_BYTES} from '../../constants.js';
import {ThemeContext} from '../../hooks/useTheme.js';
import {resolveToolApproval} from '../approval-policy.js';
import {clearReadTracker, markFileSeenAndVisible} from '../runtime/read-tracker.js';
import {readFileTool} from '../read-file.js';
import {diffEditTool, parseDiffEditBlocks} from './diff-edit.js';
import {
	resetFirewallConfig,
	setFirewallConfig,
} from '../../firewall/mutation-firewall.js';

console.log(`\ndiff-edit.spec.tsx - ${React.version}`);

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

let testDir: string;

test.beforeEach(async () => {
	testDir = await mkdtemp(join(process.cwd(), '.diff-edit-test-'));
	clearReadTracker();
	resetFirewallConfig();
});

test.afterEach(async () => {
	if (testDir) {
		await rm(testDir, {recursive: true, force: true});
	}
});

async function createTestFile(
	filename: string,
	content: string,
): Promise<string> {
	const filePath = join(testDir, filename);
	await writeFile(filePath, content, 'utf-8');
	return filePath;
}

function projectRelativePath(filePath: string): string {
	return relative(process.cwd(), filePath);
}

async function executeDiffEdit(args: {
	path: string;
	diff: string;
}): Promise<string> {
	// biome-ignore lint/suspicious/noExplicitAny: Tool internals require any
	return await (diffEditTool.tool as any).execute(args, {
		toolCallId: 'test',
		messages: [],
	});
}

const searchMarker = '<'.repeat(7) + ' SEARCH';
const separatorMarker = '='.repeat(7);
const replaceMarker = '>'.repeat(7) + ' REPLACE';

function diffBlock(search: string, replace: string): string {
	return [
		searchMarker,
		search,
		separatorMarker,
		replace,
		replaceMarker,
	].join('\n');
}

const sampleDiff = diffBlock('const oldValue = 1;', 'const newValue = 2;');

test('diff_edit requires approval in normal mode', async t => {
	t.true(
		await resolveToolApproval(diffEditTool.name, diffEditTool, {
			path: 'test.ts',
			diff: sampleDiff,
		}, {mode: 'normal'}),
	);
});

test('parseDiffEditBlocks parses a single search replace block', t => {
	t.deepEqual(parseDiffEditBlocks(sampleDiff), [
		{search: 'const oldValue = 1;', replace: 'const newValue = 2;'},
	]);
});

test('parseDiffEditBlocks parses multiple blocks', t => {
	const diff = [diffBlock('alpha', 'beta'), diffBlock('gamma', 'delta')].join(
		'\n\n',
	);

	t.deepEqual(parseDiffEditBlocks(diff), [
		{search: 'alpha', replace: 'beta'},
		{search: 'gamma', replace: 'delta'},
	]);
});

test('parseDiffEditBlocks keeps long equals underlines in SEARCH and REPLACE', t => {
	const diff = [
		searchMarker,
		'Title',
		'==========',
		separatorMarker,
		'New Title',
		'==========',
		replaceMarker,
	].join('\n');

	t.deepEqual(parseDiffEditBlocks(diff), [
		{search: 'Title\n==========', replace: 'New Title\n=========='},
	]);
});

test('parseDiffEditBlocks ignores marker text inside content lines', t => {
	const diff = [
		searchMarker,
		'const text = "before ======= after";',
		separatorMarker,
		'const text = "before >>>>>>> REPLACE after";',
		replaceMarker,
	].join('\n');

	t.deepEqual(parseDiffEditBlocks(diff), [
		{
			search: 'const text = "before ======= after";',
			replace: 'const text = "before >>>>>>> REPLACE after";',
		},
	]);
});

test('parseDiffEditBlocks accepts indented markers and trailing horizontal whitespace', t => {
	const diff = [
		`  ${searchMarker}  `,
		'old line',
		`\t${separatorMarker}\t`,
		'new line',
		`  ${replaceMarker}  `,
	].join('\n');

	t.deepEqual(parseDiffEditBlocks(diff), [
		{search: 'old line', replace: 'new line'},
	]);
});

test('parseDiffEditBlocks accepts CRLF marker lines and keeps content without marker indentation', t => {
	const diff = [
		`\t${searchMarker} `,
		'old line',
		`  ${separatorMarker}`,
		'new line',
		`${replaceMarker}\t`,
		'',
	].join('\r\n');

	t.deepEqual(parseDiffEditBlocks(diff), [
		{search: 'old line', replace: 'new line'},
	]);
});

test('parseDiffEditBlocks rejects a block with two bare separator lines', t => {
	const heading = [
		searchMarker,
		'Title',
		separatorMarker,
		separatorMarker,
		'New',
		replaceMarker,
	].join('\n');
	t.throws(() => parseDiffEditBlocks(heading), {
		message: /block 1 is ambiguous.*string_replace/,
	});

	const missingEnd = [
		searchMarker,
		'a',
		separatorMarker,
		'b',
		searchMarker,
		'c',
		separatorMarker,
		'd',
		replaceMarker,
	].join('\n');
	t.throws(() => parseDiffEditBlocks(missingEnd), {message: /ambiguous/});
});

test('parseDiffEditBlocks does not borrow the separator of the next block', t => {
	const diff = [
		searchMarker,
		'a',
		replaceMarker,
		searchMarker,
		'c',
		separatorMarker,
		'd',
		replaceMarker,
	].join('\n');
	t.throws(() => parseDiffEditBlocks(diff), {
		message: /block 1 is missing ======= separator/,
	});
});

test('diff_edit edits a banner comment without corrupting the file', async t => {
	const banner = '// ============ Section ============';
	const filePath = await createTestFile(
		'banner.ts',
		`${banner}\nfoo();\nbar();\n`,
	);

	await executeDiffEdit({
		path: filePath,
		diff: [
			searchMarker,
			banner,
			'foo();',
			separatorMarker,
			banner,
			'baz();',
			replaceMarker,
		].join('\n'),
	});

	t.is(await readFile(filePath, 'utf-8'), `${banner}\nbaz();\nbar();\n`);
});

test('parseDiffEditBlocks rejects malformed input with missing separator', t => {
	t.throws(
		() =>
			parseDiffEditBlocks([searchMarker, 'old', replaceMarker].join('\n')),
		{message: /missing ======= separator/i},
	);
});

test('parseDiffEditBlocks rejects unterminated blocks', t => {
	t.throws(
		() =>
			parseDiffEditBlocks(
				[searchMarker, 'old', separatorMarker, 'new'].join('\n'),
			),
		{message: /missing >>>>>>> REPLACE/i},
	);
});

test('diff_edit applies a single block', async t => {
	const filePath = await createTestFile(
		'test.ts',
		'const oldValue = 1;\nconsole.log(oldValue);\n',
	);

	const result = await executeDiffEdit({
		path: filePath,
		diff: sampleDiff,
	});

	t.is(
		await readFile(filePath, 'utf-8'),
		'const newValue = 2;\nconsole.log(oldValue);\n',
	);
	t.regex(result, /Successfully applied 1 diff block/);
});

test('diff_edit preserves a long equals underline in a Markdown heading', async t => {
	const filePath = await createTestFile(
		'heading.md',
		'Title\n==========\n\nBody\n',
	);
	const diff = [
		searchMarker,
		'Title',
		'==========',
		separatorMarker,
		'New Title',
		'==========',
		replaceMarker,
	].join('\n');

	await executeDiffEdit({path: filePath, diff});

	t.is(await readFile(filePath, 'utf-8'), 'New Title\n==========\n\nBody\n');
});

test('diff_edit applies multiple blocks atomically', async t => {
	const filePath = await createTestFile('test.ts', 'alpha\ngamma\n');
	markFileSeenAndVisible(filePath);
	const args = {
		path: projectRelativePath(filePath),
		diff: [diffBlock('alpha', 'beta'), diffBlock('gamma', 'delta')].join('\n'),
	};

	t.deepEqual(await diffEditTool.validator!(args), {valid: true});
	t.is(await readFile(filePath, 'utf-8'), 'alpha\ngamma\n');
	const result = await executeDiffEdit(args);

	t.is(await readFile(filePath, 'utf-8'), 'beta\ndelta\n');
	t.regex(result, /Successfully applied 2 diff blocks/);
});

for (const {name, content, diff} of [
	{
		name: 'a chain that makes the next search ambiguous',
		content: 'one\ntwo\n',
		diff: [diffBlock('one', 'two'), diffBlock('two', 'THREE')].join('\n'),
	},
	{
		name: 'a swap that makes the next search ambiguous',
		content: 'X=1\nY=2\n',
		diff: [diffBlock('X=1', 'Y=2'), diffBlock('Y=2', 'X=1')].join('\n'),
	},
	{
		name: 'an earlier edit that removes the next search',
		content: 'one\ntwo\n',
		diff: [diffBlock('one\ntwo', 'three'), diffBlock('two', 'four')].join('\n'),
	},
]) {
	test(`diff_edit validator rejects ${name} without writing`, async t => {
		const filePath = await createTestFile('dependent.txt', content);
		markFileSeenAndVisible(filePath);
		const args = {path: projectRelativePath(filePath), diff};

		const result = await diffEditTool.validator!(args);
		t.false(result.valid);
		if (!result.valid) {
			t.regex(result.error, /Search block 2 .*after earlier edits/);
		}
		t.is(await readFile(filePath, 'utf-8'), content);

		await t.throwsAsync(executeDiffEdit(args), {
			message: /Search block 2 .*after earlier edits/,
		});
		t.is(await readFile(filePath, 'utf-8'), content);
	});
}

test('diff_edit rejects duplicate search blocks and leaves file unchanged', async t => {
	const filePath = await createTestFile('test.ts', 'alpha\n');

	await t.throwsAsync(
		async () => {
			await executeDiffEdit({
				path: filePath,
				diff: [diffBlock('alpha', 'alphaX'), diffBlock('alpha', 'beta')].join(
					'\n',
				),
			});
		},
		{message: /Search block 2 duplicates an earlier search block/},
	);

	t.is(await readFile(filePath, 'utf-8'), 'alpha\n');
});

test('diff_edit returns bounded context around the changed region', async t => {
	const filePath = await createTestFile(
		'large-context.txt',
		Array.from({length: 100}, (_, index) => `line ${index + 1}`).join('\n'),
	);

	const result = await executeDiffEdit({
		path: filePath,
		diff: diffBlock('line 50', 'changed line 50'),
	});

	t.regex(result, /Successfully applied 1 diff block/);
	t.regex(result, /Updated file context \(lines 47-53 of 100\)/);
	t.true(result.includes('[... lines 1-46 omitted ...]'));
	t.true(result.includes('  47: line 47'));
	t.true(result.includes('  50: changed line 50'));
	t.true(result.includes('  53: line 53'));
	t.true(result.includes('[... lines 54-100 omitted ...]'));
	t.false(result.includes('  46: line 46'));
	t.false(result.includes('  54: line 54'));
});

test('diff_edit caps previews for unusually large changed lines', async t => {
	const filePath = await createTestFile('long-line.txt', 'before\ntarget\nafter');
	const replacement = `replacement-start-${'x'.repeat(8000)}-replacement-end`;

	const result = await executeDiffEdit({
		path: filePath,
		diff: diffBlock('target', replacement),
	});

	t.true(result.length <= 4000);
	t.true(result.includes('replacement-start-'));
	t.true(result.includes('-replacement-end'));
	t.regex(result, /preview truncated/i);
});

test('diff_edit includes each separated changed region without middle-file noise', async t => {
	const filePath = await createTestFile(
		'multiple-regions.txt',
		Array.from(
			{length: 100},
			(_, index) => `line ${String(index + 1).padStart(3, '0')}`,
		).join('\n'),
	);

	const result = await executeDiffEdit({
		path: filePath,
		diff: [
			diffBlock('line 090', 'changed line 090'),
			diffBlock('line 010', 'changed line 010'),
		].join('\n\n'),
	});

	t.regex(result, /Updated file context \(lines 7-13 of 100\)/);
	t.regex(result, /Updated file context \(lines 87-93 of 100\)/);
	t.true(result.includes('Changed regions: lines 10, 90.'));
	t.true(result.includes('[... lines 1-6 omitted ...]'));
	t.true(result.includes('[... lines 14-86 omitted ...]'));
	t.true(result.includes('[... lines 94-100 omitted ...]'));
	t.false(result.includes('[... lines 14-100 omitted ...]'));
	t.false(result.includes('[... lines 1-86 omitted ...]'));
	t.true(result.includes('  10: changed line 010'));
	t.true(result.includes('  90: changed line 090'));
	t.false(result.includes('  50: line 050'));
});

test('diff_edit keeps a summary of every changed region when the preview is capped', async t => {
	const filePath = await createTestFile(
		'capped-multiple-regions.txt',
		Array.from(
			{length: 100},
			(_, index) => `line ${String(index + 1).padStart(3, '0')}`,
		).join('\n'),
	);
	const largeReplacement = (lineNumber: number) =>
		`changed line ${lineNumber}-${'x'.repeat(3000)}`;

	const result = await executeDiffEdit({
		path: filePath,
		diff: [
			diffBlock('line 010', largeReplacement(10)),
			diffBlock('line 050', largeReplacement(50)),
			diffBlock('line 090', largeReplacement(90)),
		].join('\n\n'),
	});

	t.true(result.length <= 4000);
	t.true(result.includes('Changed regions: lines 10, 50, 90.'));
	t.regex(result, /preview truncated/i);
});

test('diff_edit rejects missing search content and leaves file unchanged', async t => {
	const filePath = await createTestFile('test.ts', 'alpha\ngamma\n');

	await t.throwsAsync(
		async () => {
			await executeDiffEdit({
				path: filePath,
				diff: [diffBlock('alpha', 'beta'), diffBlock('missing', 'delta')].join(
					'\n',
				),
			});
		},
		{message: /Search block 2 was not found/},
	);

	t.is(await readFile(filePath, 'utf-8'), 'alpha\ngamma\n');
});

test('diff_edit rejects ambiguous search content', async t => {
	const filePath = await createTestFile('test.ts', 'same\nsame\n');

	await t.throwsAsync(
		async () => {
			await executeDiffEdit({
				path: filePath,
				diff: diffBlock('same', 'changed'),
			});
		},
		{message: /Search block 1 matched 2 times/},
	);
});

test('diff_edit rejects overlapping search content (#2236)', async t => {
	// "aa" starts at index 0 and 1 of "aaa", but split() sees one hit.
	const filePath = await createTestFile('overlap.ts', 'aaa');

	await t.throwsAsync(
		async () => {
			await executeDiffEdit({path: filePath, diff: diffBlock('aa', 'B')});
		},
		{message: /Search block 1 matched 2 times/},
	);

	t.is(await readFile(filePath, 'utf-8'), 'aaa');
});

test('diff_edit validator rejects empty path', async t => {
	const validator = diffEditTool.validator;
	if (!validator) {
		t.fail('diff_edit validator not defined');
		return;
	}

	const result = await validator({path: '', diff: sampleDiff});

	t.false(result.valid);
	if (!result.valid) t.regex(result.error, /Invalid file path/);
});

test('diff_edit validator rejects unread files', async t => {
	const validator = diffEditTool.validator;
	if (!validator) {
		t.fail('diff_edit validator not defined');
		return;
	}
	const filePath = await createTestFile('test.ts', 'const oldValue = 1;\n');

	const result = await validator({
		path: projectRelativePath(filePath),
		diff: sampleDiff,
	});

	t.false(result.valid);
	if (!result.valid) t.regex(result.error, /must read/);
});

test('diff_edit validator accepts a unique block after file is read', async t => {
	const validator = diffEditTool.validator;
	if (!validator) {
		t.fail('diff_edit validator not defined');
		return;
	}
	const filePath = await createTestFile('test.ts', 'const oldValue = 1;\n');
	markFileSeenAndVisible(filePath);

	const result = await validator({
		path: projectRelativePath(filePath),
		diff: sampleDiff,
	});

	t.deepEqual(result, {valid: true});
});

test('diff_edit formatter renders a preview', async t => {
	const formatter = diffEditTool.formatter;
	if (!formatter) {
		t.fail('diff_edit formatter not defined');
		return;
	}

	const preview = await formatter({path: 'test.ts', diff: sampleDiff});
	const {lastFrame} = render(
		<TestThemeProvider>{preview}</TestThemeProvider>,
	);

	t.regex(lastFrame()!, /diff_edit/);
	t.regex(lastFrame()!, /test\.ts/);
	t.regex(lastFrame()!, /const oldValue/);
	t.regex(lastFrame()!, /const newValue/);
});

test('diff_edit formatter says when the line cap hides edits', async t => {
	const formatter = diffEditTool.formatter;
	if (!formatter) {
		t.fail('diff_edit formatter not defined');
		return;
	}

	const lines = (prefix: string) =>
		Array.from({length: 15}, (_, i) => `${prefix} ${i + 1}`).join('\n');
	const preview = await formatter({
		path: 'test.ts',
		diff: diffBlock(lines('old'), lines('new')),
	});
	const {lastFrame} = render(
		<TestThemeProvider>{preview}</TestThemeProvider>,
	);

	t.regex(lastFrame()!, /\+11 more lines, 11 changed/);
});

test('diff_edit description tells models not to wrap diff in code fences', t => {
	t.regex(
		diffEditTool.tool.description,
		/do not wrap.*code fence|code fence.*do not wrap/i,
	);
});

// `$$`, `$&`, "$`" and `$'` are substitution tokens to String.prototype.replace
// but ordinary characters in the shell scripts and CI YAML models edit.
test('diff_edit refuses a .pdf and leaves the document untouched', async t => {
	const pdfBytes = '%PDF-1.4 fake document bytes';
	const filePath = await createTestFile('doc.pdf', pdfBytes);

	await t.throwsAsync(
		executeDiffEdit({
			path: projectRelativePath(filePath),
			diff: sampleDiff,
		}),
		{message: /markdown transcript/},
	);

	t.is(await readFile(filePath, 'utf-8'), pdfBytes);
});

test('diff_edit validator refuses a .docx path', async t => {
	const validator = diffEditTool.validator;
	if (!validator) {
		t.fail('diff_edit validator not defined');
		return;
	}

	const filePath = await createTestFile('notes.docx', 'PK fake docx bytes');
	markFileSeenAndVisible(filePath);

	const result = await validator({
		path: projectRelativePath(filePath),
		diff: sampleDiff,
	});

	t.false(result.valid);
	if (!result.valid) {
		t.regex(result.error, /markdown transcript/);
	}
});

// #1854: the whole file is written back as UTF-8, so a file that isn't valid
// UTF-8 would have every undecodable byte rewritten as U+FFFD.
// "café" then the edited line, in Latin-1: the é is a lone E9 byte.
const LATIN1_BYTES = Buffer.from('caf\xe9\nconst oldValue = 1;\n', 'latin1');

test('diff_edit refuses a Latin-1 file and leaves every byte unchanged', async t => {
	const filePath = join(testDir, 'legacy.js');
	await writeFile(filePath, LATIN1_BYTES);

	await t.throwsAsync(
		executeDiffEdit({path: projectRelativePath(filePath), diff: sampleDiff}),
		{message: /not valid UTF-8/},
	);

	t.deepEqual(await readFile(filePath), LATIN1_BYTES);
});

test('diff_edit refuses a Latin-1 file too large for the file cache', async t => {
	// Over the cache's single-file limit, so the read is never cached.
	const bytes = Buffer.concat([
		Buffer.alloc(MAX_CACHEABLE_FILE_SIZE_BYTES + 1024, 'x'),
		Buffer.from('\n', 'latin1'),
		LATIN1_BYTES,
	]);
	const filePath = join(testDir, 'large-legacy.js');
	await writeFile(filePath, bytes);

	await t.throwsAsync(
		executeDiffEdit({path: projectRelativePath(filePath), diff: sampleDiff}),
		{message: /not valid UTF-8/},
	);

	// Buffer.equals, not deepEqual: AVA's deep diff is slow on megabytes.
	t.true((await readFile(filePath)).equals(bytes), 'bytes unchanged');
});

test('diff_edit validator refuses a Latin-1 file', async t => {
	const validator = diffEditTool.validator;
	if (!validator) {
		t.fail('diff_edit validator not defined');
		return;
	}

	const filePath = join(testDir, 'legacy.js');
	await writeFile(filePath, LATIN1_BYTES);
	markFileSeenAndVisible(filePath);

	const result = await validator({
		path: projectRelativePath(filePath),
		diff: sampleDiff,
	});

	t.false(result.valid);
	if (!result.valid) {
		t.regex(result.error, /not valid UTF-8/);
	}
});

test('diff_edit edits a UTF-8 file with non-ASCII text and keeps other lines byte for byte', async t => {
	const filePath = await createTestFile(
		'utf8.js',
		'// café ✓ 日本\nconst oldValue = 1;\n',
	);

	await executeDiffEdit({path: projectRelativePath(filePath), diff: sampleDiff});

	t.deepEqual(
		await readFile(filePath),
		Buffer.from('// café ✓ 日本\nconst newValue = 2;\n', 'utf-8'),
	);
});

test('diff_edit writes $ substitution tokens literally', async t => {
	const filePath = await createTestFile(
		'dollars.sh',
		'#!/bin/sh\necho "old"\nexit 0\n',
	);
	const replacement = 'echo "pid=$$ match=$& pre=$` post=$\'"';

	await executeDiffEdit({
		path: filePath,
		diff: diffBlock('echo "old"', replacement),
	});

	t.is(
		await readFile(filePath, 'utf-8'),
		`#!/bin/sh\n${replacement}\nexit 0\n`,
	);
});

test('diff_edit keeps $ tokens literal across multiple blocks', async t => {
	const filePath = await createTestFile(
		'multi.yml',
		'first: OLD_A\nsecond: OLD_B\n',
	);

	await executeDiffEdit({
		path: filePath,
		diff: [
			diffBlock('first: OLD_A', 'first: "$&"'),
			diffBlock('second: OLD_B', "second: \"$`$'\""),
		].join('\n\n'),
	});

	t.is(
		await readFile(filePath, 'utf-8'),
		'first: "$&"\nsecond: "$`$\'"\n',
	);
});

// ============================================================================
// CRLF files (#1993)
// ============================================================================

test('diff_edit: multi-line LF block matches a CRLF file', async t => {
	const filePath = await createTestFile('a.txt', 'one\r\ntwo\r\nthree\r\n');

	const result = await executeDiffEdit({
		path: filePath,
		diff: diffBlock('one\ntwo', 'one\nTWO'),
	});

	t.is(await readFile(filePath, 'utf-8'), 'one\r\nTWO\r\nthree\r\n');
	t.regex(result, /Successfully applied 1 diff block/);
});

test('diff_edit: added lines in a CRLF file keep CRLF', async t => {
	const filePath = await createTestFile('b.txt', 'one\r\ntwo\r\nthree\r\n');

	await executeDiffEdit({
		path: filePath,
		diff: [
			diffBlock('one', 'ONE\nONE-b'),
			diffBlock('two\nthree', 'TWO\nTHREE'),
		].join('\n\n'),
	});

	t.is(
		await readFile(filePath, 'utf-8'),
		'ONE\r\nONE-b\r\nTWO\r\nTHREE\r\n',
	);
});

test('diff_edit: ordered blocks on a CRLF file apply block 2 to block 1 output', async t => {
	const content = 'head\r\none\r\ntwo\r\nthree\r\n';
	const filePath = await createTestFile('ordered.txt', content);
	markFileSeenAndVisible(filePath);
	// Block 1 adds lines right above block 2's target. Block 2 is matched in
	// the content block 1 produced, so block 1's added lines must be CRLF too.
	const args = {
		path: projectRelativePath(filePath),
		diff: [
			diffBlock('head\none', 'head\nnew-1\nnew-2\none'),
			diffBlock('one\ntwo\nthree', 'ONE\nTWO\nTHREE'),
		].join('\n'),
	};

	t.deepEqual(await diffEditTool.validator!(args), {valid: true});
	t.is(await readFile(filePath, 'utf-8'), content);
	const result = await executeDiffEdit(args);

	t.is(
		await readFile(filePath, 'utf-8'),
		'head\r\nnew-1\r\nnew-2\r\nONE\r\nTWO\r\nTHREE\r\n',
	);
	t.regex(result, /Successfully applied 2 diff blocks/);
});

test('diff_edit: on a CRLF file, block 1 output that repeats block 2 search is rejected', async t => {
	const content = 'one\r\ntwo\r\nthree\r\n';
	const filePath = await createTestFile('ordered-dup.txt', content);
	markFileSeenAndVisible(filePath);
	// Block 1 writes a second "two\nthree". Once fitted to CRLF it matches
	// block 2's fitted search, so block 2 is ambiguous after block 1.
	const args = {
		path: projectRelativePath(filePath),
		diff: [
			diffBlock('one', 'two\nthree\none'),
			diffBlock('two\nthree', 'TWO\nTHREE'),
		].join('\n'),
	};

	const result = await diffEditTool.validator!(args);
	t.false(result.valid);
	if (!result.valid) {
		t.regex(result.error, /Search block 2 .*after earlier edits/);
	}
	await t.throwsAsync(executeDiffEdit(args), {
		message: /Search block 2 .*after earlier edits/,
	});
	t.is(await readFile(filePath, 'utf-8'), content);
});

test('diff_edit: LF block in the LF region of a mixed file is kept as sent', async t => {
	const filePath = await createTestFile(
		'mixed.txt',
		'a\r\nb\r\nc\r\nd\r\nx\ny\n',
	);

	await executeDiffEdit({
		path: filePath,
		diff: diffBlock('x\ny', 'X\nY'),
	});

	t.is(await readFile(filePath, 'utf-8'), 'a\r\nb\r\nc\r\nd\r\nX\nY\n');
});

test('diff_edit validator: accepts an LF block for a CRLF file', async t => {
	const validator = diffEditTool.validator;
	if (!validator) {
		t.fail('diff_edit validator not defined');
		return;
	}
	const filePath = await createTestFile('c.txt', 'one\r\ntwo\r\nthree\r\n');
	markFileSeenAndVisible(filePath);

	const result = await validator({
		path: projectRelativePath(filePath),
		diff: diffBlock('one\ntwo', 'one\nTWO'),
	});

	t.deepEqual(result, {valid: true});
});

test('diff_edit validator: a missed block on a CRLF file still gives usable recovery evidence', async t => {
	const validator = diffEditTool.validator;
	if (!validator) {
		t.fail('diff_edit validator not defined');
		return;
	}
	const original = 'function run() {\r\n\tstart();\r\n}\r\n';
	const filePath = await createTestFile('d.ts', original);
	markFileSeenAndVisible(filePath);
	const replace = 'function run() {\n\tfinish();\n}';

	const result = await validator({
		path: projectRelativePath(filePath),
		diff: diffBlock('function run() {\n  start();\n}', replace),
	});

	t.false(result.valid);
	if (result.valid) return;
	const recovery = JSON.parse(
		result.error.split('Edit recovery evidence (JSON):\n')[1],
	);
	t.is(recovery.status, 'candidate_found');
	const actualText: string = recovery.candidates[0].actualText;

	await executeDiffEdit({
		path: filePath,
		diff: diffBlock(actualText, replace),
	});

	t.is(
		await readFile(filePath, 'utf-8'),
		'function run() {\r\n\tfinish();\r\n}\r\n',
	);
});

test('diff_edit formatter renders description when provided', async t => {
	const formatter = diffEditTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = await formatter({
		path: 'test.ts',
		diff: sampleDiff,
		description: 'Update constant value to 2.',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Description:/);
	t.regex(output!, /Update constant value to 2\./);
});

test('diff_edit formatter does not render description when omitted', async t => {
	const formatter = diffEditTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = await formatter({
		path: 'test.ts',
		diff: sampleDiff,
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /Description:/);
});

test('diff_edit: throws when mutation firewall blocks test deletion', async t => {
	setFirewallConfig({mode: 'strict', enabled: true});
	const filePath = await createTestFile(
		'math.spec.ts',
		"test('adds numbers', () => {});\ntest('multiplies numbers', () => {});\n",
	);
	markFileSeenAndVisible(filePath);
	const relPath = projectRelativePath(filePath);

	const diff = `<<<<<<< SEARCH
test('adds numbers', () => {});
test('multiplies numbers', () => {});
=======
test('adds numbers', () => {});
>>>>>>> REPLACE`;

	await t.throwsAsync(
		async () => {
			await executeDiffEdit({
				path: relPath,
				diff,
			});
		},
		{message: /\[Mutation Firewall\] Blocked mutation/},
	);

	const content = await readFile(filePath, 'utf-8');
	t.true(content.includes('multiplies numbers'));
});

// ============================================================================
// Line-level visibility across the agent's own edits
// ============================================================================

test.serial('diff_edit: a second edit after a first needs no re-read', async t => {
	const validator = diffEditTool.validator!;
	const lines = Array.from({length: 12}, (_, i) => `line ${i + 1}`);
	const filePath = await createTestFile('multi.txt', `${lines.join('\n')}\n`);
	markFileSeenAndVisible(filePath);
	const path = projectRelativePath(filePath);
	const ctx = {toolCallId: 'test', messages: []};

	// The first edit turns line 2 into three lines, which moves the rest down.
	const first = {path, diff: diffBlock('line 2', 'a\nb\nc')};
	t.deepEqual(await validator(first), {valid: true});
	await diffEditTool.tool.execute!(first, ctx);

	// Line 9 was read earlier and is unchanged, so it can still be edited.
	const second = {path, diff: diffBlock('line 9', 'nine')};
	t.deepEqual(await validator(second), {valid: true});
	await diffEditTool.tool.execute!(second, ctx);

	const content = await readFile(filePath, 'utf-8');
	t.true(content.startsWith('line 1\na\nb\nc\nline 3\n'));
	t.true(content.includes('nine\n'));
});

test.serial('diff_edit: a file changed outside after the read is refused', async t => {
	const validator = diffEditTool.validator!;
	const filePath = await createTestFile('outside.txt', 'one\ntwo\nthree\n');
	markFileSeenAndVisible(filePath);

	// Someone saves the file in an editor while the agent is working.
	await writeFile(filePath, 'one\ntwo\nthree\nfour added outside\n', 'utf-8');

	const result = await validator({
		path: projectRelativePath(filePath),
		diff: diffBlock('two', 'TWO'),
	});
	t.false(result.valid);
	if (!result.valid) t.regex(result.error, /modified externally/);
});

test.serial('diff_edit refuses same-size external edits with restored mtime', async t => {
	const filePath = await createTestFile('same-metadata.txt', 'alpha\nvalue\n');
	const fixedTime = new Date('2020-01-01T00:00:00.000Z');
	await utimes(filePath, fixedTime, fixedTime);
	await readFileTool.tool.execute!(
		{path: projectRelativePath(filePath)},
		{toolCallId: 'test', messages: []},
	);

	await writeFile(filePath, 'omega\nvalue\n', 'utf-8');
	await utimes(filePath, fixedTime, fixedTime);
	const args = {
		path: projectRelativePath(filePath),
		diff: diffBlock('value', 'VALUE'),
	};
	const validation = await diffEditTool.validator!(args);
	t.true(validation.valid);

	await t.throwsAsync(executeDiffEdit(args), {
		message: /changed since it was read/i,
	});
	t.is(await readFile(filePath, 'utf-8'), 'omega\nvalue\n');
});
