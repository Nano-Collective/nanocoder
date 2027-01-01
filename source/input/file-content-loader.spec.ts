import {createSessionContext, runInSessionContext} from '@/services/session-context';
import {setProjectRoot, resetSessionCwd} from '@/services/session-cwd';
import {addWorkingDirectory} from '@/services/working-directories';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	MAX_DIRECTORY_ENTRIES,
	MAX_FILE_TAG_SIZE_BYTES,
	MAX_LINE_LENGTH_CHARS,
} from '@/constants.js';
import {loadFileContent} from './file-content-loader.js';

console.log(`\nfile-content-loader.spec.ts`);

// Test setup - create temp directory for test files
let testDir: string;

test.before(async () => {
	// Create a unique temp directory for our tests
	testDir = join(tmpdir(), `nanocoder-test-${Date.now()}`);
	await mkdir(testDir, {recursive: true});
	setProjectRoot(testDir);

	// Create test files
	await writeFile(
		join(testDir, 'test.txt'),
		'Line 1\nLine 2\nLine 3\nLine 4\nLine 5',
		'utf-8',
	);

	await writeFile(
	join(testDir, 'trailing-newline.txt'),
	'Line 1\nLine 2\nLine 3\n',
	'utf-8',
);

	await writeFile(
		join(testDir, 'app.tsx'),
		'import React from "react";\n\nexport function App() {\n  return <div>Hello</div>;\n}',
		'utf-8',
	);

	// Create a binary file (by extension)
	await writeFile(join(testDir, 'image.gif'), Buffer.from('GIF89a'));

	// Create a large text file exceeding the size limit, in short lines so a
	// line range of it is ordinary text rather than one minified line
	const largeContent = `${'x'.repeat(99)}\n`.repeat(
		Math.ceil((MAX_FILE_TAG_SIZE_BYTES + 1) / 100),
	);
	await writeFile(join(testDir, 'huge.csv'), largeContent, 'utf-8');

	// Create test directory structure
	const subDir = join(testDir, 'subdir');
	const nestedDir = join(subDir, 'nested');
	const emptyDir = join(testDir, 'empty');
	await mkdir(nestedDir, {recursive: true});
	await mkdir(emptyDir, {recursive: true});
	await writeFile(join(subDir, 'file1.txt'), 'hello');
	await writeFile(join(subDir, 'file2.ts'), 'export const x = 1;');
	await writeFile(join(nestedDir, 'child.txt'), 'child');
});

test.after.always(async () => {
	resetSessionCwd();
	// Clean up temp directory
	try {
		await rm(testDir, {recursive: true, force: true});
	} catch {
		// Ignore cleanup errors
	}
});

test('omits line range from header when no range is specified', async t => {
	const filePath = join(testDir, 'test.txt');
	const result = await loadFileContent(filePath);

	t.true(result.success);
	t.true(result.content!.startsWith(`Path: ${filePath}\n\n`));
	t.false(result.content!.startsWith(`Path: ${filePath} (lines `));
});

// Tests for loadFileContent()
test('loads file content successfully', async t => {
	const result = await loadFileContent(join(testDir, 'test.txt'));

	t.true(result.success);
	t.truthy(result.content);
	t.is(result.metadata.lineCount, 5);
	t.true(result.metadata.size > 0);
});

test('loads file with line range', async t => {
	const result = await loadFileContent(join(testDir, 'test.txt'), {
		start: 2,
		end: 4,
	});

	t.true(result.success);
	t.truthy(result.content);
	t.is(result.metadata.lineCount, 3); // Lines 2, 3, 4
	t.deepEqual(result.metadata.lineRange, {start: 2, end: 4});
});

test('loads single line', async t => {
	const result = await loadFileContent(join(testDir, 'test.txt'), {
		start: 3,
	});

	t.true(result.success);
	t.true(
	result.content!.startsWith(
		`Path: ${join(testDir, 'test.txt')} (lines 3-3)`,
	),
   );
	t.is(result.metadata.lineCount, 1);
	t.deepEqual(result.metadata.lineRange, {start: 3, end: undefined});
});

test('handles line range beyond file length', async t => {
	const result = await loadFileContent(join(testDir, 'test.txt'), {
		start: 3,
		end: 100,
	});

	t.true(result.success);
	t.true(
	result.content!.startsWith(
		`Path: ${join(testDir, 'test.txt')} (lines 3-5)`,
	),
);
	t.is(result.metadata.lineCount, 3); // Lines 3, 4, 5 (only 3 lines available)
});

test('handles line start beyond file length', async t => {
	const result = await loadFileContent(join(testDir, 'test.txt'), {
		start: 100,
		end: 200,
	});

	t.true(result.success);
	t.true(
	result.content!.startsWith(
		`Path: ${join(testDir, 'test.txt')}\n\n`,
	),
);
	t.true(result.content!.endsWith('[Line 100 is past the end: 5 lines]'));
	t.is(result.metadata.lineCount, 0); // No lines available
});

test('clamps line range to last real line when file ends with newline', async t => {
	const filePath = join(testDir, 'trailing-newline.txt');
	const result = await loadFileContent(filePath, {
		start: 1,
		end: 100,
	});

	t.true(result.success);
	t.is(result.metadata.lineCount, 3);
	t.deepEqual(result.metadata.lineRange, {start: 1, end: 3});
	t.true(result.content!.startsWith(`Path: ${filePath} (lines 1-3)`));
});

test('handles non-existent file', async t => {
	const result = await loadFileContent(join(testDir, 'nonexistent.txt'));

	t.false(result.success);
	t.truthy(result.error);
	t.is(result.metadata.size, 0);
	t.is(result.metadata.lineCount, 0);
});

test('formats content with path header', async t => {
	const testFilePath = join(testDir, 'test.txt');
	const result = await loadFileContent(testFilePath, {
		start: 2,
		end: 3,
	});

	t.true(result.success);
	t.truthy(result.content);
	// Should have path header and content without line numbers
	t.true(result.content!.startsWith(`Path: ${testFilePath} (lines 2-3)`));
	t.true(result.content!.includes('Line 2'));
	t.true(result.content!.includes('Line 3'));
});

test('calculates token estimate', async t => {
	const result = await loadFileContent(join(testDir, 'test.txt'));

	t.true(result.success);
	t.true(result.metadata.tokens > 0);
	// Rough token estimate should be ~1/4 of character count
	t.true(result.metadata.tokens <= result.metadata.size);
});

test('stores absolute path in metadata', async t => {
	const relativePath = join(testDir, 'test.txt');
	const result = await loadFileContent(relativePath);

	t.true(result.success);
	t.is(result.metadata.path, relativePath);
	t.truthy(result.metadata.absolutePath);
	// Absolute path should be longer or equal (handles relative paths)
	t.true(result.metadata.absolutePath.length >= relativePath.length);
});

test('returns metadata for binary file extensions', async t => {
	const result = await loadFileContent(join(testDir, 'image.gif'));

	t.true(result.success);
	t.truthy(result.content);
	t.true(result.content!.includes('[Binary file:'));
	t.true(result.content!.includes('Type: GIF'));
	t.true(result.content!.includes('Binary files cannot be included'));
	t.is(result.metadata.lineCount, 0);
});

test('returns binary metadata for an extensionless binary file', async t => {
	// An executable's header: magic bytes, NULs and bytes that are not UTF-8.
	const bytes = Buffer.concat([
		Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
		Buffer.alloc(16),
		Buffer.from([0xff, 0xfe, 0x90, 0x80]),
		Buffer.from('some text\n'),
	]);
	await writeFile(join(testDir, 'app'), bytes);

	const result = await loadFileContent(join(testDir, 'app'));

	t.true(result.success);
	t.true(result.content!.startsWith('[Binary file:'));
	t.true(result.content!.includes('Type: Unknown'));
	t.true(result.content!.includes(`Size: ${bytes.length} bytes`));
	t.true(result.content!.includes('Binary files cannot be included'));
	t.false(result.content!.includes('\0'));
	t.is(result.metadata.lineCount, 0);
});

test('returns binary metadata for a SQLite database', async t => {
	const header = Buffer.concat([
		Buffer.from('SQLite format 3\0', 'latin1'),
		Buffer.alloc(84),
	]);
	await writeFile(join(testDir, 'data.sqlite'), header);

	const result = await loadFileContent(join(testDir, 'data.sqlite'));

	t.true(result.success);
	t.true(result.content!.startsWith('[Binary file:'));
	t.true(result.content!.includes('Type: SQLITE'));
	t.false(result.content!.includes('\0'));
});

test('returns binary metadata for a binary file even with a line range', async t => {
	await writeFile(join(testDir, 'ranged.bin.db'), Buffer.from('a\nb\0c\n'));

	const result = await loadFileContent(join(testDir, 'ranged.bin.db'), {
		start: 1,
		end: 1,
	});

	t.true(result.content!.startsWith('[Binary file:'));
	t.false(result.content!.includes('\0'));
});

test('returns metadata instead of a minified line', async t => {
	const minified = `var a=1;${'b()'.repeat(MAX_LINE_LENGTH_CHARS)}\n`;
	await writeFile(join(testDir, 'bundle.min.js'), `// header\n${minified}`);

	const result = await loadFileContent(join(testDir, 'bundle.min.js'));

	t.true(result.success);
	t.true(result.content!.startsWith('[Binary file:'));
	t.true(result.content!.includes('Type: JS'));
	t.true(
		result.content!.includes(
			`Line 2 has ${minified.length - 1} characters: minified or binary content`,
		),
	);
	t.false(result.content!.includes('b()b()'));
});

test('a line range that skips the minified line still loads', async t => {
	const minified = 'b()'.repeat(MAX_LINE_LENGTH_CHARS);
	await writeFile(
		join(testDir, 'mixed.js'),
		`line one\nline two\n${minified}\n`,
	);

	const skipped = await loadFileContent(join(testDir, 'mixed.js'), {
		start: 1,
		end: 2,
	});
	t.is(
		skipped.content,
		`Path: ${join(testDir, 'mixed.js')} (lines 1-2)\n\nline one\nline two`,
	);

	const included = await loadFileContent(join(testDir, 'mixed.js'), {
		start: 2,
		end: 3,
	});
	t.true(included.content!.startsWith('[Binary file:'));
	t.true(included.content!.includes('Line 3 has'));
});

test('returns metadata for files exceeding size limit', async t => {
	const result = await loadFileContent(join(testDir, 'huge.csv'));

	t.true(result.success);
	t.truthy(result.content);
	t.true(result.content!.includes('[Large file:'));
	t.true(result.content!.includes('exceeds'));
	t.true(result.content!.includes('limit for inline tagging'));
	t.is(result.metadata.lineCount, 0);
});

test('allows large files when line range is specified', async t => {
	const result = await loadFileContent(join(testDir, 'huge.csv'), {
		start: 1,
		end: 1,
	});

	t.true(result.success);
	// Should load the content (not metadata) since a line range was given
	t.true(result.content!.startsWith('Path:'));
});

test('explicit mentions can load absolute and parent-relative files outside the project', async t => {
	await runInSessionContext(createSessionContext(join(testDir, 'nested')), async () => {
		for (const path of [join(testDir, 'test.txt'), '../test.txt']) {
			const result = await loadFileContent(path);
			t.true(result.success);
			t.true(result.content?.includes('Line 1'));
			t.is(result.metadata.absolutePath, join(testDir, 'test.txt'));
		}
	});
});

test('loads directory content successfully', async t => {
	const dirPath = join(testDir, 'subdir');
	const result = await loadFileContent(dirPath);

	t.true(result.success);
	t.truthy(result.content);
	t.true(result.content!.startsWith(`Directory: ${dirPath.replace(/\\/g, '/')}/`));
	t.true(result.content!.includes('nested/'));
	t.true(result.content!.includes('nested/child.txt'));
	t.true(result.content!.includes('file1.txt'));
	t.true(result.content!.includes('file2.ts'));
	t.is(result.metadata.path, dirPath);
	t.true(result.metadata.tokens > 0);
	t.is(result.metadata.isDirectory, true);
	t.is(result.metadata.truncated, false);
});

test('loads directory with trailing slash', async t => {
	const dirPath = `${join(testDir, 'subdir').replace(/\\/g, '/')}/`;
	const result = await loadFileContent(dirPath);

	t.true(result.success);
	t.true(result.content!.startsWith(`Directory: ${dirPath}`));
	t.true(result.content!.includes('file1.txt'));
});

test('loads empty directory', async t => {
	const dirPath = join(testDir, 'empty');
	const result = await loadFileContent(dirPath);

	t.true(result.success);
	t.true(result.content!.includes('(empty directory)'));
});

test('respects .gitignore and .nanocoderignore in directory listings', async t => {
	const ignoreTestDir = join(testDir, 'ignore-test');
	await mkdir(join(ignoreTestDir, 'keep'), {recursive: true});
	await mkdir(join(ignoreTestDir, 'ignored-dir'), {recursive: true});
	await writeFile(join(ignoreTestDir, '.gitignore'), 'ignored-dir/\n*.secret\n');
	await writeFile(join(ignoreTestDir, '.nanocoderignore'), 'nanocodered.txt\n');
	await writeFile(join(ignoreTestDir, 'keep', 'visible.txt'), 'hi');
	await writeFile(join(ignoreTestDir, 'secret.secret'), 'shh');
	await writeFile(join(ignoreTestDir, 'nanocodered.txt'), 'no');
	await writeFile(join(ignoreTestDir, 'ignored-dir', 'hidden.txt'), 'no');

	await runInSessionContext(createSessionContext(ignoreTestDir), async () => {
		const result = await loadFileContent(ignoreTestDir);

		t.true(result.success);
		t.true(result.content!.includes('keep/visible.txt'));
		t.false(result.content!.includes('secret.secret'));
		t.false(result.content!.includes('nanocodered.txt'));
		t.false(result.content!.includes('ignored-dir'));

		const ignoredResult = await loadFileContent(join(ignoreTestDir, 'ignored-dir'));
		t.true(ignoredResult.success);
		t.true(ignoredResult.content!.includes('(ignored directory)'));
		t.false(ignoredResult.content!.includes('(empty directory)'));
	});
});

test('directory mentions under an additional working root apply that root ignore rules', async t => {
	const base = realpathSync(testDir);
	const primary = join(base, 'multi-primary');
	const extra = join(base, 'multi-extra');
	await mkdir(join(primary), {recursive: true});
	await mkdir(join(extra, 'sub'), {recursive: true});
	await writeFile(join(extra, '.gitignore'), '*.secret\n');
	await writeFile(join(extra, '.nanocoderignore'), 'nano.txt\n');
	await writeFile(join(extra, 'sub', 'visible.ts'), 'export const v = 1;');
	await writeFile(join(extra, 'sub', 'bad.secret'), 'shh');
	await writeFile(join(extra, 'sub', 'nano.txt'), 'no');

	await runInSessionContext(createSessionContext(primary), async () => {
		addWorkingDirectory({path: extra}, true);
		const result = await loadFileContent(join(extra, 'sub'));

		t.true(result.success);
		t.true(result.content!.includes('visible.ts'));
		t.false(result.content!.includes('bad.secret'));
		t.false(result.content!.includes('nano.txt'));
	});
});

test('respects max depth limit (depth 3)', async t => {
	const depthTestDir = join(testDir, 'depth-test');
	const deepPath = join(depthTestDir, 'd1', 'd2', 'd3', 'd4');
	await mkdir(deepPath, {recursive: true});
	await writeFile(join(depthTestDir, 'd1', 'f1.txt'), '1');
	await writeFile(join(depthTestDir, 'd1', 'd2', 'f2.txt'), '2');
	await writeFile(join(depthTestDir, 'd1', 'd2', 'd3', 'f3.txt'), '3');
	await writeFile(join(deepPath, 'f4.txt'), '4');

	const result = await loadFileContent(depthTestDir);

	t.true(result.success);
	t.true(result.content!.includes('d1/f1.txt'));
	t.true(result.content!.includes('d1/d2/f2.txt'));
	t.true(result.content!.includes('d1/d2/d3/f3.txt'));
	t.false(result.content!.includes('f4.txt'));
});

test('caps directory listing at MAX_DIRECTORY_ENTRIES and sets truncated metadata', async t => {
	const manyFilesDir = join(testDir, 'many-files');
	await mkdir(manyFilesDir, {recursive: true});
	for (let i = 0; i < MAX_DIRECTORY_ENTRIES + 10; i++) {
		await writeFile(
			join(manyFilesDir, `file_${String(i).padStart(3, '0')}.txt`),
			'a',
		);
	}

	const result = await loadFileContent(manyFilesDir);

	t.true(result.success);
	t.is(result.metadata.isDirectory, true);
	t.is(result.metadata.truncated, true);
	const bodyLines = result.content!.split('\n').slice(2);
	t.is(bodyLines.length, MAX_DIRECTORY_ENTRIES);
});
