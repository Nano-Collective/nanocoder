import {mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import {themes} from '../config/themes';
import {
	EMPTY_CONTENT_MARKER,
	FILE_READ_PREVIEW_LINES,
	MAX_LINE_LENGTH_CHARS,
	MAX_TOOL_RESULT_CHARS,
} from '../constants';
import {ThemeContext} from '../hooks/useTheme';
import {MAX_IMAGE_BYTES} from '../input/clipboard-image';
import type {VisualToolOutput} from '../types/core';
import {
	bumpReadContentGeneration,
	clearReadTracker,
	hasSeenFile,
} from './runtime/read-tracker.js';
import {truncateToolResult} from './runtime/truncate-tool-result';
import {readFileTool} from './read-file';

// ============================================================================
// Test Helpers
// ============================================================================

console.log(`\nread-file.spec.tsx – ${React.version}`);

test.beforeEach(() => {
	clearReadTracker();
});

for (const totalLines of [600, 1600]) {
	test.serial(
		`read_file character budget preserves continuation for ${totalLines} wide lines`,
		async t => {
			const dir = mkdtempSync(join(process.cwd(), '.read-budget-'));
			t.teardown(() => rmSync(dir, {recursive: true, force: true}));
			const path = join(dir, 'wide.ts');
			const lines = Array.from(
				{length: totalLines},
				(_, i) => `line-${i + 1}: ${'あ'.repeat(45)}`,
			);
			writeFileSync(path, lines.join('\n'));
			const read = (start_line?: number, end_line?: number) =>
				readFileTool.tool.execute!(
					{path, start_line, end_line},
					{toolCallId: 'test', messages: []},
				);
			const first = await read();
			t.true(typeof first === 'string');
			t.true((first as string).length <= MAX_TOOL_RESULT_CHARS);
			t.is(truncateToolResult(first as string), first);
			t.regex(first as string, /\[Truncated at line/);
			t.is(await read(), first, 'a partial read must not create a full-file stub');
			const pages: string[] = [];
			let page = first as string;
			while (true) {
				t.true(page.length <= MAX_TOOL_RESULT_CHARS);
				t.is(truncateToolResult(page), page);
				const marker = page.indexOf('\n\n[Truncated at line');
				if (marker === -1) {
					pages.push(page);
					break;
				}
				pages.push(page.slice(0, marker));
				const next = Number(/start_line: (\d+)/.exec(page)?.[1]);
				t.true(next > 1 && next <= totalLines);
				page = (await read(next, totalLines)) as string;
			}
			t.is(pages.join('\n'), lines.join('\n'));
		},
	);
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal styling before text-only assertions.
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (value: string) => value.replace(ANSI_RE, '');

// Create a mock theme provider for tests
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

test.serial('read_file character budget also bounds explicit ranges', async t => {
	const dir = mkdtempSync(join(process.cwd(), '.read-range-budget-'));
	t.teardown(() => rmSync(dir, {recursive: true, force: true}));
	const path = join(dir, 'wide.ts');
	const lines = Array.from(
		{length: 600},
		(_, i) => `${i + 1}: ${'x'.repeat(100)}`,
	);
	writeFileSync(path, lines.join('\n'));
	const result = (await readFileTool.tool.execute!(
		{path, start_line: 20, end_line: 590},
		{toolCallId: 'test', messages: []},
	)) as string;
	t.true(result.length <= MAX_TOOL_RESULT_CHARS);
	t.true(result.startsWith(lines[19]));
	t.regex(result, /\[Truncated at line/);
	t.is(truncateToolResult(result), result);
	const lastLine = /Truncated at line (\d+)/.exec(result)?.[1];
	const element = await readFileTool.formatter!(
		{path, start_line: 20, end_line: 590},
		result,
	);
	const {lastFrame} = render(
		<TestThemeProvider>{element}</TestThemeProvider>,
	);
	t.regex(
		stripAnsi(lastFrame() ?? ''),
		new RegExp(`Lines:\\s+20 - ${lastLine} of 600`),
	);
});

// ============================================================================
// Tests for ReadFileFormatter Component Rendering
// ============================================================================

test('ReadFileFormatter renders with path', async t => {
	const testDir = join(process.cwd(), 'test-fmt');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'const x = 1;');

		const formatter = readFileTool.formatter;
		if (!formatter) {
			t.fail('Formatter is not defined');
			return;
		}

		// Relative, as the model usually passes it: the formatter shows the
		// path as given and cuts it at the line end, so an absolute path under
		// a long checkout directory would hide the file name.
		const element = await formatter(
			{path: join('test-fmt', 'test.ts')},
			'const x = 1;',
		);
		const {lastFrame} = render(
			<TestThemeProvider>{element}</TestThemeProvider>,
		);

		const output = lastFrame();
		t.truthy(output);
		t.regex(output!, /read_file/);
		t.regex(stripAnsi(output!), /Path:\s+test-fmt[\\/]test\.ts/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test('ReadFileFormatter shows truncated preview range', async t => {
	const testDir = join(process.cwd(), 'test-read-preview-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const content = Array.from({length: 1600}, (_, index) =>
			`line-${index + 1}`,
		).join('\n');
		writeFileSync(join(testDir, 'large.ts'), content);

		const formatter = readFileTool.formatter;
		if (!formatter) {
			t.fail('Formatter is not defined');
			return;
		}

		const element = await formatter(
			{path: join(testDir, 'large.ts')},
			`line-1\nline-${FILE_READ_PREVIEW_LINES}\n[Truncated at line ${FILE_READ_PREVIEW_LINES} of 1600. Use read_file with start_line: ${FILE_READ_PREVIEW_LINES + 1} and end_line: 1600 to continue.]`,
		);
		const {lastFrame} = render(
			<TestThemeProvider>{element}</TestThemeProvider>,
		);

		const output = lastFrame();
		t.truthy(output);
		t.notRegex(output!, /metadata\s+only/);
		t.regex(stripAnsi(output!), /Lines:\s+1 - 250 of 1600/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test('ReadFileFormatter handles error results gracefully', async t => {
	const formatter = readFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = await formatter(
		{path: 'nonexistent.ts'},
		'Error: File not found',
	);
	const {lastFrame} = render(element);

	const output = lastFrame();
	t.is(output, '');
});

test('ReadFileFormatter displays line range for partial reads', async t => {
	const testDir = join(process.cwd(), 'test-read-range-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			join(testDir, 'test.ts'),
			'line1\nline2\nline3\nline4\nline5',
		);

		const formatter = readFileTool.formatter;
		if (!formatter) {
			t.fail('Formatter is not defined');
			return;
		}

		const element = await formatter(
			{path: join(testDir, 'test.ts'), start_line: 2, end_line: 4},
			'line2\nline3\nline4',
		);
		const {lastFrame} = render(
			<TestThemeProvider>{element}</TestThemeProvider>,
		);

		const output = lastFrame();
		t.truthy(output);
		t.regex(output!, /Lines:/);
		t.regex(output!, /2 - 4/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test('ReadFileFormatter shows the metadata layout for a metadata_only read', async t => {
	const testDir = join(process.cwd(), 'test-metadata-only-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'line1\nline2\nline3');

		const formatter = readFileTool.formatter;
		if (!formatter) {
			t.fail('Formatter is not defined');
			return;
		}

		const element = await formatter(
			{path: join(testDir, 'test.ts'), metadata_only: true},
			'File Information for "test.ts"\n==================================================\n\nType: file\nSize: 18 bytes\nLast Modified: 2026-01-01T00:00:00.000Z\nReadable: yes\nLines: 3\nEstimated Tokens: ~5\nFile Type: TypeScript\nEncoding: UTF-8\n\n[Use read_file to view file contents]\n',
		);
		const {lastFrame} = render(
			<TestThemeProvider>{element}</TestThemeProvider>,
		);

		const output = stripAnsi(lastFrame() ?? '');
		t.regex(output, /\(metadata only\)/);
		t.regex(output, /Total lines:\s+3/);
		t.notRegex(output, /Tokens:/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test('ReadFileFormatter shows the metadata layout for a directory', async t => {
	const testDir = join(process.cwd(), 'test-metadata-only-dir-temp');

	try {
		mkdirSync(testDir, {recursive: true});

		const formatter = readFileTool.formatter;
		if (!formatter) {
			t.fail('Formatter is not defined');
			return;
		}

		const element = await formatter(
			{path: testDir, metadata_only: true},
			'File Information for "test-metadata-only-dir-temp"\n==================================================\n\nType: directory\nSize: 64 bytes\nLast Modified: 2026-01-01T00:00:00.000Z\nNote: Use list_directory tool to see directory contents\n\n[Use read_file to view file contents]\n',
		);
		const {lastFrame} = render(
			<TestThemeProvider>{element}</TestThemeProvider>,
		);

		const output = stripAnsi(lastFrame() ?? '');
		t.regex(output, /\(metadata only\)/);
		t.notRegex(output, /Tokens:/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test('ReadFileFormatter treats a truthy metadata_only string as metadata-only', async t => {
	const testDir = join(process.cwd(), 'test-metadata-only-string-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'line1\nline2');

		const formatter = readFileTool.formatter;
		if (!formatter) {
			t.fail('Formatter is not defined');
			return;
		}

		const element = await formatter(
			{
				path: join(testDir, 'test.ts'),
				metadata_only: 'true' as unknown as boolean,
			},
			'File Information for "test.ts"\n==================================================\n\nType: file\nSize: 12 bytes\nLast Modified: 2026-01-01T00:00:00.000Z\nReadable: yes\nLines: 2\nEstimated Tokens: ~4\nFile Type: TypeScript\nEncoding: UTF-8\n\n[Use read_file to view file contents]\n',
		);
		const {lastFrame} = render(
			<TestThemeProvider>{element}</TestThemeProvider>,
		);

		const output = stripAnsi(lastFrame() ?? '');
		t.regex(output, /\(metadata only\)/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

// ============================================================================
// Tests for read_file Handler - Progressive Disclosure
// ============================================================================

test.serial(
	'read_file returns content directly for files below the preview threshold',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-read-small-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			const content = 'line\n'.repeat(100);
			writeFileSync(join(testDir, 'small.ts'), content);

			const result = await readFileTool.tool.execute!(
				{
					path: join(testDir, 'small.ts'),
				},
				{toolCallId: 'test', messages: []},
			);

			// Should return content without line numbers, not metadata
			t.true(result.includes('line'));
			t.false(result.includes('File:'));
			// Should NOT have line number prefixes
			t.false(/^\s*1:/.test(result));
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'read_file returns content for files below the preview threshold',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-read-below-preview-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			const content = Array.from({length: 400}, (_, index) =>
				`line-${index + 1}`,
			).join('\n');
			writeFileSync(join(testDir, 'medium.ts'), content);

			const result = await readFileTool.tool.execute!(
				{
					path: join(testDir, 'medium.ts'),
				},
				{toolCallId: 'test', messages: []},
			);

			// Files below the preview threshold should be returned in full.
			t.true(result.includes('line-1'));
			t.true(result.includes('line-400'));
			t.false(result.includes('[Truncated'));
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'read_file returns content for files >300 lines with ranges',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-read-large-range-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			const content = 'line\n'.repeat(400);
			writeFileSync(join(testDir, 'large.ts'), content);

			const result = await readFileTool.tool.execute!(
				{
					path: join(testDir, 'large.ts'),
					start_line: 1,
					end_line: 50,
				},
				{toolCallId: 'test', messages: []},
			);

			// Should return content without line numbers
			t.true(result.includes('line'));
			t.false(result.includes('File:'));
			// Should NOT have line number prefixes
			t.false(/^\s*1:/.test(result));
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial('read_file returns a preview for very large files', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-preview-content-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const content = Array.from({length: 1600}, (_, index) =>
			`line-${index + 1}`,
		).join('\n');
		writeFileSync(join(testDir, 'large.ts'), content);

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'large.ts'),
			},
			{toolCallId: 'test', messages: []},
		);

		// The first read should contain usable content and a concise continuation
		// hint instead of generated chunk calls.
		t.true(result.startsWith('line-1\n'));
		t.true(result.includes(`line-${FILE_READ_PREVIEW_LINES}`));
		t.false(result.includes('line-251'));
		t.regex(
			result,
			new RegExp(
				`\\[Truncated at line ${FILE_READ_PREVIEW_LINES} of 1600\\. Use read_file with start_line: ${FILE_READ_PREVIEW_LINES + 1}`,
			),
		);
		t.false(result.includes('Example chunks'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

// ============================================================================
// Tests for read_file Handler - Line Range Reading
// ============================================================================

test.serial('read_file reads specific line range', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-range-specific-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			join(testDir, 'test.ts'),
			'line1\nline2\nline3\nline4\nline5',
		);

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'test.ts'),
				start_line: 2,
				end_line: 4,
			},
			{toolCallId: 'test', messages: []},
		);

		// Should only contain lines 2-4 without line number prefixes
		t.true(result.includes('line2'));
		t.true(result.includes('line3'));
		t.true(result.includes('line4'));
		t.false(result.includes('line1'));
		t.false(result.includes('line5'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file handles start_line only', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-start-only-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			join(testDir, 'test.ts'),
			'line1\nline2\nline3\nline4\nline5',
		);

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'test.ts'),
				start_line: 3,
			},
			{toolCallId: 'test', messages: []},
		);

		// Should read from line 3 to end without line number prefixes
		t.false(result.includes('line1'));
		t.false(result.includes('line2'));
		t.true(result.includes('line3'));
		t.true(result.includes('line5'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file handles end_line only', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-end-only-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			join(testDir, 'test.ts'),
			'line1\nline2\nline3\nline4\nline5',
		);

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'test.ts'),
				end_line: 3,
			},
			{toolCallId: 'test', messages: []},
		);

		// Should read from start to line 3 without line number prefixes
		t.true(result.includes('line1'));
		t.true(result.includes('line3'));
		t.false(result.includes('line4'));
		t.false(result.includes('line5'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file clamps line ranges to file bounds', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-clamp-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'line1\nline2\nline3');

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'test.ts'),
				start_line: 0, // Should clamp to 1
				end_line: 100, // Should clamp to 3
			},
			{toolCallId: 'test', messages: []},
		);

		// Should read entire file without line number prefixes
		t.true(result.includes('line1'));
		t.true(result.includes('line3'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

// ============================================================================
// Tests for read_file Handler - File Type Detection
// ============================================================================

test.serial('read_file detects common file types', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-types-temp');

	try {
		mkdirSync(testDir, {recursive: true});

		const files = {
			'file.ts': 'TypeScript',
			'file.tsx': 'TypeScript React',
			'file.js': 'JavaScript',
			'file.py': 'Python',
			'file.go': 'Go',
			'file.md': 'Markdown',
			'file.json': 'JSON',
		};

		for (const [filename, expectedType] of Object.entries(files)) {
			const content = 'line\n'.repeat(400);
			writeFileSync(join(testDir, filename), content);

			const result = await readFileTool.tool.execute!(
				{
					path: join(testDir, filename),
					metadata_only: true,
				},
				{toolCallId: 'test', messages: []},
			);

			t.regex(
				result,
				new RegExp(`Type: ${expectedType}`),
				`Should detect ${expectedType}`,
			);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

// ============================================================================
// Tests for read_file Validator
// ============================================================================

test.serial('read_file validator rejects nonexistent files', async t => {
	t.timeout(10000);

	const result = await readFileTool.validator!({
		path: '/nonexistent/file.ts',
	});

	t.false(result.valid);
	if (!result.valid) {
		// Path validation rejects absolute paths first
		t.regex(result.error, /Invalid file path/);
	}
});

test.serial('read_file validator accepts valid files', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-validate-temp');
	const originalCwd = process.cwd();

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'content');
		process.chdir(testDir);

		const result = await readFileTool.validator!({
			path: 'test.ts',
		});

		t.true(result.valid);
	} finally {
		process.chdir(originalCwd);
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file validator rejects start_line < 1', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-validate-start-temp');
	const originalCwd = process.cwd();

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'content');
		process.chdir(testDir);

		const result = await readFileTool.validator!({
			path: 'test.ts',
			start_line: 0,
		});

		t.false(result.valid);
		if (!result.valid) {
			t.regex(result.error, /start_line must be >= 1/);
		}
	} finally {
		process.chdir(originalCwd);
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file rejects start_line past EOF without marking the file seen', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-past-eof-temp');
	const filePath = join(testDir, 'ten-lines.txt');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			filePath,
			Array.from({length: 10}, (_, index) => `line-${index + 1}`).join('\n'),
		);

		await t.throwsAsync(
			readFileTool.tool.execute!(
				{path: filePath, start_line: 500},
				{toolCallId: 'test', messages: []},
			),
			{message: /start_line 500 exceeds file length \(10 lines\)/},
		);
		t.false(hasSeenFile(filePath));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file rejects start_line past EOF when the file ends with a newline', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-trailing-newline-temp');
	const filePath = join(testDir, 'two-lines.txt');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(filePath, 'line-1\nline-2\n');

		for (const startLine of [3, 4]) {
			await t.throwsAsync(
				readFileTool.tool.execute!(
					{path: filePath, start_line: startLine},
					{toolCallId: 'test', messages: []},
				),
				{
					message: `start_line ${startLine} exceeds file length (2 lines)`,
				},
			);
			t.false(hasSeenFile(filePath));
		}

		const fullReadPath = join(testDir, 'full-read.txt');
		writeFileSync(fullReadPath, 'line-1\nline-2\n');
		const fullRead = await readFileTool.tool.execute!(
			{path: fullReadPath},
			{toolCallId: 'test', messages: []},
		);
		t.is(fullRead, 'line-1\nline-2\n');

		const finalLinePath = join(testDir, 'final-line.txt');
		writeFileSync(finalLinePath, 'line-1\nline-2\n');
		const finalLine = await readFileTool.tool.execute!(
			{path: finalLinePath, start_line: 2},
			{toolCallId: 'test', messages: []},
		);
		t.is(finalLine, 'line-2\n');
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file validator rejects end_line < start_line', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-validate-range-temp');
	const originalCwd = process.cwd();

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'line1\nline2\nline3');
		process.chdir(testDir);

		const result = await readFileTool.validator!({
			path: 'test.ts',
			start_line: 3,
			end_line: 1,
		});

		t.false(result.valid);
		if (!result.valid) {
			t.regex(result.error, /end_line must be >= start_line/);
		}
	} finally {
		process.chdir(originalCwd);
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file validator clamps end_line to file length', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-validate-length-temp');
	const originalCwd = process.cwd();

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'line1\nline2\nline3');
		process.chdir(testDir);

		const args = {path: 'test.ts', end_line: 100};
		const result = await readFileTool.validator!(args);

		// Validator should accept and clamp end_line instead of rejecting
		t.true(result.valid);
		t.is(args.end_line, 3);
	} finally {
		process.chdir(originalCwd);
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'read_file validator rejects files with minified/binary content',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-read-validate-minified-temp');
		const originalCwd = process.cwd();

		try {
			mkdirSync(testDir, {recursive: true});
			// Create a file with a very long line (>10,000 chars)
			const longLine = 'x'.repeat(15000);
			writeFileSync(join(testDir, 'minified.js'), longLine);
			process.chdir(testDir);

			const result = await readFileTool.validator!({
				path: 'minified.js',
			});

			t.false(result.valid);
			if (!result.valid) {
				t.regex(result.error, /minified or binary content/);
				t.regex(result.error, /15000 characters/);
			}
		} finally {
			process.chdir(originalCwd);
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'read_file validator allows metadata_only for minified files',
	async t => {
		t.timeout(10000);
		const testDir = join(
			process.cwd(),
			'test-read-validate-minified-metadata-temp',
		);
		const originalCwd = process.cwd();

		try {
			mkdirSync(testDir, {recursive: true});
			// Create a file with a very long line (>10,000 chars)
			const longLine = 'x'.repeat(15000);
			writeFileSync(join(testDir, 'minified.js'), longLine);
			process.chdir(testDir);

			const result = await readFileTool.validator!({
				path: 'minified.js',
				metadata_only: true,
			});

			t.true(result.valid);
		} finally {
			process.chdir(originalCwd);
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'read_file validator rejects binary files with a NUL byte even with short lines',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-read-validate-binary-temp');
		const originalCwd = process.cwd();

		try {
			mkdirSync(testDir, {recursive: true});
			// PNG-style bytes in a non-image file, followed by short, newline-separated binary chunks:
			// passes the long-line guard, so only the NUL check can catch it.
			const png = Buffer.from([
				0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00,
				0x0d, 0x49, 0x48, 0x44, 0x52, 0x0a, 0x00, 0x01, 0x02, 0x0a,
			]);
			writeFileSync(join(testDir, 'data.bin'), png);
			process.chdir(testDir);

			const result = await readFileTool.validator!({path: 'data.bin'});

			t.false(result.valid);
			if (!result.valid) {
				t.regex(result.error, /is a binary file/);
				t.regex(result.error, /data\.bin/);
			}
		} finally {
			process.chdir(originalCwd);
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'read_file validator allows metadata_only for binary files',
	async t => {
		t.timeout(10000);
		const testDir = join(
			process.cwd(),
			'test-read-validate-binary-metadata-temp',
		);
		const originalCwd = process.cwd();

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(join(testDir, 'data.bin'), Buffer.from([0x00, 0x01, 0x02]));
			process.chdir(testDir);

			const result = await readFileTool.validator!({
				path: 'data.bin',
				metadata_only: true,
			});

			t.true(result.valid);
		} finally {
			process.chdir(originalCwd);
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial('read_file validator still accepts ordinary text files', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-validate-text-temp');
	const originalCwd = process.cwd();

	try {
		mkdirSync(testDir, {recursive: true});
		// Non-ASCII UTF-8 is text, not binary.
		writeFileSync(join(testDir, 'notes.txt'), 'héllo wörld\n日本語\n');
		process.chdir(testDir);

		const result = await readFileTool.validator!({path: 'notes.txt'});

		t.true(result.valid);
	} finally {
		process.chdir(originalCwd);
		rmSync(testDir, {recursive: true, force: true});
	}
});

// ============================================================================
// Tests for read_file Handler - Error Handling
// ============================================================================

test.serial('read_file throws error for nonexistent file', async t => {
	t.timeout(10000);

	await t.throwsAsync(
		async () => {
			await readFileTool.tool.execute!(
				{
					path: '/nonexistent/file.ts',
				},
				{toolCallId: 'test', messages: []},
			);
		},
		{message: /does not exist/},
	);
});

test.serial('read_file returns empty marker for empty files', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-empty-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'empty.ts'), '');

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'empty.ts'),
			},
			{toolCallId: 'test', messages: []},
		);

		t.is(result, EMPTY_CONTENT_MARKER);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'read_file returns empty marker for empty files with line ranges',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-read-empty-ranges-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(join(testDir, 'empty.ts'), '');

			const result = await readFileTool.tool.execute!(
				{
					path: join(testDir, 'empty.ts'),
					start_line: 1,
					end_line: 10,
				},
				{toolCallId: 'test', messages: []},
			);

			t.is(result, EMPTY_CONTENT_MARKER);
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'read_file metadata_only returns file info for empty files without short-circuiting',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-read-empty-metadata-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(join(testDir, 'empty.ts'), '');

			const result = (await readFileTool.tool.execute!(
				{
					path: join(testDir, 'empty.ts'),
					metadata_only: true,
				},
				{toolCallId: 'test', messages: []},
			)) as string;

			t.true(result.includes('File Information for'));
			t.true(result.includes('Size: 0 bytes'));
			t.false(result.includes(EMPTY_CONTENT_MARKER));
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'read_file handles file containing only newline (non-empty)',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-read-newline-only-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			// File with single newline character - has content (length === 1)
			writeFileSync(join(testDir, 'newline.ts'), '\n');

			const result = await readFileTool.tool.execute!(
				{
					path: join(testDir, 'newline.ts'),
				},
				{toolCallId: 'test', messages: []},
			);

			// Should NOT return empty marker (content.length === 1, not 0)
			// File splits into 2 lines ['', ''] and joining returns '\n'
			t.not(result, EMPTY_CONTENT_MARKER);
			t.is(result, '\n');
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Edge Cases and Stress Tests
// ============================================================================

test.serial('read_file handles files with unicode characters', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-unicode-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			join(testDir, 'unicode.ts'),
			'const greeting = "Hello 世界 🌍";\nconst emoji = "🚀";',
			'utf-8',
		);

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'unicode.ts'),
			},
			{toolCallId: 'test', messages: []},
		);

		t.true(result.includes('世界'));
		t.true(result.includes('🌍'));
		t.true(result.includes('🚀'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file handles files with very long lines', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-long-lines-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const longLine = 'a'.repeat(10000);
		writeFileSync(join(testDir, 'long.ts'), `${longLine}\nshort line`);

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'long.ts'),
			},
			{toolCallId: 'test', messages: []},
		);

		t.true(result.includes('a'.repeat(100))); // Should include long content
		t.true(result.includes('short line'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file handles files with Windows line endings', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-crlf-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'windows.ts'), 'line1\r\nline2\r\nline3');

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'windows.ts'),
			},
			{toolCallId: 'test', messages: []},
		);

		// Should handle CRLF properly - content returned without line numbers
		t.true(result.includes('line1'));
		t.true(result.includes('line2'));
		t.true(result.includes('line3'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file handles files with mixed line endings', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-mixed-endings-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'mixed.ts'), 'line1\nline2\r\nline3\n');

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'mixed.ts'),
			},
			{toolCallId: 'test', messages: []},
		);

		// Should handle mixed line endings
		t.truthy(result);
		t.false(result.includes('Error'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'read_file handles files with special characters in path',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-read-special-path-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			mkdirSync(join(testDir, 'dir-with-dash'), {recursive: true});
			writeFileSync(
				join(testDir, 'dir-with-dash', 'file_with_underscore.ts'),
				'content',
			);

			const result = await readFileTool.tool.execute!(
				{
					path: join(testDir, 'dir-with-dash', 'file_with_underscore.ts'),
				},
				{toolCallId: 'test', messages: []},
			);

			t.truthy(result);
			t.true(result.includes('content'));
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial('read_file handles files without extension', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-no-ext-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const content = 'line\n'.repeat(400);
		writeFileSync(join(testDir, 'Makefile'), content);

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'Makefile'),
			},
			{toolCallId: 'test', messages: []},
		);

		// Files below the preview threshold return their content regardless of
		// whether they have a recognized extension.
		t.true(result.includes('line'));
		t.false(result.includes('[Truncated'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file returns content without line numbers', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-no-linenums-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'line1\nline2\nline3');

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'test.ts'),
			},
			{toolCallId: 'test', messages: []},
		);

		// Content should be returned without line number prefixes
		t.true(result.includes('line1'));
		t.true(result.includes('line2'));
		t.true(result.includes('line3'));
		// Should NOT have line number prefixes like "   1: "
		t.false(/^\s*\d+:/.test(result));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

// ============================================================================
// Tests for read_file Tool Configuration
// ============================================================================

test('read_file tool has correct name', t => {
	t.is(readFileTool.name, 'read_file');
});

test('read_file tool does not require confirmation', t => {
	// Read-only tools default to no approval (see resolveToolApproval).
	t.true(readFileTool.readOnly);
	t.is(readFileTool.approval, undefined);
});

test('read_file tool has handler function', t => {
	t.is(typeof readFileTool.tool.execute, 'function');
});

test('read_file tool has formatter function', t => {
	t.is(typeof readFileTool.formatter, 'function');
});

test('read_file tool has validator function', t => {
	t.is(typeof readFileTool.validator, 'function');
});

// ============================================================================
// Tests for read_file Handler - metadata_only Feature
// ============================================================================

test.serial('read_file metadata_only returns file info without content', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-meta');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'const x = 1;\nconst y = 2;');

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'test.ts'),
				metadata_only: true,
			},
			{toolCallId: 'test', messages: []},
		);

		t.regex(result, /File Information for/);
		t.regex(result, /Type: file/);
		t.regex(result, /Size:/);
		t.regex(result, /Lines:/);
		t.regex(result, /File Type: TypeScript/);
		t.regex(result, /Encoding:/);
		// Should NOT include actual file content
		t.false(result.includes('const x = 1'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file metadata_only does not label a file that is not valid UTF-8 as UTF-8', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-meta-latin1');

	try {
		mkdirSync(testDir, {recursive: true});
		// "café" in Latin-1 (a single E9 byte), then a second line.
		writeFileSync(
			join(testDir, 'legacy.legacy'),
			Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x6f, 0x6c, 0x64, 0x0a]),
		);

		const result = await readFileTool.tool.execute!(
			{path: join(testDir, 'legacy.legacy'), metadata_only: true},
			{toolCallId: 'test', messages: []},
		);

		t.notRegex(result, /Encoding: UTF-8/);
		t.regex(
			result,
			/Encoding: Not valid UTF-8 \(a legacy encoding such as Latin-1, Windows-1252 or Shift-JIS, or binary data\)\n/,
		);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file metadata_only still labels UTF-8 with non-ASCII text as UTF-8', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-meta-utf8');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'notes.txt'), 'café ✓ 日本\n', 'utf-8');

		const result = await readFileTool.tool.execute!(
			{path: join(testDir, 'notes.txt'), metadata_only: true},
			{toolCallId: 'test', messages: []},
		);

		t.regex(result, /Encoding: UTF-8\n/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file metadata_only handles directories', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-meta-dir');

	try {
		mkdirSync(testDir, {recursive: true});
		mkdirSync(join(testDir, 'subdir'), {recursive: true});

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'subdir'),
				metadata_only: true,
			},
			{toolCallId: 'test', messages: []},
		);

		t.regex(result, /Type: directory/);
		t.regex(result, /list_directory/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file metadata_only shows last modified time', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-meta-time');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'test.ts'), 'content');

		const result = await readFileTool.tool.execute!(
			{
				path: join(testDir, 'test.ts'),
				metadata_only: true,
			},
			{toolCallId: 'test', messages: []},
		);

		t.regex(result, /Last Modified:/);
		// ISO format: YYYY-MM-DDTHH:MM:SS
		t.regex(result, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file metadata_only shows converted binary encoding for PDF', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-meta-pdf');

	try {
		mkdirSync(testDir, {recursive: true});
		const pdfContent = `%PDF-1.1
%\xA5\xB1\xEB
1 0 obj
  << /Type /Catalog
     /Pages 2 0 R
  >>
endobj
2 0 obj
  << /Type /Pages
     /Kids [3 0 R]
     /Count 1
     /MediaBox [0 0 300 144]
  >>
endobj
3 0 obj
  <<  /Type /Page
      /Parent 2 0 R
      /Resources
       << /Font
           << /F1
               << /Type /Font
                  /Subtype /Type1
                  /BaseFont /Times-Roman
               >>
           >>
       >>
      /Contents 4 0 R
  >>
endobj
4 0 obj
  << /Length 55 >>
stream
  BT
    /F1 18 Tf
    0 0 Td
    (Hello World) Tj
  ET
endstream
endobj
xref
0 5
0000000000 65535 f 
0000000018 00000 n 
0000000077 00000 n 
0000000178 00000 n 
0000000457 00000 n 
trailer
  <<  /Root 1 0 R
      /Size 5
  >>
startxref
565
%%EOF`;
		writeFileSync(join(testDir, 'test.pdf'), pdfContent);

		const result = (await readFileTool.tool.execute!(
			{
				path: join(testDir, 'test.pdf'),
				metadata_only: true,
			},
			{toolCallId: 'test', messages: []},
		)) as string;

		t.regex(result, /Encoding: Binary \(Converted to Markdown\)/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file metadata_only shows converted binary encoding for DOCX', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-meta-docx');

	try {
		mkdirSync(testDir, {recursive: true});
		const docxBase64 = 'UEsDBBQAAAAAAOtT6lzMVIwQnAEAAJwBAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbDw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04Ij8+PFR5cGVzIHhtbG5zPSJodHRwOi8vc2NoZW1hcy5vcGVueG1sZm9ybWF0cy5vcmcvcGFja2FnZS8yMDA2L2NvbnRlbnQtdHlwZXMiPjxEZWZhdWx0IEV4dGVuc2lvbj0icmVscyIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1wYWNrYWdlLnJlbGF0aW9uc2hpcHMreG1sIi8+PERlZmF1bHQgRXh0ZW5zaW9uPSJ4bWwiIENvbnRlbnRUeXBlPSJhcHBsaWNhdGlvbi94bWwiLz48T3ZlcnJpZGUgUGFydE5hbWU9Ii93b3JkL2RvY3VtZW50LnhtbCIgQ29udGVudFR5cGU9ImFwcGxpY2F0aW9uL3ZuZC5vcGVueG1sZm9ybWF0cy1vZmZpY2Vkb2N1bWVudC53b3JkcHJvY2Vzc2luZ21sLmRvY3VtZW50Lm1haW4reG1sIi8+PC9UeXBlcz5QSwMEFAAAAAAA61PqXDZX3twYAQAAGAEAAAsAAABfcmVscy8ucmVsczw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04Ij8+PFJlbGF0aW9uc2hpcHMgeG1sbnM9Imh0dHA6Ly9zY2hlbWFzLm9wZW54bWxmb3JtYXRzLm9yZy9wYWNrYWdlLzIwMDYvcmVsYXRpb25zaGlwcyI+PFJlbGF0aW9uc2hpcCBJZD0icklkMSIgVHlwZT0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL29mZmljZURvY3VtZW50LzIwMDYvcmVsYXRpb25zaGlwcy9vZmZpY2VEb2N1bWVudCIgVGFyZ2V0PSJ3b3JkL2RvY3VtZW50LnhtbCIvPjwvUmVsYXRpb25zaGlwcz5QSwMEFAAAAAAA61PqXKOp4qS9AAAAvQAAABEAAAB3b3JkL2RvY3VtZW50LnhtbDw/eG1sIHZlcnNpb249IjEuMCIgZW5jb2Rpbmc9IlVURi04Ij8+PHc6ZG9jdW1lbnQgeG1sbnM6dz0iaHR0cDovL3NjaGVtYXMub3BlbnhtbGZvcm1hdHMub3JnL3dvcmRwcm9jZXNzaW5nbWwvMjAwNi9tYWluIj48dzpib2R5Pjx3OnA+PHc6cj48dzp0PkhlbGxvPC93OnQ+PC93OnI+PC93OnA+PC93OmJvZHk+PC93OmRvY3VtZW50PlBLAQIUAxQAAAAAAOtT6lzMVIwQnAEAAJwBAAATAAAAAAAAAAAAAACAAQAAAABbQ29udGVudF9UeXBlc10ueG1sUEsBAhQDFAAAAAAA61PqXDZX3twYAQAAGAEAAAsAAAAAAAAAAAAAAIABzQEAAF9yZWxzLy5yZWxzUEsBAhQDFAAAAAAA61PqXKOp4qS9AAAAvQAAABEAAAAAAAAAAAAAAIABDgMAAHdvcmQvZG9jdW1lbnQueG1sUEsFBgAAAAADAAMAuQAAAPoDAAAAAA==';
		writeFileSync(join(testDir, 'test.docx'), Buffer.from(docxBase64, 'base64'));

		const result = (await readFileTool.tool.execute!(
			{
				path: join(testDir, 'test.docx'),
				metadata_only: true,
			},
			{toolCallId: 'test', messages: []},
		)) as string;

		t.regex(result, /Encoding: Binary \(Converted to Markdown\)/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file stubs a second unchanged read of the same path', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-stub-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const filePath = join(testDir, 'same.ts');
		writeFileSync(filePath, 'const a = 1;\n');

		const first = await readFileTool.tool.execute!(
			{path: filePath},
			{toolCallId: 'test', messages: []},
		);
		t.true(first.includes('const a = 1;'));

		const second = await readFileTool.tool.execute!(
			{path: filePath},
			{toolCallId: 'test', messages: []},
		);
		t.true(second.includes('already in context'));
		t.false(second.includes('const a = 1;'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file returns the body again after the file changes', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-stub-changed-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const filePath = join(testDir, 'changed.ts');
		writeFileSync(filePath, 'first\n');

		await readFileTool.tool.execute!(
			{path: filePath},
			{toolCallId: 'test', messages: []},
		);

		writeFileSync(filePath, 'second\n');
		const now = Date.now() / 1000 + 2;
		utimesSync(filePath, now, now);
		const result = await readFileTool.tool.execute!(
			{path: filePath},
			{toolCallId: 'test', messages: []},
		);
		t.true(result.includes('second'));
		t.false(result.includes('already in context'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file range request is never stubbed as a full-file read', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-stub-range-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const filePath = join(testDir, 'ranged.ts');
		writeFileSync(filePath, 'one\ntwo\nthree\n');

		await readFileTool.tool.execute!(
			{path: filePath},
			{toolCallId: 'test', messages: []},
		);

		const ranged = await readFileTool.tool.execute!(
			{path: filePath, start_line: 2, end_line: 2},
			{toolCallId: 'test', messages: []},
		);
		t.is(ranged, 'two');
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file metadata_only does not create a stub', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-stub-meta-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const filePath = join(testDir, 'meta.ts');
		writeFileSync(filePath, 'visible\n');

		await readFileTool.tool.execute!(
			{path: filePath, metadata_only: true},
			{toolCallId: 'test', messages: []},
		);
		const result = await readFileTool.tool.execute!(
			{path: filePath},
			{toolCallId: 'test', messages: []},
		);
		t.true(result.includes('visible'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file returns the body again after compact generation bump', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-stub-gen-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const filePath = join(testDir, 'gen.ts');
		writeFileSync(filePath, 'keep me\n');

		await readFileTool.tool.execute!(
			{path: filePath},
			{toolCallId: 'test', messages: []},
		);
		bumpReadContentGeneration();
		const result = await readFileTool.tool.execute!(
			{path: filePath},
			{toolCallId: 'test', messages: []},
		);
		t.true(result.includes('keep me'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file returns the new body after a symlinked file target changes', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-stub-symlink-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const targetPath = join(testDir, 'CLAUDE.md');
		const linkPath = join(testDir, 'AGENTS.md');
		writeFileSync(targetPath, 'Build with: npm run build\n');
		symlinkSync('CLAUDE.md', linkPath);

		const first = await readFileTool.tool.execute!(
			{path: linkPath},
			{toolCallId: 'test', messages: []},
		);
		t.true(first.includes('npm run build'));

		// An unchanged target still stubs through the link.
		const second = await readFileTool.tool.execute!(
			{path: linkPath},
			{toolCallId: 'test', messages: []},
		);
		t.true(second.includes('already in context'));

		writeFileSync(targetPath, 'Build with: pnpm build\n');
		const now = Date.now() / 1000 + 2;
		utimesSync(targetPath, now, now);
		const third = await readFileTool.tool.execute!(
			{path: linkPath},
			{toolCallId: 'test', messages: []},
		);
		t.true(third.includes('pnpm build'));
		t.false(third.includes('already in context'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file reports a symlink as missing once its target is deleted', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-stub-dangling-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const targetPath = join(testDir, 'target.md');
		const linkPath = join(testDir, 'link.md');
		writeFileSync(targetPath, 'gone soon\n');
		symlinkSync('target.md', linkPath);

		await readFileTool.tool.execute!(
			{path: linkPath},
			{toolCallId: 'test', messages: []},
		);

		rmSync(targetPath);
		await t.throwsAsync(
			readFileTool.tool.execute!(
				{path: linkPath},
				{toolCallId: 'test', messages: []},
			),
			{message: /does not exist/},
		);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file metadata_only still describes a symlink as a link', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-meta-symlink-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const linkPath = join(testDir, 'dangling.md');
		symlinkSync('missing.md', linkPath);

		const result = await readFileTool.tool.execute!(
			{path: linkPath, metadata_only: true},
			{toolCallId: 'test', messages: []},
		);
		t.regex(result, /Type: symlink/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});


// ============================================================================
// Tests for read_file - image files
// ============================================================================

// A valid 1x1 PNG, small enough to inline.
const TINY_PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64',
);

test.serial('read_file returns an image part for a png file', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-image-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'shot.png'), TINY_PNG);

		const result = (await readFileTool.tool.execute!(
			{path: join(testDir, 'shot.png')},
			{toolCallId: 'test', messages: []},
		)) as VisualToolOutput;

		t.is(result.images.length, 1);
		t.is(result.images[0]?.mediaType, 'image/png');
		t.is(result.images[0]?.data, TINY_PNG.toString('base64'));
		t.true(result.llmContent.includes('shot.png'));
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file matches image extensions case-insensitively', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-image-case-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			join(testDir, 'PHOTO.JPG'),
			Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
		);

		const result = (await readFileTool.tool.execute!(
			{path: join(testDir, 'PHOTO.JPG')},
			{toolCallId: 'test', messages: []},
		)) as VisualToolOutput;

		t.is(result.images[0]?.mediaType, 'image/jpeg');
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file labels an image by its contents, not its extension', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-image-label-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'really-a-png.jpg'), TINY_PNG);

		const result = (await readFileTool.tool.execute!(
			{path: join(testDir, 'really-a-png.jpg')},
			{toolCallId: 'test', messages: []},
		)) as VisualToolOutput;

		t.is(result.images[0]?.mediaType, 'image/png');
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file refuses an image file without image data', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-image-invalid-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const contents = [
			'version https://git-lfs.github.com/spec/v1\noid sha256:4d7a\nsize 12345\n',
			'<!DOCTYPE html><title>404</title>',
			'',
		];
		for (const content of contents) {
			writeFileSync(join(testDir, 'logo.png'), content);
			await t.throwsAsync(
				async () =>
					readFileTool.tool.execute!(
						{path: join(testDir, 'logo.png')},
						{toolCallId: 'test', messages: []},
					),
				{message: /could not be read as an image/},
			);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file sends an image again instead of a repeat-read stub', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-image-repeat-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'shot.png'), TINY_PNG);

		const args = {path: join(testDir, 'shot.png')};
		const options = {toolCallId: 'test', messages: []};
		await readFileTool.tool.execute!(args, options);
		const second = (await readFileTool.tool.execute!(
			args,
			options,
		)) as VisualToolOutput;

		t.is(second.images.length, 1);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file metadata_only on an image still returns text metadata', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-image-meta-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'shot.png'), TINY_PNG);

		const result = await readFileTool.tool.execute!(
			{path: join(testDir, 'shot.png'), metadata_only: true},
			{toolCallId: 'test', messages: []},
		);

		t.is(typeof result, 'string');
		t.regex(result as string, /File Information/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file validator accepts an image that looks like minified text', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-image-validate-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		// No newline for longer than the minified-content limit, as in most
		// binary image data. A text file like this is rejected.
		writeFileSync(
			join(testDir, 'dense.png'),
			Buffer.alloc(MAX_LINE_LENGTH_CHARS + 1, 0x41),
		);
		writeFileSync(
			join(testDir, 'dense.txt'),
			Buffer.alloc(MAX_LINE_LENGTH_CHARS + 1, 0x41),
		);

		const image = await readFileTool.validator!({
			path: join(testDir, 'dense.png'),
		});
		const text = await readFileTool.validator!({
			path: join(testDir, 'dense.txt'),
		});

		t.true(image.valid);
		t.false(text.valid);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file validator rejects an image over the size limit', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-image-toolarge-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'huge.png'), Buffer.alloc(MAX_IMAGE_BYTES + 1));

		const result = await readFileTool.validator!({
			path: join(testDir, 'huge.png'),
		});

		t.false(result.valid);
		if (!result.valid) {
			t.regex(result.error, /limit for images/);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('ReadFileFormatter labels an image read without line or token counts', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-read-image-fmt-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'shot.png'), TINY_PNG);

		const formatter = readFileTool.formatter;
		if (!formatter) {
			t.fail('Formatter is not defined');
			return;
		}

		const element = await formatter(
			{path: join('test-read-image-fmt-temp', 'shot.png')},
			'[image: shot.png]',
		);
		const {lastFrame} = render(
			<TestThemeProvider>{element}</TestThemeProvider>,
		);
		const output = stripAnsi(lastFrame() ?? '');

		t.regex(output, /\(image\)/);
		t.notRegex(output, /Lines:/);
		t.notRegex(output, /Tokens:/);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('read_file rounds fractional line numbers and rejects a negative end_line', async t => {
	const testDir = mkdtempSync(join(process.cwd(), 'test-read-fraction-temp-'));
	try {
		const path = join(testDir, 'a.txt');
		writeFileSync(path, 'one\ntwo\nthree\n');
		t.is(
			await readFileTool.tool.execute!(
				{path, start_line: 1.5, end_line: 2.5},
				{toolCallId: 'test', messages: []},
			),
			'one\ntwo',
		);
		const negative = await readFileTool.validator!({path, end_line: -3});
		t.false(negative.valid);
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});
