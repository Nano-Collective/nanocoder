import {createSessionContext, runInSessionContext} from '@/services/session-context';
import {setProjectRoot, resetSessionCwd} from '@/services/session-cwd';
import {addWorkingDirectory} from '@/services/working-directories';
import {mkdir, rm, writeFile} from 'node:fs/promises';
import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {MAX_DIRECTORY_ENTRIES, MAX_FILE_TAG_SIZE_BYTES} from '@/constants.js';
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

	// Create a large text file exceeding the size limit
	const largeContent = 'x'.repeat(MAX_FILE_TAG_SIZE_BYTES + 1);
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

function makeNotebookJson(pngBytes: number): string {
	return JSON.stringify({
		nbformat: 4,
		nbformat_minor: 5,
		metadata: {},
		cells: [
			{
				cell_type: 'code',
				id: 'cell_a',
				metadata: {},
				execution_count: 1,
				source: ['import matplotlib.pyplot as plt\n', 'plt.plot([1, 2, 3])'],
				outputs: [
					{
						output_type: 'display_data',
						metadata: {},
						data: {
							'text/plain': ['<Figure>'],
							'image/png': 'A'.repeat(pngBytes),
						},
					},
				],
			},
		],
	});
}

test('renders .ipynb mentions cell-by-cell without raw JSON or base64 images', async t => {
	const nbPath = join(testDir, 'analysis.ipynb');
	const fakeBase64 = 'A'.repeat(5000);
	await writeFile(nbPath, makeNotebookJson(fakeBase64.length), 'utf-8');

	const result = await loadFileContent(nbPath);

	t.true(result.success);
	t.true(result.content!.includes('Jupyter notebook (nbformat 4.5, 1 cells)'));
	t.true(result.content!.includes('Notebook revision: '));
	t.true(result.content!.includes('plt.plot([1, 2, 3])'));
	t.true(result.content!.includes('[image/png omitted,'));
	t.false(result.content!.includes(fakeBase64));
});

test('renders .ipynb mentions over MAX_FILE_TAG_SIZE_BYTES instead of falling back to large-file stub', async t => {
	const nbPath = join(testDir, 'large-plot.ipynb');
	await writeFile(
		nbPath,
		makeNotebookJson(MAX_FILE_TAG_SIZE_BYTES + 1024),
		'utf-8',
	);

	const result = await loadFileContent(nbPath);

	t.true(result.success);
	t.true(result.content!.includes('Jupyter notebook (nbformat 4.5, 1 cells)'));
	t.true(result.content!.includes('[image/png omitted,'));
	t.false(result.content!.includes('[Large file:'));
	t.false(result.content!.includes('A'.repeat(200)));
});

test('adds a cell-range hint when a line range is passed for a notebook', async t => {
	const nbPath = join(testDir, 'ranged.ipynb');
	await writeFile(nbPath, makeNotebookJson(128), 'utf-8');

	const result = await loadFileContent(nbPath, {start: 10, end: 20});

	t.true(result.success);
	t.true(result.content!.includes('Jupyter notebook (nbformat 4.5, 1 cells)'));
	t.true(result.content!.includes('line ranges do not apply to notebooks'));
	t.true(result.content!.includes('start_cell/end_cell'));
});

test('falls back to plain text handling for malformed .ipynb files', async t => {
	const nbPath = join(testDir, 'broken.ipynb');
	await writeFile(nbPath, '{not valid json', 'utf-8');

	const result = await loadFileContent(nbPath);

	t.true(result.success);
	t.true(result.content!.includes('{not valid json'));
});
