import {mkdir, mkdtemp, readFile, rm, utimes, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import {themes} from '../../config/themes.js';
import {MAX_CACHEABLE_FILE_SIZE_BYTES} from '../../constants.js';
import {resolveToolApproval} from '../approval-policy.js';
import {ThemeContext} from '../../hooks/useTheme.js';
import {
	getProjectRoot,
	resetSessionCwd,
	setSessionCwd,
} from '../../services/session-cwd.js';
import {stringReplaceDisplayPath} from './string-replace-preview.js';
import {stringReplaceTool} from './string-replace.js';
import {clearReadTracker, markFileSeenAndVisible} from '../runtime/read-tracker.js';
import {
	resetFirewallConfig,
	setFirewallConfig,
} from '../../firewall/mutation-firewall.js';
import {readFileTool} from '../read-file.js';
import {buildMinimalPdf} from '../../test-utils/minimal-pdf.js';

// ============================================================================
// Test Helpers
// ============================================================================

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal styling before text-only assertions.
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (value: string) => value.replace(ANSI_RE, '');

console.log(`\nstring-replace.spec.tsx – ${React.version}`);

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
	testDir = await mkdtemp(join(tmpdir(), 'string-replace-test-'));
	// Read-before-edit state is process-global; reset it between serial tests
	// so a file "seen" by one test can't authorize an edit in another.
	clearReadTracker();
	resetFirewallConfig();
});

// Clean up temporary directory after each test
test.afterEach(async () => {
	if (testDir) {
		await rm(testDir, {recursive: true, force: true});
	}
});

// Helper to execute the string_replace tool
async function executeStringReplace(args: {
	path: string;
	old_str: string;
	new_str: string;
}): Promise<string> {
	// biome-ignore lint/suspicious/noExplicitAny: Tool internals require any
	return await (stringReplaceTool.tool as any).execute(args, {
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

const replaceArgs = {path: 'test.txt', old_str: 'old', new_str: 'new'};

test('string_replace requires approval in normal mode', async t => {
	t.true(
		await resolveToolApproval(
			stringReplaceTool.name,
			stringReplaceTool,
			replaceArgs,
			{mode: 'normal'},
		),
	);
});

test('string_replace does NOT require approval in auto-accept mode', async t => {
	t.false(
		await resolveToolApproval(
			stringReplaceTool.name,
			stringReplaceTool,
			replaceArgs,
			{mode: 'auto-accept'},
		),
	);
});

test('string_replace requires approval in plan mode', async t => {
	t.true(
		await resolveToolApproval(
			stringReplaceTool.name,
			stringReplaceTool,
			replaceArgs,
			{mode: 'plan'},
		),
	);
});

// ============================================================================
// Basic Replacement Tests
// ============================================================================

test('string_replace: basic single-line replacement', async t => {
	const filePath = await createTestFile(
		'test.txt',
		'Hello World\nGoodbye World\n',
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'Hello World',
		new_str: 'Hi Universe',
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.is(newContent, 'Hi Universe\nGoodbye World\n');
	t.true(result.includes('Successfully replaced'));
});

test('string_replace: multi-line replacement', async t => {
	const filePath = await createTestFile(
		'test.ts',
		'function foo() {\n  return 1;\n}\n',
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'function foo() {\n  return 1;\n}',
		new_str: 'function foo() {\n  return 2;\n}',
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.is(newContent, 'function foo() {\n  return 2;\n}\n');
	t.true(result.includes('Successfully replaced'));
});

test('string_replace: insert content (add lines)', async t => {
	const filePath = await createTestFile(
		'test.ts',
		"import fs from 'fs';\n\nfunction main() {}\n",
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: "import fs from 'fs';\n\nfunction main() {}",
		new_str: "import fs from 'fs';\nimport path from 'path';\n\nfunction main() {}",
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.true(newContent.includes("import path from 'path';"));
	t.true(result.includes('Successfully replaced'));
});

test('string_replace: delete content (remove lines)', async t => {
	const filePath = await createTestFile(
		'test.ts',
		'const x = 1;\nconst unused = 2;\nconst y = 3;\n',
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'const x = 1;\nconst unused = 2;\nconst y = 3;',
		new_str: 'const x = 1;\nconst y = 3;',
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.false(newContent.includes('unused'));
	t.true(result.includes('Successfully replaced'));
});

test('string_replace: replace with empty string (delete)', async t => {
	const filePath = await createTestFile(
		'test.txt',
		'Keep this\nDelete this\nKeep this too\n',
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'Delete this\n',
		new_str: '',
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.is(newContent, 'Keep this\nKeep this too\n');
	t.true(result.includes('Successfully replaced'));
});

// ============================================================================
// Error Handling Tests
// ============================================================================

test('string_replace: error when content not found', async t => {
	const filePath = await createTestFile('test.txt', 'Hello World\n');

	await t.throwsAsync(
		async () => {
			await executeStringReplace({
				path: filePath,
				old_str: 'This does not exist',
				new_str: 'New content',
			});
		},
		{
			message: /Content not found in file/,
		},
	);
});

test('string_replace: error when multiple matches found', async t => {
	const filePath = await createTestFile(
		'test.txt',
		'Hello World\nHello World\n',
	);

	await t.throwsAsync(
		async () => {
			await executeStringReplace({
				path: filePath,
				old_str: 'Hello World',
				new_str: 'Hi Universe',
			});
		},
		{
			message: /Found 2 matches/,
		},
	);
});

test('string_replace: error when file does not exist', async t => {
	await t.throwsAsync(
		async () => {
			await executeStringReplace({
				path: join(testDir, 'nonexistent.txt'),
				old_str: 'old',
				new_str: 'new',
			});
		},
		{
			message: /ENOENT/,
		},
	);
});

test('string_replace: error when old_str is empty', async t => {
	const filePath = await createTestFile('test.txt', 'content\n');

	await t.throwsAsync(
		async () => {
			await executeStringReplace({
				path: filePath,
				old_str: '',
				new_str: 'new',
			});
		},
		{
			message: /old_str cannot be empty/,
		},
	);
});

// ============================================================================
// Context Matching Tests
// ============================================================================

test('string_replace: unique match with surrounding context', async t => {
	const filePath = await createTestFile(
		'test.ts',
		'const a = 1;\nconst b = 2;\nconst c = 3;\n',
	);

	// Include context to make it unique
	const result = await executeStringReplace({
		path: filePath,
		old_str: 'const a = 1;\nconst b = 2;',
		new_str: 'const a = 1;\nconst b = 5;',
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.is(newContent, 'const a = 1;\nconst b = 5;\nconst c = 3;\n');
	t.true(result.includes('Successfully replaced'));
});

test('string_replace: whitespace must match exactly', async t => {
	const filePath = await createTestFile('test.ts', 'function foo() {\n  return 1;\n}\n');

	// This should fail because indentation doesn't match
	await t.throwsAsync(
		async () => {
			await executeStringReplace({
				path: filePath,
				old_str: 'function foo() {\nreturn 1;\n}', // Missing indentation
				new_str: 'function foo() {\n  return 2;\n}',
			});
		},
		{
			message: /Content not found/,
		},
	);
});

// ============================================================================
// Large File Tests
// ============================================================================

test('string_replace: works with large replacements', async t => {
	// Create a large block of text to replace
	const largeOldBlock = Array.from({length: 60}, (_, i) => `line ${i + 1}`).join('\n');
	const largeNewBlock = Array.from({length: 60}, (_, i) => `new line ${i + 1}`).join('\n');

	const filePath = await createTestFile(
		'test.txt',
		`${largeOldBlock}\n`,
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: largeOldBlock,
		new_str: largeNewBlock,
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.true(newContent.includes('new line 1'));
	t.true(newContent.includes('new line 60'));
	t.true(result.includes('Successfully replaced'));
});

test('string_replace: returns only a bounded context window around the edit', async t => {
	const filePath = await createTestFile(
		'large-context.txt',
		Array.from({length: 100}, (_, i) => `line ${i + 1}`).join('\n'),
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'line 50',
		new_str: 'changed line 50',
	});

	t.regex(result, /Updated file context \(lines 30-70 of 100\)/);
	t.true(result.includes('[... lines 1-29 omitted ...]'));
	t.true(result.includes('  30: line 30'));
	t.true(result.includes('  50: changed line 50'));
	t.true(result.includes('  70: line 70'));
	t.true(result.includes('[... lines 71-100 omitted ...]'));
	t.false(result.includes('  29: line 29'));
	t.false(result.includes('  71: line 71'));
});

test('string_replace: clamps context windows at the file boundaries', async t => {
	const filePath = await createTestFile(
		'boundary-context.txt',
		Array.from(
			{length: 45},
			(_, i) => `line ${String(i + 1).padStart(3, '0')}`,
		).join('\n'),
	);

	const startResult = await executeStringReplace({
		path: filePath,
		old_str: 'line 001',
		new_str: 'changed line 001',
	});
	const endResult = await executeStringReplace({
		path: filePath,
		old_str: 'line 045',
		new_str: 'changed line 045',
	});

	t.regex(startResult, /Updated file context \(lines 1-21 of 45\)/);
	t.false(startResult.includes('[... lines 1-'));
	t.true(startResult.includes('[... lines 22-45 omitted ...]'));
	t.regex(endResult, /Updated file context \(lines 25-45 of 45\)/);
	t.true(endResult.includes('[... lines 1-24 omitted ...]'));
	t.false(endResult.includes('[... lines 46-'));
});

test('string_replace: reports the line for inline matches', async t => {
	const filePath = await createTestFile(
		'inline-match.txt',
		'prefix target suffix\nnext line\n',
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'target',
		new_str: 'replacement',
	});

	t.regex(result, /Successfully replaced content at line 1 \(now line 1\)/);
});

// ============================================================================
// Validator Tests
// ============================================================================

test('string_replace validator: accepts valid input', async t => {
	await createTestFile('test.txt', 'Hello World\n');

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		markFileSeenAndVisible('test.txt');

		const result = await stringReplaceTool.validator({
			path: 'test.txt',
			old_str: 'Hello',
			new_str: 'Hi',
		});

		t.true(result.valid);
	} finally {
		process.chdir(originalCwd);
	}
});

test('string_replace validator: rejects non-existent file', async t => {
	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);

		const result = await stringReplaceTool.validator({
			path: 'nonexistent.txt',
			old_str: 'old',
			new_str: 'new',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.true(result.error.includes('does not exist'));
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test('string_replace validator: rejects empty old_str', async t => {
	await createTestFile('test.txt', 'content\n');

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);

		const result = await stringReplaceTool.validator({
			path: 'test.txt',
			old_str: '',
			new_str: 'new',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.true(result.error.includes('cannot be empty'));
		}
	} finally {
		process.chdir(originalCwd);
	}
});

// ============================================================================
// Missing / non-string new_str (malformed model calls)
// ============================================================================

// Runs the validator from inside testDir on a file the model has already read,
// so the call reaches the argument checks rather than the read-before-edit gate.
async function validateSeenFile(args: unknown) {
	const validator = stringReplaceTool.validator;
	if (!validator) throw new Error('Validator not defined');

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		markFileSeenAndVisible('test.txt');
		// biome-ignore lint/suspicious/noExplicitAny: simulating malformed model call
		return await validator(args as any);
	} finally {
		process.chdir(originalCwd);
	}
}

test('string_replace validator: rejects missing new_str', async t => {
	await createTestFile('test.txt', 'alpha\nbeta\n');

	const result = await validateSeenFile({path: 'test.txt', old_str: 'beta'});

	t.false(result.valid);
	if (!result.valid) {
		t.regex(result.error, /new_str/);
	}
});

test('string_replace validator: rejects non-string new_str', async t => {
	await createTestFile('test.txt', 'alpha\nbeta\n');

	for (const new_str of [123, null, {text: 'x'}]) {
		const result = await validateSeenFile({
			path: 'test.txt',
			old_str: 'beta',
			new_str,
		});
		t.false(result.valid, `expected rejection for new_str=${JSON.stringify(new_str)}`);
	}
});

test('string_replace validator: missing new_str on a CRLF file returns an error instead of throwing', async t => {
	await createTestFile('test.txt', 'alpha\r\nbeta\r\n');

	const result = await validateSeenFile({path: 'test.txt', old_str: 'beta'});

	t.false(result.valid);
	if (!result.valid) {
		t.regex(result.error, /new_str/);
	}
});

test('string_replace: execute rejects missing new_str and leaves the file unchanged', async t => {
	const original = 'alpha\nbeta\n';
	const filePath = await createTestFile('test.txt', original);

	await t.throwsAsync(
		async () => {
			// biome-ignore lint/suspicious/noExplicitAny: simulating malformed model call
			await executeStringReplace({path: filePath, old_str: 'beta'} as any);
		},
		{message: /new_str/},
	);

	t.is(await readFile(filePath, 'utf-8'), original);
});

test('string_replace validator: still accepts empty new_str (deletion)', async t => {
	await createTestFile('test.txt', 'alpha\nbeta\n');

	const result = await validateSeenFile({
		path: 'test.txt',
		old_str: 'beta\n',
		new_str: '',
	});

	t.true(result.valid);
});

test('string_replace validator: rejects when content not found', async t => {
	await createTestFile('test.txt', 'Hello World\n');

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		markFileSeenAndVisible('test.txt');

		const result = await stringReplaceTool.validator({
			path: 'test.txt',
			old_str: 'This does not exist',
			new_str: 'new',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.true(result.error.includes('Content not found in file'));
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test('string_replace validator: rejects when multiple matches found', async t => {
	await createTestFile(
		'test.txt',
		'Hello World\nHello World\n',
	);

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		markFileSeenAndVisible('test.txt');

		const result = await stringReplaceTool.validator({
			path: 'test.txt',
			old_str: 'Hello World',
			new_str: 'Hi Universe',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.true(result.error.includes('Found 2 matches'));
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test('string_replace validator: rejects editing a file not read this session', async t => {
	await createTestFile('test.txt', 'Hello World\n');

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		// Note: no markFileSeen — the file has not been read this session.

		const result = await stringReplaceTool.validator({
			path: 'test.txt',
			old_str: 'Hello',
			new_str: 'Hi',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.true(result.error.includes('must read'));
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test('string_replace validator: allows editing after the file is read', async t => {
	await createTestFile('test.txt', 'Hello World\n');

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		// Simulate a prior read_file call against this file.
		markFileSeenAndVisible('test.txt');

		const result = await stringReplaceTool.validator({
			path: 'test.txt',
			old_str: 'Hello',
			new_str: 'Hi',
		});

		t.true(result.valid);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('string_replace validator: still allows edit after a stubbed re-read', async t => {
	await createTestFile('test.txt', 'Hello World\n');

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await readFileTool.tool.execute!(
			{path: 'test.txt'},
			{toolCallId: 'test', messages: []},
		);
		const stub = await readFileTool.tool.execute!(
			{path: 'test.txt'},
			{toolCallId: 'test', messages: []},
		);
		t.true(String(stub).includes('already in context'));

		const result = await stringReplaceTool.validator({
			path: 'test.txt',
			old_str: 'Hello',
			new_str: 'Hi',
		});

		t.true(result.valid);
	} finally {
		process.chdir(originalCwd);
	}
});

// ============================================================================
// Special Character Tests
// ============================================================================

test('string_replace: handles special regex characters', async t => {
	const filePath = await createTestFile(
		'test.txt',
		'const regex = /test.*pattern/;\n',
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'const regex = /test.*pattern/;',
		new_str: 'const regex = /new.*pattern/;',
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.is(newContent, 'const regex = /new.*pattern/;\n');
	t.true(result.includes('Successfully replaced'));
});

test('string_replace: handles quotes and escapes', async t => {
	const filePath = await createTestFile(
		'test.ts',
		'const str = "Hello \\"World\\"";\n',
	);

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'const str = "Hello \\"World\\""',
		new_str: 'const str = "Hi \\"Universe\\""',
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.true(newContent.includes('Hi \\"Universe\\"'));
	t.true(result.includes('Successfully replaced'));
});

// ============================================================================
// Formatter Tests
// ============================================================================

test('string_replace formatter: generates preview for valid replacement', async t => {
	const filePath = await createTestFile(
		'test.ts',
		'const x = 1;\nconst y = 2;\nconst z = 3;\n',
	);

	if (!stringReplaceTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const preview = await stringReplaceTool.formatter({
		path: filePath,
		old_str: 'const x = 1;\nconst y = 2;',
		new_str: 'const x = 1;\nconst y = 5;',
	});

	// Verify preview is a valid React element (truthy, has type property)
	t.truthy(preview);
	// React elements have a $$typeof property or type property
	t.truthy(
		preview && typeof preview === 'object' && ('$$typeof' in preview || 'type' in preview),
	);
});

test('string_replace formatter: generates result message after execution', async t => {
	const filePath = await createTestFile(
		'test.ts',
		'const x = 1;\nconst y = 2;\n',
	);

	if (!stringReplaceTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'const x = 1;',
		new_str: 'const x = 10;',
	});

	const preview = await stringReplaceTool.formatter(
		{
			path: filePath,
			old_str: 'const x = 1;',
			new_str: 'const x = 10;',
		},
		result,
	);

	t.truthy(preview);
	t.truthy(
		preview && typeof preview === 'object' && ('$$typeof' in preview || 'type' in preview),
	);
});

test('string_replace formatter: shows error for content not found', async t => {
	const filePath = await createTestFile('test.txt', 'Hello World\n');

	if (!stringReplaceTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const preview = await stringReplaceTool.formatter({
		path: filePath,
		old_str: 'This does not exist',
		new_str: 'New content',
	});

	// Should return a React element with error content
	t.truthy(preview);
	t.truthy(
		preview && typeof preview === 'object' && ('$$typeof' in preview || 'type' in preview),
	);
});

test('string_replace formatter: shows error for multiple matches', async t => {
	const filePath = await createTestFile(
		'test.txt',
		'Hello World\nHello World\n',
	);

	if (!stringReplaceTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const preview = await stringReplaceTool.formatter({
		path: filePath,
		old_str: 'Hello World',
		new_str: 'Hi Universe',
	});

	t.truthy(preview);
	t.truthy(
		preview && typeof preview === 'object' && ('$$typeof' in preview || 'type' in preview),
	);
});

test('string_replace formatter: handles file read errors gracefully', async t => {
	if (!stringReplaceTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const preview = await stringReplaceTool.formatter({
		path: join(testDir, 'nonexistent.txt'),
		old_str: 'old',
		new_str: 'new',
	});

	t.truthy(preview);
	t.truthy(
		preview && typeof preview === 'object' && ('$$typeof' in preview || 'type' in preview),
	);
});

// ============================================================================
// Validator Additional Error Handling Tests
// ============================================================================

test('string_replace validator: handles file read errors', async t => {
	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	// Create a file but make it unreadable
	const filePath = await createTestFile('test.txt', 'content\n');

	// Mock getCachedFileContent to throw an error
	const originalCache = await import('../../utils/fs/file-cache.js');
	const mockError = new Error('EACCES: permission denied');

	// Since we can't easily mock the file cache, we'll test with an invalid path
	// that causes the file read to fail in a different way
	const result = await stringReplaceTool.validator({
		path: join(testDir, 'nonexistent.txt'),
		old_str: 'old',
		new_str: 'new',
	});

	t.false(result.valid);
	if (!result.valid) {
		t.true(result.error.includes('does not exist') || result.error.includes('⚒'));
	}
});

test('string_replace validator: handles file content access errors', async t => {
	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	// Use a directory path instead of a file path to trigger a different error
	const result = await stringReplaceTool.validator({
		path: testDir, // Directory, not a file
		old_str: 'old',
		new_str: 'new',
	});

	// Should fail because it's a directory, not a file
	t.false(result.valid);
});

// ============================================================================
// Formatter Tests (Visual Display with Ink)
// ============================================================================

test('string_replace formatter: renders preview with basic replacement', async t => {
	const filePath = await createTestFile(
		'test.ts',
		'const x = 1;\nconst y = 2;\nconst z = 3;\n',
	);

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: 'const y = 2;',
		new_str: 'const y = 5;',
	});
	
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /string_replace/);
	t.regex(output!, /Path:/);
	t.regex(output!, /Replacing 1 line/);
});

test('string_replace formatter: preview follows the session cwd', async t => {
	const root = await mkdtemp(join(tmpdir(), 'string-replace-cwd-'));
	const sub = join(root, 'sub');
	await mkdir(sub);
	await writeFile(join(root, 'note.txt'), 'launch text\n', 'utf-8');
	await writeFile(join(sub, 'note.txt'), 'session text\n', 'utf-8');
	setSessionCwd(sub);
	try {
		const formatter = stringReplaceTool.formatter;
		if (!formatter) {
			t.fail('Formatter not defined');
			return;
		}
		const element = await formatter({
			path: 'note.txt',
			old_str: 'session text',
			new_str: 'edited text',
		});
		const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
		const output = lastFrame() ?? '';
		t.regex(output, /Replacing 1 line/);
		t.false(/Content not found/.test(output));
	} finally {
		resetSessionCwd();
		await rm(root, {recursive: true, force: true});
	}
});

test('string_replace preview labels the file the session cwd resolves to', async t => {
	// Inside the project: relative to the project root, so a `cd sub` edit of
	// `note.txt` reads as `sub/note.txt`, not as the root's `note.txt`.
	setSessionCwd(join(getProjectRoot(), 'source'));
	try {
		t.is(stringReplaceDisplayPath('note.txt'), join('source', 'note.txt'));
	} finally {
		resetSessionCwd();
	}
	// Outside the project: absolute.
	const outside = await mkdtemp(join(tmpdir(), 'string-replace-outside-'));
	setSessionCwd(outside);
	try {
		t.is(stringReplaceDisplayPath('note.txt'), join(outside, 'note.txt'));
	} finally {
		resetSessionCwd();
		await rm(outside, {recursive: true, force: true});
	}
});

test('string_replace formatter: says when the line cap hides edits', async t => {
	const oldLines = Array.from({length: 25}, (_, i) => `old line ${i + 1}`);
	const filePath = await createTestFile(
		'long-replace.txt',
		[...oldLines, 'tail 1', 'tail 2', 'tail 3'].join('\n'),
	);

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: oldLines.join('\n'),
		new_str: Array.from({length: 25}, (_, i) => `NEW_${i + 1}`).join('\n'),
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	t.regex(lastFrame()!, /more lines, \d+ changed/);
});

test('string_replace formatter: shows normalized indentation for deeply indented code', async t => {
	const filePath = await createTestFile(
		'nested.tsx',
		'      function Component() {\n        return (\n          <div>\n            <button>Click</button>\n          </div>\n        );\n      }\n',
	);

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: '            <button>Click</button>',
		new_str: '            <button>Submit</button>',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	// Should show normalized indentation (not the original deep nesting)
	// The leftmost code should start at column 0 after line numbers
	t.regex(output!, /string_replace/);
	t.regex(output!, /Path:/);
});

test('string_replace formatter: shows context before and after', async t => {
	const filePath = await createTestFile(
		'context.ts',
		'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\n',
	);

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: 'line5',
		new_str: 'CHANGED',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	// Should show context lines (3 before, 3 after)
	t.regex(output!, /line2/);
	t.regex(output!, /line3/);
	t.regex(output!, /line4/);
	t.regex(output!, /line6/);
	t.regex(output!, /line7/);
	t.regex(output!, /line8/);
});

test('string_replace formatter: displays error when content not found', async t => {
	const filePath = await createTestFile('test.txt', 'Hello World\n');

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: 'Does not exist',
		new_str: 'New',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /Error.*Content not found/);
});

test('string_replace formatter: displays error when multiple matches', async t => {
	const filePath = await createTestFile(
		'duplicate.txt',
		'foo\nfoo\nfoo\n',
	);

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: 'foo',
		new_str: 'bar',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /Error.*Found 3 matches/);
	t.regex(output!, /Add more surrounding context/);
});

test('string_replace formatter: shows success after execution', async t => {
	const filePath = await createTestFile('test.txt', 'old content\n');

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	// First execute the replacement
	await executeStringReplace({
		path: filePath,
		old_str: 'old content',
		new_str: 'new content',
	});

	// Then render the result state
	const element = await formatter(
		{
			path: filePath,
			old_str: 'old content',
			new_str: 'new content',
		},
		'Successfully replaced content at line 1',
	);

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /string_replace/);
	t.regex(output!, /Replace completed/);
});

test('string_replace formatter: handles multi-line replacements', async t => {
	const filePath = await createTestFile(
		'multi.ts',
		'function old() {\n  return 1;\n}\n',
	);

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: 'function old() {\n  return 1;\n}',
		new_str: 'function new() {\n  return 2;\n  return 3;\n}',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	t.regex(output!, /Replacing 3 lines with 4 lines/);
});

test('string_replace formatter: normalizes tabs to 2 spaces', async t => {
	const filePath = await createTestFile(
		'tabs.ts',
		'\t\tfunction test() {\n\t\t\treturn 1;\n\t\t}\n',
	);

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: '\t\t\treturn 1;',
		new_str: '\t\t\treturn 2;',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();

	t.truthy(output);
	// Should normalize tabs to spaces for display
	t.regex(output!, /string_replace/);
	t.regex(output!, /Path:/);
});

// ============================================================================
// Literal Replacement Tests
// ============================================================================

// `$$`, `$&`, "$`" and `$'` are ordinary characters in shell scripts,
// Makefiles and CI YAML, but they are substitution tokens to
// String.prototype.replace. The replacement must land byte for byte.
const DOLLAR_TOKENS = 'echo "pid=$$ match=$& pre=$` post=$\'"';

test('string_replace: writes $ substitution tokens literally', async t => {
	const filePath = await createTestFile(
		'dollars.sh',
		'#!/bin/sh\necho "old"\nexit 0\n',
	);

	await executeStringReplace({
		path: filePath,
		old_str: 'echo "old"',
		new_str: DOLLAR_TOKENS,
	});

	t.is(
		await readFile(filePath, 'utf-8'),
		`#!/bin/sh\n${DOLLAR_TOKENS}\nexit 0\n`,
	);
});

test('string_replace: $` and $\' do not splice the rest of the file in', async t => {
	const filePath = await createTestFile(
		'halves.txt',
		'BEFORE\nTARGET\nAFTER\n',
	);

	await executeStringReplace({
		path: filePath,
		old_str: 'TARGET',
		new_str: "$`$'",
	});

	const newContent = await readFile(filePath, 'utf-8');
	t.is(newContent, "BEFORE\n$`$'\nAFTER\n");
	t.false(newContent.includes('BEFORE\nBEFORE'));
});

test('string_replace: $ tokens in old_str still match and are removable', async t => {
	const filePath = await createTestFile(
		'makefile',
		'all:\n\t@echo $$HOME $(shell pwd)\n',
	);

	await executeStringReplace({
		path: filePath,
		old_str: '@echo $$HOME $(shell pwd)',
		new_str: '@echo $$PWD',
	});

	t.is(await readFile(filePath, 'utf-8'), 'all:\n\t@echo $$PWD\n');
});

// ============================================================================
// Derived-content Guard Tests (PDF/DOCX)
// ============================================================================

test('string_replace: refuses a .pdf and leaves the document untouched', async t => {
	const pdfBytes = '%PDF-1.4 fake document bytes';
	const filePath = await createTestFile('doc.pdf', pdfBytes);

	await t.throwsAsync(
		executeStringReplace({
			path: filePath,
			old_str: 'wordCount',
			new_str: 'pageCount',
		}),
		{message: /markdown transcript/},
	);

	t.is(await readFile(filePath, 'utf-8'), pdfBytes);
});

test('string_replace: the reported issue repro leaves the PDF intact', async t => {
	// Verbatim reproduction from #1058: read the PDF, then replace a token that
	// exists only in the transcript the read returned. Before the fix this
	// reported success and left 50 bytes of markdown where the document was.
	const filePath = join(testDir, 'doc.pdf');
	const originalBytes = buildMinimalPdf('Hello World');
	await writeFile(filePath, originalBytes);

	// biome-ignore lint/suspicious/noExplicitAny: Tool internals require any
	const transcript = (await (readFileTool.tool as any).execute(
		{path: filePath},
		{toolCallId: 'test', messages: []},
	)) as string;

	// The read really did hand back a transcript, so the premise holds.
	t.regex(transcript, /wordCount/);
	t.false(transcript.startsWith('%PDF-'));

	await t.throwsAsync(
		executeStringReplace({
			path: filePath,
			old_str: 'wordCount',
			new_str: 'pageCount',
		}),
		{message: /markdown transcript/},
	);

	const afterBytes = await readFile(filePath);
	t.deepEqual(afterBytes, originalBytes);
	t.is(afterBytes.subarray(0, 5).toString('latin1'), '%PDF-');
});

test('string_replace validator: refuses a .docx path', async t => {
	await createTestFile('spec.docx', 'PK fake docx bytes');

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		markFileSeenAndVisible('spec.docx');

		const result = await stringReplaceTool.validator({
			path: 'spec.docx',
			old_str: 'fake',
			new_str: 'real',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.regex(result.error, /markdown transcript/);
		}
	} finally {
		process.chdir(originalCwd);
	}
});

// ============================================================================
// Encoding Guard Tests (#1854)
// ============================================================================

// "café" then "old", in Latin-1: the é is a lone E9 byte, not valid UTF-8.
const LATIN1_BYTES = Buffer.from('caf\xe9\nold\n', 'latin1');

test('string_replace: refuses a Latin-1 file and leaves every byte unchanged', async t => {
	const filePath = join(testDir, 'legacy.txt');
	await writeFile(filePath, LATIN1_BYTES);

	await t.throwsAsync(
		executeStringReplace({path: filePath, old_str: 'old', new_str: 'new'}),
		{message: /not valid UTF-8/},
	);

	t.deepEqual(await readFile(filePath), LATIN1_BYTES);
});

test('string_replace: refuses a Latin-1 file too large for the file cache', async t => {
	// Over the cache's single-file limit, so the read is never cached.
	const bytes = Buffer.concat([
		Buffer.alloc(MAX_CACHEABLE_FILE_SIZE_BYTES + 1024, 'x'),
		Buffer.from('\n', 'latin1'),
		LATIN1_BYTES,
	]);
	const filePath = join(testDir, 'large-legacy.txt');
	await writeFile(filePath, bytes);

	await t.throwsAsync(
		executeStringReplace({path: filePath, old_str: 'old', new_str: 'new'}),
		{message: /not valid UTF-8/},
	);

	// Buffer.equals, not deepEqual: AVA's deep diff is slow on megabytes.
	t.true((await readFile(filePath)).equals(bytes), 'bytes unchanged');
});

test('string_replace: refuses Windows-1252 and Shift-JIS files too', async t => {
	const files = {
		// Windows-1252 curly quotes (93, 94) around "old".
		'cp1252.txt': Buffer.from([0x93, 0x6f, 0x6c, 0x64, 0x94, 0x0a]),
		// "日本" in Shift-JIS, then "old".
		'sjis.txt': Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x0a, 0x6f, 0x6c, 0x64]),
	};
	for (const [name, bytes] of Object.entries(files)) {
		const filePath = join(testDir, name);
		await writeFile(filePath, bytes);

		await t.throwsAsync(
			executeStringReplace({path: filePath, old_str: 'old', new_str: 'new'}),
			{message: /not valid UTF-8/},
			name,
		);
		t.deepEqual(await readFile(filePath), bytes, name);
	}
});

test('string_replace validator: refuses a Latin-1 file', async t => {
	await writeFile(join(testDir, 'legacy.txt'), LATIN1_BYTES);

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		markFileSeenAndVisible('legacy.txt');

		const result = await stringReplaceTool.validator({
			path: 'legacy.txt',
			old_str: 'old',
			new_str: 'new',
		});

		t.false(result.valid);
		if (!result.valid) {
			t.regex(result.error, /not valid UTF-8/);
		}
	} finally {
		process.chdir(originalCwd);
	}
});

test('string_replace: edits a UTF-8 file with non-ASCII text and keeps other lines byte for byte', async t => {
	const filePath = await createTestFile('utf8.txt', 'café ✓ 日本\nold\n');

	await executeStringReplace({path: filePath, old_str: 'old', new_str: 'new'});

	t.deepEqual(
		await readFile(filePath),
		Buffer.from('café ✓ 日本\nnew\n', 'utf-8'),
	);
});

test('string_replace: edits a UTF-8 file with a BOM and keeps the BOM', async t => {
	const filePath = join(testDir, 'bom.txt');
	await writeFile(filePath, Buffer.from('﻿old\n', 'utf-8'));

	await executeStringReplace({path: filePath, old_str: 'old', new_str: 'new'});

	t.deepEqual(
		await readFile(filePath),
		Buffer.from([0xef, 0xbb, 0xbf, 0x6e, 0x65, 0x77, 0x0a]),
	);
});

test('string_replace: numbered group tokens stay literal', async t => {
	const filePath = await createTestFile('groups.sh', 'run "old"\n');

	await executeStringReplace({
		path: filePath,
		old_str: 'run "old"',
		new_str: 'printf "%s\n" "$1" "$2" "$<" "$@"',
	});

	t.is(
		await readFile(filePath, 'utf-8'),
		'printf "%s\n" "$1" "$2" "$<" "$@"\n',
	);
});

test('string_replace: formatter renders description when provided', async t => {
	const filePath = await createTestFile(
		'desc-test.txt',
		'line one\nline two\nline three\n',
	);

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: 'line two',
		new_str: 'line 2',
		description: 'Replace two as 2 as user requests using digits for numbers.',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();
	t.regex(output!, /Description:/);
	t.regex(output!, /Replace two as 2 as user requests/);
});

test('string_replace: formatter does not render description when omitted', async t => {
	const filePath = await createTestFile(
		'desc-test-omitted.txt',
		'line one\nline two\nline three\n',
	);

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: 'line two',
		new_str: 'line 2',
	});

	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /Description:/);
});


// ============================================================================
// CRLF files (#1930)
// ============================================================================

test('string_replace: multi-line LF edit matches a CRLF file', async t => {
	const filePath = await createTestFile('a.txt', 'one\r\ntwo\r\nthree\r\n');

	const result = await executeStringReplace({
		path: filePath,
		old_str: 'one\ntwo',
		new_str: 'ONE\nTWO',
	});

	t.is(await readFile(filePath, 'utf-8'), 'ONE\r\nTWO\r\nthree\r\n');
	t.true(result.includes('Successfully replaced content at lines 1-2'));
});

test('string_replace: added lines in a CRLF file keep CRLF', async t => {
	const filePath = await createTestFile('b.txt', 'one\r\ntwo\r\nthree\r\n');

	await executeStringReplace({
		path: filePath,
		old_str: 'two',
		new_str: 'TWO\nTWO-b',
	});

	t.is(await readFile(filePath, 'utf-8'), 'one\r\nTWO\r\nTWO-b\r\nthree\r\n');
});

test('string_replace validator: accepts an LF edit for a CRLF file', async t => {
	await createTestFile('test.txt', 'one\r\ntwo\r\nthree\r\n');

	if (!stringReplaceTool.validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		markFileSeenAndVisible('test.txt');

		const result = await stringReplaceTool.validator({
			path: 'test.txt',
			old_str: 'one\ntwo',
			new_str: 'ONE\nTWO',
		});

		t.true(result.valid);
	} finally {
		process.chdir(originalCwd);
	}
});

test('string_replace formatter: previews an LF edit for a CRLF file', async t => {
	const filePath = await createTestFile('test.ts', 'one\r\ntwo\r\nthree\r\n');

	if (!stringReplaceTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const preview = await stringReplaceTool.formatter({
		path: filePath,
		old_str: 'one\ntwo',
		new_str: 'ONE\nTWO',
	});
	const {lastFrame} = render(<TestThemeProvider>{preview}</TestThemeProvider>);

	t.false(lastFrame()?.includes('Content not found') ?? true);
	t.true(lastFrame()?.includes('ONE') ?? false);
});

test('string_replace formatter: result shows the edit line in a mixed-ending file', async t => {
	const filePath = await createTestFile(
		'mixed.txt',
		'a\r\nb\r\nc\r\nd\r\nx\ny\n',
	);
	const args = {path: filePath, old_str: 'x\ny', new_str: 'X\nY'};

	const result = await executeStringReplace(args);
	t.is(await readFile(filePath, 'utf-8'), 'a\r\nb\r\nc\r\nd\r\nX\nY\n');

	if (!stringReplaceTool.formatter) {
		t.fail('Formatter not defined');
		return;
	}
	const element = await stringReplaceTool.formatter(args, result);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	t.true(stripAnsi(lastFrame() ?? '').includes('Location: lines 5-6'));
});

test('string_replace: throws when mutation firewall blocks test deletion', async t => {
	setFirewallConfig({mode: 'strict', enabled: true});
	const filePath = await createTestFile(
		'feature.spec.ts',
		"test('feature A', () => {});\ntest('feature B', () => {});\n",
	);
	markFileSeenAndVisible(filePath);

	await t.throwsAsync(
		async () => {
			await executeStringReplace({
				path: filePath,
				old_str: "test('feature B', () => {});\n",
				new_str: '',
			});
		},
		{message: /\[Mutation Firewall\] Blocked mutation/},
	);

	const content = await readFile(filePath, 'utf-8');
	t.true(content.includes('feature B'));
});


// ============================================================================
// Line-level visibility across the agent's own edits
// ============================================================================

const numberedLines = (count: number) =>
	`${Array.from({length: count}, (_, i) => `line ${i + 1}`).join('\n')}\n`;

test.serial('string_replace: a second edit after a first needs no re-read', async t => {
	await createTestFile('multi.txt', numberedLines(12));
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await readFileTool.tool.execute!(
			{path: 'multi.txt'},
			{toolCallId: 'test', messages: []},
		);

		// The first edit turns line 2 into three lines, which moves the rest down.
		const first = {path: 'multi.txt', old_str: 'line 2\n', new_str: 'a\nb\nc\n'};
		t.true((await stringReplaceTool.validator!(first)).valid);
		await stringReplaceTool.tool.execute!(first, {toolCallId: 'test', messages: []});

		// Line 9 was read in full and has not changed, so it is still editable.
		const second = {path: 'multi.txt', old_str: 'line 9\n', new_str: 'nine\n'};
		t.true((await stringReplaceTool.validator!(second)).valid);
		await stringReplaceTool.tool.execute!(second, {toolCallId: 'test', messages: []});

		const content = await readFile(join(testDir, 'multi.txt'), 'utf-8');
		t.true(content.startsWith('line 1\na\nb\nc\nline 3\n'));
		t.true(content.includes('nine\n'));
		t.false(content.includes('line 9\n'));
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('string_replace: lines the agent never read are refused', async t => {
	await createTestFile('partial.txt', numberedLines(12));
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await readFileTool.tool.execute!(
			{path: 'partial.txt', start_line: 1, end_line: 3},
			{toolCallId: 'test', messages: []},
		);

		const seen = await stringReplaceTool.validator!({
			path: 'partial.txt',
			old_str: 'line 2\n',
			new_str: 'two\n',
		});
		t.true(seen.valid);

		const unseen = await stringReplaceTool.validator!({
			path: 'partial.txt',
			old_str: 'line 9\n',
			new_str: 'nine\n',
		});
		t.false(unseen.valid);
		if (!unseen.valid) t.regex(unseen.error, /has not been read/);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('string_replace: a file changed outside after the read is refused', async t => {
	const filePath = await createTestFile('outside.txt', numberedLines(12));
	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		await readFileTool.tool.execute!(
			{path: 'outside.txt'},
			{toolCallId: 'test', messages: []},
		);

		// Someone saves the file in an editor while the agent is working.
		await writeFile(filePath, `${numberedLines(12)}added outside\n`, 'utf-8');

		const result = await stringReplaceTool.validator!({
			path: 'outside.txt',
			old_str: 'line 5\n',
			new_str: 'five\n',
		});
		t.false(result.valid);
		if (!result.valid) t.regex(result.error, /modified externally/);
	} finally {
		process.chdir(originalCwd);
	}
});

test.serial('string_replace refuses same-size external edits with restored mtime', async t => {
	const filePath = await createTestFile('same-metadata.txt', 'alpha\nvalue\n');
	const originalCwd = process.cwd();
	const fixedTime = new Date('2020-01-01T00:00:00.000Z');
	try {
		process.chdir(testDir);
		await utimes(filePath, fixedTime, fixedTime);
		await readFileTool.tool.execute!(
			{path: 'same-metadata.txt'},
			{toolCallId: 'test', messages: []},
		);

		await writeFile(filePath, 'omega\nvalue\n', 'utf-8');
		await utimes(filePath, fixedTime, fixedTime);
		const validation = await stringReplaceTool.validator!({
			path: 'same-metadata.txt',
			old_str: 'value',
			new_str: 'VALUE',
		});
		t.true(validation.valid);

		await t.throwsAsync(
			executeStringReplace({
				path: 'same-metadata.txt',
				old_str: 'value',
				new_str: 'VALUE',
			}),
			{message: /changed since it was read/i},
		);
		t.is(await readFile(filePath, 'utf-8'), 'omega\nvalue\n');
	} finally {
		process.chdir(originalCwd);
	}
});

// ============================================================================
// Overlapping matches (#2236)
// ============================================================================

test('string_replace: overlapping matches are rejected as ambiguous', async t => {
	// "aa" starts at index 0 and 1, but split() sees one hit, so the tool used
	// to accept it and write "Ba".
	const filePath = await createTestFile('a.txt', 'aaa');

	await t.throwsAsync(
		executeStringReplace({path: filePath, old_str: 'aa', new_str: 'B'}),
		{message: /Found 2 matches/},
	);

	t.is(await readFile(filePath, 'utf-8'), 'aaa');
});

test('string_replace: overlapping repeated lines are rejected as ambiguous', async t => {
	// "x\nx" covers lines 1-2 and 2-3.
	const filePath = await createTestFile('b.txt', 'x\nx\nx\n');

	await t.throwsAsync(
		executeStringReplace({path: filePath, old_str: 'x\nx', new_str: 'Y'}),
		{message: /Found 2 matches/},
	);

	t.is(await readFile(filePath, 'utf-8'), 'x\nx\nx\n');
});

test('string_replace validator: rejects overlapping matches', async t => {
	await createTestFile('overlap.txt', 'aaa');

	const validator = stringReplaceTool.validator;
	if (!validator) {
		t.fail('Validator not defined');
		return;
	}

	const originalCwd = process.cwd();
	try {
		process.chdir(testDir);
		markFileSeenAndVisible('overlap.txt');

		const result = await validator({
			path: 'overlap.txt',
			old_str: 'aa',
			new_str: 'B',
		});

		t.false(result.valid);
		if (!result.valid) t.regex(result.error, /Found 2 matches/);
	} finally {
		process.chdir(originalCwd);
	}
});

test('string_replace formatter: previews overlapping matches as ambiguous', async t => {
	const filePath = await createTestFile('overlap-preview.txt', 'aaa');

	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		t.fail('Formatter not defined');
		return;
	}

	const element = await formatter({
		path: filePath,
		old_str: 'aa',
		new_str: 'B',
	});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	t.regex(lastFrame() ?? '', /Found 2 matches/);
});

// ============================================================================
// Whitespace-only edits (#2661)
// ============================================================================

async function renderIndentationPreview(
	fileName: string,
	content: string,
	oldStr: string,
	newStr: string,
): Promise<string> {
	const filePath = await createTestFile(fileName, content);
	const formatter = stringReplaceTool.formatter;
	if (!formatter) {
		throw new Error('Formatter not defined');
	}

	const element = await formatter({
		path: filePath,
		old_str: oldStr,
		new_str: newStr,
	});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	return stripAnsi(lastFrame() ?? '');
}

const indentationOnlyCases = [
	{
		name: '4 to 5 spaces',
		fileName: 'spaces.ts',
		content: 'function f(x) {\n    return x;\n}\n',
		oldStr: '    return x;',
		newStr: '     return x;',
		oldIndent: '····',
		newIndent: '·····',
	},
	{
		name: 'a tab to 2 spaces',
		fileName: 'tabs.ts',
		content: 'function f(x) {\n\treturn x;\n}\n',
		oldStr: '\treturn x;',
		newStr: '  return x;',
		oldIndent: '→',
		newIndent: '··',
	},
	{
		name: '2 to 3 spaces in YAML',
		fileName: 'config.yaml',
		content: 'server:\n  port: 8080\n  host: localhost\n',
		oldStr: '  port: 8080',
		newStr: '   port: 8080',
		oldIndent: '··',
		newIndent: '···',
	},
];

for (const c of indentationOnlyCases) {
	test(`string_replace formatter: shows an indentation-only edit (${c.name}) as removed and added`, async t => {
		const output = await renderIndentationPreview(
			c.fileName,
			c.content,
			c.oldStr,
			c.newStr,
		);

		t.regex(output, /Replacing 1 line with 1 line/);
		// The edited line is drawn as a -/+ pair, not as an unchanged context line,
		// and each row shows its real leading whitespace.
		t.true(output.includes(`2 -${c.oldIndent}`), output);
		t.true(output.includes(`2 +${c.newIndent}`), output);
	});
}

test('string_replace formatter: keeps lines with unchanged indentation as context', async t => {
	const output = await renderIndentationPreview(
		'mixed.ts',
		'function f(x) {\n    const y = x;\n    return y;\n}\n',
		'    const y = x;\n    return y;',
		'    const y = x;\n     return y;',
	);

	t.regex(output, /Replacing 2 lines with 2 lines/);
	t.false(/2 [-+]/.test(output), output);
	t.true(output.includes('3 -····return y;'), output);
	t.true(output.includes('3 +·····return y;'), output);
});

const edgeWhitespaceCases = [
	{
		name: 'a trailing space removed',
		content: 'function f(x) {\n    return x; \n}\n',
		oldStr: '    return x; ',
		newStr: '    return x;',
		oldRow: '2 -····return x;·',
		newRow: '2 +····return x;',
	},
	{
		name: 'a trailing tab added',
		content: 'function f(x) {\n    return x;\n}\n',
		oldStr: '    return x;',
		newStr: '    return x;\t',
		oldRow: '2 -····return x;',
		newRow: '2 +····return x;→',
	},
	{
		name: 'a trailing tab replaced by a space',
		content: 'function f(x) {\n    return x;\t\n}\n',
		oldStr: '    return x;\t',
		newStr: '    return x; ',
		oldRow: '2 -····return x;→',
		newRow: '2 +····return x;·',
	},
	{
		name: 'leading spaces to a tab and a trailing space removed',
		content: 'function f(x) {\n    return x; \n}\n',
		oldStr: '    return x; ',
		newStr: '\treturn x;',
		oldRow: '2 -····return x;·',
		newRow: '2 +→return x;',
	},
	{
		name: 'leading and trailing whitespace both removed',
		content: 'function f(x) {\n  return x;  \n}\n',
		oldStr: '  return x;  ',
		newStr: 'return x;',
		oldRow: '2 -··return x;··',
		newRow: '2 +return x;',
	},
];

for (const c of edgeWhitespaceCases) {
	test(`string_replace formatter: shows a whitespace-only edit (${c.name}) as removed and added`, async t => {
		const output = await renderIndentationPreview(
			'edge-whitespace.ts',
			c.content,
			c.oldStr,
			c.newStr,
		);
		const rows = output.split('\n').map(row => row.trim());

		t.regex(output, /Replacing 1 line with 1 line/);
		// Compare whole rows, so a mark missing from either end of the line fails.
		t.true(rows.includes(c.oldRow), output);
		t.true(rows.includes(c.newRow), output);
	});
}

test('string_replace formatter: leaves whitespace inside a line unmarked', async t => {
	const output = await renderIndentationPreview(
		'inner.ts',
		'function f(x) {\n    return x + 1;\n}\n',
		'    return x + 1;',
		'    return x  + 1;',
	);

	// Not a whitespace-only edit at the edges: the normal inline diff is used 
	// and no whitespace is drawn as marks.
	t.false(output.includes('·'), output);
	t.false(output.includes('→'), output);
});
