import {
	chmod,
	lstat,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rm,
	rename,
	stat,
	symlink,
	utimes,
	writeFile,
} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import stripAnsi from 'strip-ansi';
import {render} from 'ink-testing-library';
import React from 'react';
import {themes} from '../../config/themes.js';
import {
	FILE_READ_PREVIEW_LINES,
	FILE_READ_PREVIEW_THRESHOLD_LINES,
} from '../../constants.js';
import {resolveToolApproval} from '../approval-policy.js';
import {ThemeContext} from '../../hooks/useTheme.js';
import {readFileTool} from '../read-file.js';
import {writeFileTool} from './write-file.js';
import {stringReplaceTool} from './string-replace.js';
import {diffEditTool} from './diff-edit.js';
import {searchFileContentsTool} from '../search-file-contents.js';
import {
	clearReadTracker,
	hasFileSnapshot,
	hasVisibleLines,
	markFileSeenAndVisible,
} from '../runtime/read-tracker.js';
import {readFileTool} from '../read-file.js';
import {withValidation} from '../runtime/tool-validation.js';
import {
	resetSessionCwd,
	setProjectRoot,
	setSessionCwd,
} from '../../services/session-cwd.js';
import {setRenameForTests} from '../../utils/fs/atomic-write.js';
import {
	resetFirewallConfig,
	setFirewallConfig,
} from '../../firewall/mutation-firewall.js';
import {invalidateCache} from '../../utils/fs/file-cache.js';

// ============================================================================
// Test Helpers
// ============================================================================

console.log(`\nwrite-file.spec.tsx – ${React.version}`);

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

let testDir: string;

// Create a temporary directory before each test
test.beforeEach(async () => {
	testDir = await mkdtemp(join(tmpdir(), 'write-file-test-'));
	// Read-before-overwrite state is process-global; reset between serial tests.
	clearReadTracker();
	resetFirewallConfig();
});

// Clean up temporary directory after each test
test.afterEach(async () => {
	if (testDir) {
		await rm(testDir, {recursive: true, force: true});
	}
});

// Helper to execute the write_file tool
async function executeWriteFile(args: {
	path: string;
	content: string;
}): Promise<string> {
	// Most execution tests exercise a write after the normal model workflow has
	// read an existing file. Tests for stale or unread files call the tool
	// directly so they can control exactly when the edit happens.
	if (existsSync(args.path)) {
		try {
			await executeReadFile({path: args.path});
		} catch {
			// Preserve tests that assert how write_file reports an unreadable file.
		}
	}
	return executeWriteFileWithoutRead(args);
}

async function executeWriteFileWithoutRead(args: {
	path: string;
	content: string;
}): Promise<string> {
	// biome-ignore lint/suspicious/noExplicitAny: Tool internals require any
	return await (writeFileTool.tool as any).execute(args, {
		toolCallId: 'test',
		messages: [],
	});
}

async function executeValidatedWriteFile(args: {
	path: string;
	content: string;
}): Promise<string> {
	const handler = withValidation(
		input =>
			(writeFileTool.tool as any).execute(input, {
				toolCallId: 'test',
				messages: [],
			}),
		writeFileTool.validator,
	);
	return await handler(args, {toolCallId: 'test', messages: []});
}

async function executeValidatedStringReplace(args: {
	path: string;
	old_str: string;
	new_str: string;
}): Promise<string> {
	const handler = withValidation(
		input =>
			(stringReplaceTool.tool as any).execute(input, {
				toolCallId: 'test',
				messages: [],
			}),
		stringReplaceTool.validator,
	);
	return await handler(args, {toolCallId: 'test', messages: []});
}

async function executeValidatedDiffEdit(args: {
	path: string;
	diff: string;
}): Promise<string> {
	const handler = withValidation(
		input =>
			(diffEditTool.tool as any).execute(input, {
				toolCallId: 'test',
				messages: [],
			}),
		diffEditTool.validator,
	);
	return await handler(args, {toolCallId: 'test', messages: []});
}

async function executeReadFile(args: {
	path: string;
	start_line?: number;
	end_line?: number;
}): Promise<string> {
	// biome-ignore lint/suspicious/noExplicitAny: Tool internals require any
	return await (readFileTool.tool as any).execute(args, {
		toolCallId: 'test',
		messages: [],
	});
}

async function executeSearchFileContents(args: {query: string; path?: string}): Promise<string> {
	return await searchFileContentsTool.tool.execute!(args, {
		toolCallId: 'test',
		messages: [],
	});
}

// Helper to create a test file
async function createTestFile(
	filename: string,
	content: string,
): Promise<string> {
	const filePath = join(testDir, filename);
	await writeFile(filePath, content, 'utf-8');
	return filePath;
}

// ============================================================================
// Approval Tests
// ============================================================================

const writeArgs = {path: 'test.txt', content: 'test'};

test('write_file requires approval in normal mode', async t => {
	t.true(
		await resolveToolApproval(writeFileTool.name, writeFileTool, writeArgs, {
			mode: 'normal',
		}),
	);
});

test('write_file does NOT require approval in auto-accept mode', async t => {
	t.false(
		await resolveToolApproval(writeFileTool.name, writeFileTool, writeArgs, {
			mode: 'auto-accept',
		}),
	);
});

test('write_file requires approval in plan mode', async t => {
	t.true(
		await resolveToolApproval(writeFileTool.name, writeFileTool, writeArgs, {
			mode: 'plan',
		}),
	);
});

// ============================================================================
// Basic Write Tests
// ============================================================================

test('write_file: create new file', async t => {
	const filePath = join(testDir, 'new.txt');

	const result = await executeWriteFile({
		path: filePath,
		content: 'Hello World\n',
	});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, 'Hello World\n');
	t.true(result.includes('File written successfully'));
});

test('write_file: overwrite existing file', async t => {
	const filePath = await createTestFile('existing.txt', 'Old content\n');

	const result = await executeWriteFile({
		path: filePath,
		content: 'New content\n',
	});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, 'New content\n');
	t.true(result.includes('File overwritten successfully'));
});

test('write_file: overwrites a trailing-newline file after a full read', async t => {
	const filePath = await createTestFile(
		'trailing-newline.txt',
		'line-1\nline-2\n',
	);

	const readResult = await readFileTool.tool.execute!(
		{path: filePath},
		{toolCallId: 'test', messages: []},
	);
	t.is(readResult, 'line-1\nline-2\n');

	const writeResult = await executeWriteFile({
		path: filePath,
		content: 'replacement\n',
	});

	t.true(writeResult.includes('File overwritten successfully'));
	t.is(await readFile(filePath, 'utf-8'), 'replacement\n');
});

test('write_file: write empty file', async t => {
	const filePath = join(testDir, 'empty.txt');

	const result = await executeWriteFile({
		path: filePath,
		content: '',
	});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, '');
	t.true(result.includes('File written successfully'));
});

test('write_file: write multi-line content', async t => {
	const filePath = join(testDir, 'multi.txt');
	const testContent = 'Line 1\nLine 2\nLine 3';

	const result = await executeWriteFile({
		path: filePath,
		content: testContent,
	});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, testContent);
	t.true(result.includes('3 lines'));
});

test('write_file: write large file', async t => {
	const filePath = join(testDir, 'large.txt');
	const largeContent = Array.from({length: 1000}, (_, i) => `Line ${i + 1}`).join(
		'\n',
	);

	const result = await executeWriteFile({
		path: filePath,
		content: largeContent,
	});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, largeContent);
	t.true(result.includes('1000 lines'));
});

test('write_file: preserves exact content including whitespace', async t => {
	const filePath = join(testDir, 'whitespace.txt');
	const testContent = '  indented\n\ttabbed\n  \t  mixed\n';

	await executeWriteFile({
		path: filePath,
		content: testContent,
	});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, testContent);
});

// ============================================================================
// Read-After-Write Verification Tests
// ============================================================================

test('write_file: reports accurate stats without echoing content back', async t => {
	const filePath = join(testDir, 'verify.txt');

	const result = await executeWriteFile({
		path: filePath,
		content: 'Test content\nLine 2',
	});

	// The read-back verifies the write succeeded and produces accurate stats,
	// but the model already has this content (it just sent it as the tool
	// call arguments), so it should not be echoed back in the result.
	t.true(result.includes('2 lines'));
	t.false(result.includes('Test content'));
	t.false(result.includes('File contents after write:'));
});

test('write_file: detects token count', async t => {
	const filePath = join(testDir, 'tokens.txt');
	const content = 'x'.repeat(400); // ~100 tokens

	const result = await executeWriteFile({
		path: filePath,
		content,
	});

	t.true(result.includes('~100 tokens'));
});

// ============================================================================
// Validator Tests
// ============================================================================

test('write_file validator: accepts valid path', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);

		const result = await writeFileTool.validator({
			path: 'valid.txt',
			content: 'test',
		});

		t.true(result.valid);
	} finally {
		process.chdir(originalCwd);
	}
});

test('write_file validator: rejects overwriting an existing unread file', async t => {
	// File exists on disk but has not been read this session.
	await writeFile(join(testDir, 'existing.txt'), 'original\n', 'utf-8');

	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);

		const result = await writeFileTool.validator({
			path: 'existing.txt',
			content: 'replacement',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.true(result.error.includes('already exists'));
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test('write_file validator: allows overwriting an existing file after it is read', async t => {
	await writeFile(join(testDir, 'existing.txt'), 'original\n', 'utf-8');

	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'existing.txt'});

		const result = await writeFileTool.validator({
			path: 'existing.txt',
			content: 'replacement',
		});

		t.true(result.valid);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows overwriting after separate reads cover the whole file', async t => {
	await writeFile(join(testDir, 'ranged.txt'), 'one\ntwo\nthree\n', 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'ranged.txt', start_line: 1, end_line: 2});
		await executeReadFile({path: 'ranged.txt', start_line: 3, end_line: 4});
		t.false(hasFileSnapshot(await realpath(join(testDir, 'ranged.txt'))));

		const args = {
			path: 'ranged.txt',
			content: 'replacement\n',
		};
		await executeValidatedWriteFile(args);
		t.is(await readFile(join(testDir, 'ranged.txt'), 'utf-8'), args.content);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows a follow-up overwrite after string_replace following full ranged reads', async t => {
	const filePath = join(testDir, 'ranged-string-edit.txt');
	await writeFile(filePath, 'one\ntwo\nthree', 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'ranged-string-edit.txt', start_line: 1, end_line: 2});
		await executeReadFile({path: 'ranged-string-edit.txt', start_line: 3, end_line: 3});
		t.false(hasFileSnapshot(await realpath(filePath)));

		await executeValidatedStringReplace({
			path: 'ranged-string-edit.txt',
			old_str: 'two',
			new_str: 'TWO',
		});
		t.false(hasFileSnapshot(await realpath(filePath)));

		await executeValidatedWriteFile({
			path: 'ranged-string-edit.txt',
			content: 'complete replacement\n',
		});
		t.is(await readFile(filePath, 'utf-8'), 'complete replacement\n');
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows a follow-up overwrite after diff_edit following full ranged reads', async t => {
	const filePath = join(testDir, 'ranged-diff-edit.txt');
	await writeFile(filePath, 'one\ntwo\nthree', 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'ranged-diff-edit.txt', start_line: 1, end_line: 2});
		await executeReadFile({path: 'ranged-diff-edit.txt', start_line: 3, end_line: 3});
		t.false(hasFileSnapshot(await realpath(filePath)));

		await executeValidatedDiffEdit({
			path: 'ranged-diff-edit.txt',
			diff: [
				'<<<<<<< SEARCH',
				'two',
				'=======',
				'TWO',
				'>>>>>>> REPLACE',
			].join('\n'),
		});
		t.false(hasFileSnapshot(await realpath(filePath)));

		await executeValidatedWriteFile({
			path: 'ranged-diff-edit.txt',
			content: 'complete replacement\n',
		});
		t.is(await readFile(filePath, 'utf-8'), 'complete replacement\n');
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file keeps full-file visibility after a later ranged read', async t => {
	const filePath = join(testDir, 'write-then-range.txt');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeWriteFileWithoutRead({
			path: 'write-then-range.txt',
			content: 'first\nsecond\nthird\n',
		});
		await executeReadFile({path: 'write-then-range.txt', start_line: 1, end_line: 1});

		t.deepEqual(
			await stringReplaceTool.validator!({
				path: 'write-then-range.txt',
				old_str: 'third',
				new_str: 'THIRD',
			}),
			{valid: true},
		);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows overwriting after reading a large-file preview and remainder', async t => {
	const totalLines = FILE_READ_PREVIEW_THRESHOLD_LINES + 20;
	const content = Array.from({length: totalLines}, (_, index) => `line-${index + 1}`).join('\n');
	await writeFile(join(testDir, 'large-ranged.txt'), content, 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'large-ranged.txt'});
		await executeReadFile({
			path: 'large-ranged.txt',
			start_line: FILE_READ_PREVIEW_LINES + 1,
			end_line: totalLines,
		});
		t.false(hasFileSnapshot(await realpath(join(testDir, 'large-ranged.txt'))));

		const args = {
			path: 'large-ranged.txt',
			content: 'replacement after the full visible read\n',
		};
		await executeValidatedWriteFile(args);
		t.is(await readFile(join(testDir, 'large-ranged.txt'), 'utf-8'), args.content);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('search_file_contents keeps earlier ranged reads visible for a later edit', async t => {
	const filePath = join(testDir, 'ranged-search.txt');
	const lines = Array.from({length: 400}, (_, index) => {
		if (index === 49) return 'SEARCH_MATCH_50';
		if (index === 299) return 'target-line-300';
		return `line-${index + 1}`;
	});
	await writeFile(filePath, lines.join('\n'), 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		setProjectRoot(testDir);
		setSessionCwd(testDir);
		await executeReadFile({path: 'ranged-search.txt', start_line: 1, end_line: 200});
		await executeReadFile({path: 'ranged-search.txt', start_line: 201, end_line: 400});
		const touchedTime = new Date('2035-01-01T00:00:00.000Z');
		await utimes(filePath, touchedTime, touchedTime);
		const search = await executeSearchFileContents({
			query: 'SEARCH_MATCH_50',
			path: 'ranged-search.txt',
		});
		t.true(search.includes('SEARCH_MATCH_50'));
		const currentStats = await lstat(filePath);
		const visibility = hasVisibleLines(filePath, currentStats, [300]);
		t.true(visibility.visible, visibility.error);

		await executeValidatedStringReplace({
			path: 'ranged-search.txt',
			old_str: 'target-line-300',
			new_str: 'updated-line-300',
		});
		t.is((await readFile(filePath, 'utf-8')).split('\n')[299], 'updated-line-300');
	} finally {
		process.chdir(originalCwd);
		resetSessionCwd();
	}
});

test.serial('write_file validator gives the exact range missing after a large-file preview', async t => {
	const totalLines = FILE_READ_PREVIEW_THRESHOLD_LINES + 20;
	const content = Array.from(
		{length: totalLines},
		(_, index) => `line-${index + 1}`,
	).join('\n');
	await writeFile(join(testDir, 'large-partial.txt'), content, 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'large-partial.txt'});

		const result = await writeFileTool.validator!({
			path: 'large-partial.txt',
			content: 'replacement\n',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.regex(
				result.error,
				new RegExp(
					`start_line: ${FILE_READ_PREVIEW_LINES + 1} and end_line: ${totalLines}`,
				),
			);
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file validator: rejects stale content after full ranged reads without a snapshot', async t => {
	const filePath = join(testDir, 'ranged-stale.txt');
	const fixedTime = new Date('2020-01-01T00:00:00.000Z');
	await writeFile(filePath, 'original\nsecond\n', 'utf-8');
	await utimes(filePath, fixedTime, fixedTime);

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'ranged-stale.txt', start_line: 1, end_line: 1});
		await executeReadFile({path: 'ranged-stale.txt', start_line: 2, end_line: 3});
		t.false(hasFileSnapshot(await realpath(filePath)));

		const originalStats = await stat(filePath);
		await writeFile(filePath, 'external\nsecond\n', 'utf-8');
		await utimes(filePath, fixedTime, fixedTime);
		const changedStats = await stat(filePath);
		t.is(changedStats.size, originalStats.size);
		t.is(changedStats.mtimeMs, originalStats.mtimeMs);

		const result = await writeFileTool.validator!({
			path: 'ranged-stale.txt',
			content: 'agent replacement\n',
		});
		t.false(result.valid);
		if (!result.valid) t.regex(result.error, /changed since it was read/);
		const retry = await writeFileTool.validator!({
			path: 'ranged-stale.txt',
			content: 'agent replacement\n',
		});
		t.false(retry.valid);
		t.is(await readFile(filePath, 'utf-8'), 'external\nsecond\n');
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file recreates a file deleted while approval was open after ranged reads', async t => {
	const filePath = join(testDir, 'ranged-deleted.txt');
	await writeFile(filePath, 'first\nsecond\n', 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'ranged-deleted.txt', start_line: 1, end_line: 1});
		await executeReadFile({path: 'ranged-deleted.txt', start_line: 2, end_line: 3});

		const validation = await writeFileTool.validator!({
			path: 'ranged-deleted.txt',
			content: 'agent replacement\n',
		});
		t.true(validation.valid);

		await rm(filePath);
		await executeValidatedWriteFile({
			path: 'ranged-deleted.txt',
			content: 'agent replacement\n',
		});
		t.true(existsSync(filePath));
		t.is(await readFile(filePath, 'utf-8'), 'agent replacement\n');
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows a follow-up overwrite after string_replace', async t => {
	const filePath = join(testDir, 'agent-string-edit.txt');
	await writeFile(filePath, 'first\nsecond\nthird\n', 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'agent-string-edit.txt'});
		t.true(hasFileSnapshot(await realpath(filePath)));
		const edit = {path: 'agent-string-edit.txt', old_str: 'second', new_str: 'updated'};
		const validation = await stringReplaceTool.validator!(edit);
		t.true(validation.valid);
		await (stringReplaceTool.tool as any).execute(edit, {
			toolCallId: 'test',
			messages: [],
		});
		t.true(hasFileSnapshot(await realpath(filePath)));

		const write = {path: 'agent-string-edit.txt', content: 'complete replacement\n'};
		t.true((await writeFileTool.validator!(write)).valid);
		await executeWriteFileWithoutRead(write);
		t.is(await readFile(filePath, 'utf-8'), write.content);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows a follow-up overwrite after diff_edit', async t => {
	const filePath = join(testDir, 'agent-diff-edit.txt');
	await writeFile(filePath, 'first\nsecond\nthird\n', 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'agent-diff-edit.txt'});
		t.true(hasFileSnapshot(await realpath(filePath)));
		const edit = {
			path: 'agent-diff-edit.txt',
			diff: [
				'<<<<<<< SEARCH',
				'second',
				'=======',
				'updated',
				'>>>>>>> REPLACE',
			].join('\n'),
		};
		const validation = await diffEditTool.validator!(edit);
		t.true(validation.valid);
		await (diffEditTool.tool as any).execute(edit, {
			toolCallId: 'test',
			messages: [],
		});
		t.true(hasFileSnapshot(await realpath(filePath)));

		const write = {path: 'agent-diff-edit.txt', content: 'complete replacement\n'};
		t.true((await writeFileTool.validator!(write)).valid);
		await executeWriteFileWithoutRead(write);
		t.is(await readFile(filePath, 'utf-8'), write.content);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows a follow-up overwrite after string_replace creates a file', async t => {
	const filePath = join(testDir, 'created-string-edit.txt');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		const initial = {path: 'created-string-edit.txt', content: 'first\nsecond\n'};
		await executeValidatedWriteFile(initial);

		const edit = {path: initial.path, old_str: 'second', new_str: 'updated'};
		await executeValidatedStringReplace(edit);

		const overwrite = {path: initial.path, content: 'complete replacement\n'};
		await executeValidatedWriteFile(overwrite);
		t.is(await readFile(filePath, 'utf-8'), overwrite.content);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows a follow-up overwrite after diff_edit creates a file', async t => {
	const filePath = join(testDir, 'created-diff-edit.txt');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		const initial = {path: 'created-diff-edit.txt', content: 'first\nsecond\n'};
		await executeValidatedWriteFile(initial);

		const edit = {
			path: initial.path,
			diff: ['<<<<<<< SEARCH', 'second', '=======', 'updated', '>>>>>>> REPLACE'].join('\n'),
		};
		await executeValidatedDiffEdit(edit);

		const overwrite = {path: initial.path, content: 'complete replacement\n'};
		await executeValidatedWriteFile(overwrite);
		t.is(await readFile(filePath, 'utf-8'), overwrite.content);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('string_replace does not promote a partial read to a full-file snapshot', async t => {
	const filePath = join(testDir, 'partial-string-edit.txt');
	await writeFile(filePath, 'first\nsecond\nthird\n', 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'partial-string-edit.txt', start_line: 2, end_line: 2});
		t.false(hasFileSnapshot(await realpath(filePath)));

		const edit = {path: 'partial-string-edit.txt', old_str: 'second', new_str: 'updated'};
		t.true((await stringReplaceTool.validator!(edit)).valid);
		await (stringReplaceTool.tool as any).execute(edit, {
			toolCallId: 'test',
			messages: [],
		});

		t.false(hasFileSnapshot(await realpath(filePath)));
		const overwrite = await writeFileTool.validator!({
			path: 'partial-string-edit.txt',
			content: 'full replacement\n',
		});
		t.false(overwrite.valid);
		if (!overwrite.valid) t.regex(overwrite.error, /haven't read all of its content/);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('diff_edit does not promote a partial read to a full-file snapshot', async t => {
	const filePath = join(testDir, 'partial-diff-edit.txt');
	await writeFile(filePath, 'first\nsecond\nthird\n', 'utf-8');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'partial-diff-edit.txt', start_line: 2, end_line: 2});
		t.false(hasFileSnapshot(await realpath(filePath)));

		const edit = {
			path: 'partial-diff-edit.txt',
			diff: ['<<<<<<< SEARCH', 'second', '=======', 'updated', '>>>>>>> REPLACE'].join('\n'),
		};
		t.true((await diffEditTool.validator!(edit)).valid);
		await (diffEditTool.tool as any).execute(edit, {
			toolCallId: 'test',
			messages: [],
		});

		t.false(hasFileSnapshot(await realpath(filePath)));
		const overwrite = await writeFileTool.validator!({
			path: 'partial-diff-edit.txt',
			content: 'full replacement\n',
		});
		t.false(overwrite.valid);
		if (!overwrite.valid) t.regex(overwrite.error, /haven't read all of its content/);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('string_replace refuses stale partial-read bytes with restored mtime and size', async t => {
	const filePath = join(testDir, 'partial-stale-string-edit.txt');
	const fixedTime = new Date('2020-01-01T00:00:00.000Z');
	await writeFile(filePath, 'first\nsecond\n', 'utf-8');
	await utimes(filePath, fixedTime, fixedTime);
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'partial-stale-string-edit.txt', start_line: 1, end_line: 1});
		t.false(hasFileSnapshot(await realpath(filePath)));

		await writeFile(filePath, 'first\nthird!\n', 'utf-8');
		await utimes(filePath, fixedTime, fixedTime);
		invalidateCache(filePath);

		const edit = {path: 'partial-stale-string-edit.txt', old_str: 'first', new_str: 'FIRST'};
		t.true((await stringReplaceTool.validator!(edit)).valid);
		await t.throwsAsync(
			(stringReplaceTool.tool as any).execute(edit, {
				toolCallId: 'test',
				messages: [],
			}),
			{message: /changed since it was read/},
		);
		t.false(hasFileSnapshot(await realpath(filePath)));
		t.is(await readFile(filePath, 'utf-8'), 'first\nthird!\n');
	} finally {
		process.chdir(originalCwd);
	}
});

(process.platform === 'win32' ? test.skip : test)(
	'write_file validator: rejects a dangling symlink that points outside the project',
	async t => {
		if (!writeFileTool.validator) {
			t.fail('Validator not defined');
			return;
		}

		const outside = await mkdtemp(join(tmpdir(), 'write-file-outside-'));
		const originalCwd = process.cwd();
		try {
			// A cloned repo ships `notes.md -> <outside>/authorized_keys`. The
			// target does not exist yet, so writing through the link creates it.
			await symlink(
				join(outside, 'authorized_keys'),
				join(testDir, 'notes.md'),
			);
			process.chdir(testDir);

			const result = await writeFileTool.validator({
				path: 'notes.md',
				content: 'ssh-ed25519 AAAA attacker',
			});

			t.false(result.valid);
			if (!result.valid) {
				t.regex(result.error, /escapes project directory via symlink/);
			}
		} finally {
			process.chdir(originalCwd);
			await rm(outside, {recursive: true, force: true});
		}
	},
);

test('write_file validator: rejects non-existent parent directory', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);

		const result = await writeFileTool.validator({
			path: 'nonexistent/file.txt',
			content: 'test',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.true(result.error.includes('Parent directory does not exist'));
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test('write_file validator: rejects system-like absolute paths outside the project', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const systemPaths = ['/etc/test.txt', '/sys/test.txt', '/proc/test.txt'];

	for (const path of systemPaths) {
		const result = await writeFileTool.validator({
			path,
			content: 'test',
		});

		t.false(result.valid);
		if (!result.valid) {
			// Containment rejects the absolute path before the system-directory guard runs.
			t.true(result.error.includes('Invalid file path'));
		}
	}
});

// ============================================================================
// Special Content Tests
// ============================================================================

test('write_file: handles special characters', async t => {
	const filePath = join(testDir, 'special.txt');
	const content = 'Special: \n\t"quotes"\n\'apostrophes\'\n\\backslash\n';

	await executeWriteFile({
		path: filePath,
		content,
	});

	const actual = await readFile(filePath, 'utf-8');
	t.is(actual, content);
});

test('write_file: handles unicode', async t => {
	const filePath = join(testDir, 'unicode.txt');
	const content = 'Unicode: 你好世界 🚀 émoji\n';

	await executeWriteFile({
		path: filePath,
		content,
	});

	const actual = await readFile(filePath, 'utf-8');
	t.is(actual, content);
});

// ============================================================================
// Comparison with create_file
// ============================================================================

test('write_file: can overwrite files (unlike create_file)', async t => {
	const filePath = await createTestFile('existing.txt', 'Original\n');

	// write_file should succeed
	await t.notThrowsAsync(async () => {
		await executeWriteFile({
			path: filePath,
			content: 'Overwritten\n',
		});
	});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, 'Overwritten\n');
});

// ============================================================================
// Formatter Tests
// ============================================================================

test('write_file formatter: generates preview for new file', async t => {
	const filePath = join(testDir, 'new.txt');

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const preview = await writeFileTool.formatter({
		path: filePath,
		content: 'Hello World\n',
	});

	// Verify preview is a valid React element
	t.truthy(preview);
	t.truthy(
		preview && typeof preview === 'object' && ('$$typeof' in preview || 'type' in preview),
	);
});

test('write_file formatter: generates result message after execution', async t => {
	const filePath = join(testDir, 'result.txt');

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	// Execute the tool first
	const result = await executeWriteFile({
		path: filePath,
		content: 'Test content\n',
	});

	// Then get the formatter result
	const preview = await writeFileTool.formatter(
		{
			path: filePath,
			content: 'Test content\n',
		},
		result,
	);

	t.truthy(preview);
	t.truthy(
		preview && typeof preview === 'object' && ('$$typeof' in preview || 'type' in preview),
	);
});

test('write_file formatter: handles empty content', async t => {
	const filePath = join(testDir, 'empty.txt');

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const preview = await writeFileTool.formatter({
		path: filePath,
		content: '',
	});

	t.truthy(preview);
	t.truthy(
		preview && typeof preview === 'object' && ('$$typeof' in preview || 'type' in preview),
	);
});

test('write_file formatter: handles file_path parameter', async t => {
	const filePath = join(testDir, 'filepath.txt');

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	// Test with file_path parameter instead of path
	const preview = await writeFileTool.formatter({
		file_path: filePath,
		content: 'Content\n',
	});

	t.truthy(preview);
});

test('write_file formatter: generates preview with large content', async t => {
	const filePath = join(testDir, 'large.txt');
	const largeContent = Array.from({length: 100}, (_, i) => `Line ${i + 1}`).join('\n');

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const preview = await writeFileTool.formatter({
		path: filePath,
		content: largeContent,
	});

	t.truthy(preview);
	t.truthy(
		preview && typeof preview === 'object' && ('$$typeof' in preview || 'type' in preview),
	);
});

// ============================================================================
// Validator Additional Absolute Path Tests
// ============================================================================

test('write_file validator: rejects /etc: an absolute path outside the project', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const result = await writeFileTool.validator({
		path: '/etc/test.conf',
		content: 'test',
	});

	t.false(result.valid);
	if (!result.valid) {
		// Containment rejects the absolute path before the system-directory guard runs.
		t.true(result.error.includes('Invalid file path'));
	}
});

test('write_file validator: rejects /sys: an absolute path outside the project', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const result = await writeFileTool.validator({
		path: '/sys/kernel/test',
		content: 'test',
	});

	t.false(result.valid);
	if (!result.valid) {
		// Containment rejects the absolute path before the system-directory guard runs.
		t.true(result.error.includes('Invalid file path'));
	}
});

test('write_file validator: rejects /proc: an absolute path outside the project', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const result = await writeFileTool.validator({
		path: '/proc/meminfo',
		content: 'test',
	});

	t.false(result.valid);
	if (!result.valid) {
		// Containment rejects the absolute path before the system-directory guard runs.
		t.true(result.error.includes('Invalid file path'));
	}
});

test('write_file validator: rejects /dev: an absolute path outside the project', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const result = await writeFileTool.validator({
		path: '/dev/null',
		content: 'test',
	});

	t.false(result.valid);
	if (!result.valid) {
		// Containment rejects the absolute path before the system-directory guard runs.
		t.true(result.error.includes('Invalid file path'));
	}
});

test('write_file validator: rejects /boot: an absolute path outside the project', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const result = await writeFileTool.validator({
		path: '/boot/config',
		content: 'test',
	});

	t.false(result.valid);
	if (!result.valid) {
		// Containment rejects the absolute path before the system-directory guard runs.
		t.true(result.error.includes('Invalid file path'));
	}
});

test('write_file validator: rejects Windows absolute paths outside the project', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	// Note: This test only works on Windows due to path resolution
	// On Linux/Mac, Windows paths are resolved as relative paths
	const isWindows = process.platform === 'win32';

	if (isWindows) {
		const windowsPaths = [
			'C:\\Windows\\System32\\test.exe',
			'C:\\Program Files\\test.txt',
		];

		for (const path of windowsPaths) {
			const result = await writeFileTool.validator({
				path,
				content: 'test',
			});

			t.false(result.valid);
			if (!result.valid) {
				// Windows absolute paths are rejected by shared path validation.
				t.true(result.error.includes('Invalid file path'));
			}
		}
	} else {
		// On non-Windows, just verify the test would work with proper paths
		t.pass('Skipped on non-Windows platform');
	}
});

// ============================================================================
// Additional Edge Case Tests
// ============================================================================

test('write_file: handles UTF-8 content with unicode', async t => {
	const filePath = join(testDir, 'unicode.txt');
	const content = 'Hello 世界 🚀\nEmoji: 😀😃😄\nAccented: éàüö\n';

	await executeWriteFile({
		path: filePath,
		content,
	});

	const actual = await readFile(filePath, 'utf-8');
	t.is(actual, content);
});

test('write_file: handles binary-like content', async t => {
	const filePath = join(testDir, 'binary.txt');
	const content = '\x00\x01\x02\x03\xff\xfe\xfd';

	await executeWriteFile({
		path: filePath,
		content,
	});

	const actual = await readFile(filePath, 'utf-8');
	t.is(actual, content);
});

test('write_file: handles very long lines', async t => {
	const filePath = join(testDir, 'longlines.txt');
	const longLine = 'x'.repeat(10000);
	const content = `${longLine}\n${longLine}\n`;

	await executeWriteFile({
		path: filePath,
		content,
	});

	const actual = await readFile(filePath, 'utf-8');
	t.is(actual, content);
});

// ============================================================================
// Formatter Tests (Visual Display with Ink)
// ============================================================================

test('write_file formatter: renders file content preview', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: 'test.ts',
		content: 'const x = 1;\nconst y = 2;\n',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /write_file/);
	t.regex(output!, /test\.ts/);
	t.regex(output!, /3 lines/); // Trailing newline creates 3 lines
	t.regex(output!, /File content:/);
});

test('write_file formatter: shows normalized indentation for deeply indented code', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: 'nested.jsx',
		content: '        function Component() {\n          return (\n            <div>Hello</div>\n          );\n        }\n',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	// Should show normalized indentation (leftmost code at column 0)
	t.regex(output!, /write_file/);
	t.regex(output!, /nested\.jsx/);
	t.regex(output!, /6 lines/); // Trailing newline creates 6 lines
});

test('write_file formatter: displays token count', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const content = 'x'.repeat(400); // ~100 tokens

	const element = await formatter({
		path: 'large.txt',
		content,
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /~100 tokens/);
});

test('write_file formatter: handles empty file', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: 'empty.txt',
		content: '',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /write_file/);
	t.regex(output!, /File will be empty/);
});

test('write_file formatter: shows line numbers with content', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: 'numbered.ts',
		content: 'line1\nline2\nline3\n',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	// Strip ANSI codes before regex matching (CI mode adds color codes)
	const plainOutput = stripAnsi(output!);
	// Line numbers should be padded to 4 spaces
	t.regex(plainOutput, /1\s+line1/);
	t.regex(plainOutput, /2\s+line2/);
	t.regex(plainOutput, /3\s+line3/);
});

test('write_file formatter: normalizes tabs to 2 spaces', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: 'tabs.go',
		content: '\t\tfunc main() {\n\t\t\tfmt.Println("hello")\n\t\t}\n',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	// Should normalize tabs to spaces for display
	t.regex(output!, /write_file/);
	t.regex(output!, /tabs\.go/);
	t.regex(output!, /4 lines/); // Trailing newline creates 4 lines
});

// ============================================================================
// Derived-content Guard Tests (PDF/DOCX)
// ============================================================================

test('write_file: refuses a .pdf and leaves the document untouched', async t => {
	const pdfBytes = '%PDF-1.4 fake document bytes';
	const filePath = await createTestFile('doc.pdf', pdfBytes);
	markFileSeenAndVisible(filePath);

	await t.throwsAsync(
		executeWriteFile({path: filePath, content: 'plain transcript text'}),
		{message: /markdown transcript/},
	);

	t.is(await readFile(filePath, 'utf-8'), pdfBytes);
});

test('write_file validator: refuses a .docx path even when the file is new', async t => {
	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);

		const result = await writeFileTool.validator({
			path: 'report.docx',
			content: 'plain transcript text',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.regex(result.error, /markdown transcript/);
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test('write_file formatter: handles JSX with normalized indentation', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: 'component.jsx',
		content: '      export function Button() {\n        return <button>Click me</button>;\n      }\n',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /write_file/);
	t.regex(output!, /component\.jsx/);
	// Indentation should be normalized
});

test('write_file formatter: shows character count', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: 'size.txt',
		content: 'Hello World!', // 12 characters
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /12 characters/);
});

test('write_file formatter: renders syntax highlighting for code', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: 'code.ts',
		content: 'const greeting = "Hello";\nconsole.log(greeting);\n',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /write_file/);
	t.regex(output!, /code\.ts/);
	// Content should be present (syntax highlighting adds ANSI codes)
	t.regex(output!, /greeting/);
});

test('write_file formatter: handles object content (regression test)', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	// Regression: This used to crash with "split is not a function"
	// We cast to any to simulate the runtime behavior where content is an object
	const element = await formatter({
		path: 'manifest.json',
		// biome-ignore lint/suspicious/noExplicitAny: Simulating raw LLM output
		content: {test_id: 1, status: 'success'} as any,
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	// Strip ANSI color codes before regex matching to avoid failures due to syntax highlighting
	const plainOutput = stripAnsi(output!);
	t.regex(plainOutput, /write_file/);
	t.regex(plainOutput, /manifest\.json/);
	// ensureString converts object to JSON string, so we expect the keys to appear
	t.regex(plainOutput, /"test_id":1/);
});

// ============================================================================
// Diff Display Tests (overwriting an existing file shows a real diff)
// ============================================================================

test('write_file formatter: shows a diff against previous content when overwriting an existing file', async t => {
	const filePath = await createTestFile(
		'diff-preview.txt',
		'line one\nline two\nline three\n',
	);

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await writeFileTool.formatter({
		path: filePath,
		content: 'line one\nCHANGED\nline three\n',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = stripAnsi(lastFrame()!);

	t.regex(output, /Diff:\s*\+1\s*-1/);
	t.regex(output, /CHANGED/);
	t.regex(output, /line two/); // removed line is still shown, not just the new content
	t.regex(output, /line one/); // unchanged context is still shown
	t.false(output.includes('File content:'));
});

// ============================================================================
// CRLF line endings (#1964)
// ============================================================================

test('write_file: keeps CRLF line endings when overwriting a CRLF file', async t => {
	const filePath = await createTestFile('crlf.txt', 'one\r\ntwo\r\n');

	await executeWriteFile({path: filePath, content: 'one\ntwo\nthree\n'});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, 'one\r\ntwo\r\nthree\r\n');
});

test('write_file: keeps a UTF-8 BOM when overwriting a BOM file', async t => {
	const filePath = await createTestFile('bom.cs', '\uFEFFclass A {}\r\n');

	await executeWriteFile({path: filePath, content: 'class B {}\n'});

	t.is(await readFile(filePath, 'utf-8'), '\uFEFFclass B {}\r\n');
});

test('write_file: converts mixed content for a CRLF file', async t => {
	const filePath = await createTestFile('crlf-mixed.txt', 'one\r\ntwo\r\n');

	await executeWriteFile({path: filePath, content: 'one\r\ntwo\nthree\n'});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, 'one\r\ntwo\r\nthree\r\n');
});

test('write_file: writes CRLF content to an LF file as sent', async t => {
	const filePath = await createTestFile('lf.txt', 'one\ntwo\n');

	await executeWriteFile({path: filePath, content: 'one\r\ntwo\r\n'});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, 'one\r\ntwo\r\n');
});

test('write_file: writes a new file with the line endings it was given', async t => {
	const filePath = join(testDir, 'new-lf.txt');

	await executeWriteFile({path: filePath, content: 'one\ntwo\n'});

	const content = await readFile(filePath, 'utf-8');
	t.is(content, 'one\ntwo\n');
});

test('write_file formatter: diffs an LF rewrite of a CRLF file by line, not by line ending', async t => {
	const filePath = await createTestFile(
		'crlf-preview.txt',
		'line one\r\nline two\r\nline three\r\n',
	);

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const args = {path: filePath, content: 'line one\nCHANGED\nline three\n'};
	const preview = await writeFileTool.formatter(args);
	const previewOutput = stripAnsi(
		render(<TestThemeProvider>{preview}</TestThemeProvider>).lastFrame()!,
	);
	t.regex(previewOutput, /Diff:\s*\+1\s*-1/);

	const result = await executeWriteFile(args);
	const after = await writeFileTool.formatter(args, result);
	const resultOutput = stripAnsi(
		render(<TestThemeProvider>{after}</TestThemeProvider>).lastFrame()!,
	);
	t.regex(resultOutput, /Diff:\s*\+1\s*-1/);
});

test('write_file formatter: excludes a preserved BOM from the diff', async t => {
	const filePath = await createTestFile(
		'bom-preview.cs',
		'\uFEFFclass A {}\r\nsecond line\r\n',
	);

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await writeFileTool.formatter({
		path: filePath,
		content: 'class B {}\nsecond line\n',
	});
	const output = stripAnsi(
		render(<TestThemeProvider>{element}</TestThemeProvider>).lastFrame()!,
	);

	t.regex(output, /Diff:\s*\+1\s*-1/);
	t.false(output.includes('\uFEFF'));
});

test('write_file formatter: still dumps full content for a brand-new file', async t => {
	const filePath = join(testDir, 'diff-new.txt');

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await writeFileTool.formatter({
		path: filePath,
		content: 'hello\nworld\n',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = stripAnsi(lastFrame()!);

	t.regex(output, /File content:/);
	t.false(output.includes('Diff:'));
});

test('write_file formatter: shows a diff in the post-execution result render even without a preview render (auto-accept/yolo)', async t => {
	const filePath = await createTestFile('diff-result.txt', 'alpha\nbeta\n');

	// Simulate auto-accept/yolo mode, where the tool executes directly without
	// the confirmation UI ever calling the preview-phase formatter first.
	const result = await executeWriteFile({
		path: filePath,
		content: 'alpha\ngamma\n',
	});

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await writeFileTool.formatter(
		{path: filePath, content: 'alpha\ngamma\n'},
		result,
	);

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = stripAnsi(lastFrame()!);

	t.regex(output, /Diff:\s*\+1\s*-1/);
	t.regex(output, /gamma/);
	t.regex(output, /beta/);
});

test('write_file formatter: falls back to a full dump when new content equals the previous content', async t => {
	const filePath = await createTestFile('diff-nochange.txt', 'same\ncontent\n');

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await writeFileTool.formatter({
		path: filePath,
		content: 'same\ncontent\n',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = stripAnsi(lastFrame()!);

	t.regex(output, /File content:/);
	t.false(output.includes('Diff:'));
});

test('write_file formatter: caps a long file at 20 lines', async t => {
	const formatter = writeFileTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const content = Array.from({length: 30}, (_, i) => `line ${i + 1}`).join(
		'\n',
	);
	const element = await formatter({path: 'long.txt', content});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = stripAnsi(lastFrame()!);

	t.regex(output, /line 20/);
	t.notRegex(output, /line 21/);
	t.regex(output, /\+10 more lines/);
});

test('write_file formatter: shows an edit deep in a long file instead of untouched lines', async t => {
	const lines = Array.from({length: 100}, (_, i) => `line ${i + 1}`);
	const filePath = await createTestFile('diff-deep.txt', lines.join('\n'));

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	lines[79] = 'CHANGED';
	const element = await writeFileTool.formatter({
		path: filePath,
		content: lines.join('\n'),
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = stripAnsi(lastFrame()!);

	t.regex(output, /76 unchanged lines/);
	t.regex(output, /-\s*line 80/);
	t.regex(output, /\+\s*CHANGED/);
	t.notRegex(output, /line 1\b/);
	t.notRegex(output, /more lines/);
});

test('write_file formatter: caps a long diff at 20 lines', async t => {
	const oldContent = Array.from({length: 30}, (_, i) => `old ${i + 1}`).join(
		'\n',
	);
	const filePath = await createTestFile('diff-long.txt', oldContent);

	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await writeFileTool.formatter({
		path: filePath,
		content: Array.from({length: 30}, (_, i) => `new ${i + 1}`).join('\n'),
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = stripAnsi(lastFrame()!);

	t.regex(output, /Diff:\s*\+30\s*-30/);
	t.regex(output, /\+40 more lines, 40 changed/);
	t.notRegex(output, /new 30/);
});

test('write_file formatter: renders description when provided', async t => {
	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await writeFileTool.formatter({
		path: 'config.json',
		content: '{\n  "version": 1\n}',
		description: 'Create initial configuration file.',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = stripAnsi(lastFrame()!);

	t.regex(output, /Description:/);
	t.regex(output, /Create initial configuration file\./);
	t.regex(output, /Path:\s*config\.json/);
});

test('write_file formatter: does not render description when omitted', async t => {
	if (!writeFileTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await writeFileTool.formatter({
		path: 'config.json',
		content: '{\n  "version": 1\n}',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = stripAnsi(lastFrame()!);

	t.notRegex(output, /Description:/);
	t.regex(output, /Path:\s*config\.json/);
});

test('write_file: throws when mutation firewall blocks test deletion', async t => {
	setFirewallConfig({mode: 'strict', enabled: true});
	const filePath = await createTestFile(
		'service.spec.ts',
		"test('preserves behavior', () => {});\ntest('old test', () => {});\n",
	);

	await t.throwsAsync(
		async () => {
			await executeWriteFile({
				path: filePath,
				content: "test('preserves behavior', () => {});\n",
			});
		},
		{message: /\[Mutation Firewall\] Blocked mutation/},
	);

	const content = await readFile(filePath, 'utf-8');
	t.true(content.includes('old test'));
});

test('write_file: lenient firewall writes the file and reports the violation in the result', async t => {
	setFirewallConfig({mode: 'lenient', enabled: true});
	const filePath = await createTestFile(
		'service.spec.ts',
		"test('preserves behavior', () => {});\ntest('old test', () => {});\n",
	);

	const result = await executeWriteFile({
		path: filePath,
		content: "test('preserves behavior', () => {});\n",
	});

	t.regex(result, /^File overwritten successfully/);
	t.regex(result, /\[Mutation Firewall\] Warning \(lenient mode/);
	t.regex(result, /protect_test_cases/);
	const content = await readFile(filePath, 'utf-8');
	t.false(content.includes('old test'));
});

test('write_file: fails closed when existing file cannot be read and leaves disk untouched', async t => {
	if (process.platform === 'win32') {
		t.pass('Skipped on Windows: POSIX chmod 000 is not supported');
		return;
	}

	setFirewallConfig({mode: 'strict', enabled: true});
	const filePath = await createTestFile('protected.txt', 'secret original content');
	await chmod(filePath, 0o000);

	try {
		await t.throwsAsync(
			async () => {
				await executeWriteFile({
					path: filePath,
					content: 'overwritten content',
				});
			},
			{message: /\[Mutation Firewall\] Blocked mutation: failed to read existing file/},
		);
	} finally {
		await chmod(filePath, 0o644);
	}

	const content = await readFile(filePath, 'utf-8');
	t.is(content, 'secret original content');
});

// ============================================================================
// Safe Overwrite Tests
// ============================================================================

test.serial('write_file: a failed save leaves the original file untouched', async t => {
	const original = 'print("hello")\n'.repeat(100);
	const filePath = await createTestFile('app.py', original);
	const diskFull = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
	diskFull.code = 'ENOSPC';
	setRenameForTests(async () => {
		throw diskFull;
	});
	try {
		await t.throwsAsync(
			executeWriteFile({path: filePath, content: 'print("bye")\n'}),
			{message: /ENOSPC/},
		);
	} finally {
		setRenameForTests();
	}

	t.is(await readFile(filePath, 'utf-8'), original);
	t.false((await readdir(testDir)).some(name => name.endsWith('.tmp')));
});

test('write_file: overwriting keeps the executable bit and updates a symlink target', async t => {
	if (process.platform === 'win32') {
		t.pass('Skipped on Windows: POSIX modes and symlinks');
		return;
	}
	const script = await createTestFile('run.sh', '#!/bin/sh\necho old\n');
	await chmod(script, 0o755);
	await executeWriteFile({path: script, content: '#!/bin/sh\necho new\n'});
	t.is((await stat(script)).mode & 0o777, 0o755);

	const target = await createTestFile('real.txt', 'old\n');
	const link = join(testDir, 'link.txt');
	await symlink(target, link);
	await executeWriteFile({path: link, content: 'new\n'});
	t.true((await lstat(link)).isSymbolicLink());
	t.is(await readFile(target, 'utf-8'), 'new\n');
});

// ============================================================================
// Encoding Guard Tests
// ============================================================================

// "café" then "old", in Latin-1: the é is a lone E9 byte, not valid UTF-8.
const LATIN1_BYTES = Buffer.from('caf\xe9\nold\n', 'latin1');

test('write_file: refuses to overwrite a Latin-1 file and leaves every byte unchanged', async t => {
	const filePath = join(testDir, 'legacy.txt');
	await writeFile(filePath, LATIN1_BYTES);

	// What the model saw: the é decoded to U+FFFD.
	await t.throwsAsync(
		executeWriteFile({path: filePath, content: 'caf�\nnew\n'}),
		{message: /not valid UTF-8/},
	);

	t.deepEqual(await readFile(filePath), LATIN1_BYTES);
});

test('write_file validator: refuses to overwrite a Latin-1 file', async t => {
	await writeFile(join(testDir, 'legacy.txt'), LATIN1_BYTES);

	if (!writeFileTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		markFileSeenAndVisible('legacy.txt');

		const result = await writeFileTool.validator({
			path: 'legacy.txt',
			content: 'caf�\nnew\n',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.regex(result.error, /not valid UTF-8/);
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test('write_file: still overwrites a UTF-8 file with non-ASCII text', async t => {
	const filePath = await createTestFile('utf8.txt', 'café\nold\n');

	await executeWriteFile({path: filePath, content: 'café\nnew\n'});

	t.is(await readFile(filePath, 'utf-8'), 'café\nnew\n');
});

test('write_file: genuinely new file write succeeds without read failure', async t => {
	const filePath = join(testDir, 'new-file.txt');
	const output = await executeWriteFile({
		path: filePath,
		content: 'brand new content',
	});

	t.truthy(output);
	const content = await readFile(filePath, 'utf-8');
	t.is(content, 'brand new content');
});

// ============================================================================
// Overwriting a file that changed on disk after it was read
// ============================================================================

test.serial('write_file validator: refuses same-size content changes with a restored mtime', async t => {
	const filePath = join(testDir, 'changed-outside.txt');
	await writeFile(filePath, 'original\n', 'utf-8');
	const fixedTime = new Date('2020-01-01T00:00:00.000Z');
	await utimes(filePath, fixedTime, fixedTime);

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'changed-outside.txt'});
		const originalStats = await stat(filePath);

		// Someone saves the file in an editor while the agent is working.
		await writeFile(filePath, 'external\n', 'utf-8');
		await utimes(filePath, fixedTime, fixedTime);
		const changedStats = await stat(filePath);
		t.is(changedStats.size, originalStats.size);
		t.is(changedStats.mtimeMs, originalStats.mtimeMs);

		const result = await writeFileTool.validator!({
			path: 'changed-outside.txt',
			content: 'the agent version',
		});
		t.false(result.valid);
		if (!result.valid) t.regex(result.error, /changed since it was read/);

		// Invalidating the stale snapshot must not let a retry overwrite the
		// external version without a fresh full-file read.
		const retry = await writeFileTool.validator!({
			path: 'changed-outside.txt',
			content: 'the agent version',
		});
		t.false(retry.valid);
		t.is(await readFile(filePath, 'utf-8'), 'external\n');

		t.is(await executeReadFile({path: 'changed-outside.txt'}), 'external\n');
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows a replaced target when its bytes and mtime match', async t => {
	const filePath = join(testDir, 'replaced-target.txt');
	const replacementPath = join(testDir, 'replacement.tmp');
	const fixedTime = new Date('2020-01-01T00:00:00.000Z');
	await writeFile(filePath, 'original\n', 'utf-8');
	await utimes(filePath, fixedTime, fixedTime);

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'replaced-target.txt'});

		await writeFile(replacementPath, 'original\n', 'utf-8');
		await utimes(replacementPath, fixedTime, fixedTime);
		await rename(replacementPath, filePath);

		const result = await writeFileTool.validator!({
			path: 'replaced-target.txt',
			content: 'agent version\n',
		});
		t.true(result.valid);
		await executeValidatedWriteFile({
			path: 'replaced-target.txt',
			content: 'agent version\n',
		});
		t.is(await readFile(filePath, 'utf-8'), 'agent version\n');
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file rechecks the file after approval before overwriting it', async t => {
	const filePath = join(testDir, 'approval-race.txt');
	await writeFile(filePath, 'original\n', 'utf-8');
	const fixedTime = new Date('2020-01-01T00:00:00.000Z');
	await utimes(filePath, fixedTime, fixedTime);

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'approval-race.txt'});

		const validation = await writeFileTool.validator!({
			path: 'approval-race.txt',
			content: 'agent version\n',
		});
		t.true(validation.valid);

		// Model the editor save while the approval prompt is open.
		await writeFile(filePath, 'external\n', 'utf-8');
		await utimes(filePath, fixedTime, fixedTime);

		await t.throwsAsync(
			executeValidatedWriteFile({
				path: 'approval-race.txt',
				content: 'agent version\n',
			}),
			{message: /changed since it was read/},
		);
		t.is(await readFile(filePath, 'utf-8'), 'external\n');
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file refuses to overwrite a path that appeared after approval', async t => {
	const filePath = join(testDir, 'appeared-after-approval.txt');
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		const validation = await writeFileTool.validator!({
			path: 'appeared-after-approval.txt',
			content: 'agent version\n',
		});
		t.true(validation.valid);

		await writeFile(filePath, 'user version\n', 'utf-8');
		await t.throwsAsync(
			executeValidatedWriteFile({
				path: 'appeared-after-approval.txt',
				content: 'agent version\n',
			}),
			{message: /you have not read it this session/i},
		);
		t.is(await readFile(filePath, 'utf-8'), 'user version\n');
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file allows recreating a deleted read target without a retry', async t => {
	const filePath = join(testDir, 'deleted-after-read.txt');
	await writeFile(filePath, 'original\n', 'utf-8');

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'deleted-after-read.txt'});
		await rm(filePath);

		const createWrite = await writeFileTool.validator!({
			path: 'deleted-after-read.txt',
			content: 'replacement\n',
		});
		t.true(createWrite.valid);

		await executeValidatedWriteFile({
			path: 'deleted-after-read.txt',
			content: 'replacement\n',
		});
		t.is(await readFile(filePath, 'utf-8'), 'replacement\n');
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('write_file recreates a file deleted while approval was open', async t => {
	const filePath = join(testDir, 'deleted-during-approval.txt');
	await writeFile(filePath, 'original\n', 'utf-8');

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await executeReadFile({path: 'deleted-during-approval.txt'});

		const validation = await writeFileTool.validator!({
			path: 'deleted-during-approval.txt',
			content: 'replacement\n',
		});
		t.true(validation.valid);

		await rm(filePath);
		await executeValidatedWriteFile({
			path: 'deleted-during-approval.txt',
			content: 'replacement\n',
		});
		t.true(existsSync(filePath));
		t.is(await readFile(filePath, 'utf-8'), 'replacement\n');
	} finally {
		process.chdir(originalCwd);
	}
});
