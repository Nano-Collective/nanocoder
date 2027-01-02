import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import test, {type ExecutionContext} from 'ava';
import type {TextEdit} from '@/lsp/protocol';
import {
	resetSessionCwd,
	setProjectRoot,
	setSessionCwd,
} from '@/services/session-cwd';
import {
	applyTextEdits,
	formatDocumentTool,
	formatFileWithLsp,
	type FormatLspManager,
	indentFromEditorConfig,
	parseEditorConfig,
	positionToOffset,
	resolveFormatOptions,
} from './lsp-format-document.js';

function edit(
	startLine: number,
	startChar: number,
	endLine: number,
	endChar: number,
	newText: string,
): TextEdit {
	return {
		range: {
			start: {line: startLine, character: startChar},
			end: {line: endLine, character: endChar},
		},
		newText,
	};
}

function mockManager(
	overrides: Partial<FormatLspManager> = {},
): FormatLspManager {
	return {
		hasFinishedStartup: () => true,
		hasLanguageSupport: () => true,
		supportsDocumentFormatting: () => true,
		openDocument: async () => true,
		formatDocument: async () => [],
		updateDocument: () => true,
		...overrides,
	};
}

// ============================================================================
// positionToOffset / applyTextEdits
// ============================================================================

test('positionToOffset: clamps oversized character to end of line', t => {
	const content = 'ab\ncd\n';
	t.is(positionToOffset(content, 0, 50), 2);
	t.is(positionToOffset(content, 1, 99), 5);
});

test('applyTextEdits: clamps oversized end character to line end', t => {
	const content = 'ab\ncd\n';
	const result = applyTextEdits(content, [edit(0, 0, 0, 50, 'X')]);
	t.is(result, 'X\ncd\n');
});

test('applyTextEdits: replaces a single range', t => {
	const content = 'hello world\n';
	const result = applyTextEdits(content, [edit(0, 6, 0, 11, 'there')]);
	t.is(result, 'hello there\n');
});

test('applyTextEdits: applies multiple edits bottom-to-top', t => {
	const content = 'aaa\nbbb\nccc\n';
	const result = applyTextEdits(content, [
		edit(0, 0, 0, 3, 'AAA'),
		edit(2, 0, 2, 3, 'CCC'),
	]);
	t.is(result, 'AAA\nbbb\nCCC\n');
});

test('applyTextEdits: inserts text at a position', t => {
	const content = 'abc';
	const result = applyTextEdits(content, [edit(0, 1, 0, 1, 'X')]);
	t.is(result, 'aXbc');
});

test('applyTextEdits: keeps the order of inserts at the same position', t => {
	t.is(
		applyTextEdits('x', [
			edit(0, 0, 0, 0, 'A'),
			edit(0, 0, 0, 0, 'B'),
			edit(0, 0, 0, 1, 'y'),
		]),
		'ABy',
	);
});

test('applyTextEdits: deletes a range with empty newText', t => {
	const content = 'abcdef';
	const result = applyTextEdits(content, [edit(0, 2, 0, 4, '')]);
	t.is(result, 'abef');
});

test('applyTextEdits: handles multi-line replacement', t => {
	const content = 'line1\nline2\nline3\n';
	const result = applyTextEdits(content, [edit(0, 0, 1, 5, 'merged')]);
	t.is(result, 'merged\nline3\n');
});

test('applyTextEdits: empty edits returns original content', t => {
	const content = 'unchanged\n';
	t.is(applyTextEdits(content, []), content);
});

test('applyTextEdits: full-document replace', t => {
	const content = 'old\ncontent\n';
	const result = applyTextEdits(content, [edit(0, 0, 2, 0, 'new\nbody')]);
	t.is(result, 'new\nbody');
});

test('applyTextEdits: works with CRLF line endings', t => {
	const content = 'foo\r\nbar\r\n';
	const result = applyTextEdits(content, [edit(1, 0, 1, 3, 'BAZ')]);
	t.is(result, 'foo\r\nBAZ\r\n');
});

// ============================================================================
// editorconfig / format options
// ============================================================================

/** Indent options from one .editorconfig body for `path`. */
function indentFor(content: string, path: string) {
	return indentFromEditorConfig(parseEditorConfig(content, path).properties);
}

test('parseEditorConfig: [*] tab style', t => {
	const parsed = indentFor(
		'root = true\n\n[*]\nindent_style = tab\n',
		'foo.ts',
	);
	t.deepEqual(parsed, {insertSpaces: false, tabSize: 4});
});

test('parseEditorConfig: later section overrides for matching file', t => {
	const parsed = indentFor(
		'[*]\nindent_style = tab\n\n[*.yml]\nindent_style = space\nindent_size = 2\n',
		'ci.yml',
	);
	t.deepEqual(parsed, {insertSpaces: true, tabSize: 2});
});

test('parseEditorConfig: a section with a path matches from its own directory only', t => {
	const content = '[b/*.ts]\nindent_size = 8\n';
	t.is(parseEditorConfig(content, 'b/c.ts').properties.get('indent_size'), '8');
	t.false(parseEditorConfig(content, 'a/b/c.ts').properties.has('indent_size'));
});

test('parseEditorConfig: brace glob matches', t => {
	const parsed = indentFor(
		'[*.{ts,tsx}]\nindent_style = space\nindent_size = 4\n',
		'App.tsx',
	);
	t.deepEqual(parsed, {insertSpaces: true, tabSize: 4});
});

test('resolveFormatOptions: explicit overrides win over editorconfig', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-ec-'));
	t.teardown(async () => {
		resetSessionCwd();
		await rm(dir, {recursive: true, force: true});
	});
	await writeFile(
		join(dir, '.editorconfig'),
		'root = true\n[*]\nindent_style = tab\n',
		'utf-8',
	);
	const filePath = join(dir, 'a.ts');
	await writeFile(filePath, 'x\n', 'utf-8');
	setProjectRoot(dir);
	setSessionCwd(dir);

	const options = await resolveFormatOptions(filePath, {
		tabSize: 8,
		insertSpaces: true,
	});
	t.deepEqual(options, {tabSize: 8, insertSpaces: true});
});

test('resolveFormatOptions: reads nearest editorconfig tabs', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-ec-'));
	t.teardown(async () => {
		resetSessionCwd();
		await rm(dir, {recursive: true, force: true});
	});
	await writeFile(
		join(dir, '.editorconfig'),
		'root = true\n[*]\nindent_style = tab\n',
		'utf-8',
	);
	const filePath = join(dir, 'a.ts');
	await writeFile(filePath, 'x\n', 'utf-8');
	setProjectRoot(dir);
	setSessionCwd(dir);

	const options = await resolveFormatOptions(filePath);
	t.deepEqual(options, {tabSize: 4, insertSpaces: false});
});

/** Write `files` (path from the project root → content) into a new project. */
async function editorConfigProject(
	t: ExecutionContext,
	files: Record<string, string>,
): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-ec-'));
	t.teardown(async () => {
		resetSessionCwd();
		await rm(dir, {recursive: true, force: true});
	});
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(dir, path)), {recursive: true});
		await writeFile(join(dir, path), content, 'utf-8');
	}
	setProjectRoot(dir);
	setSessionCwd(dir);
	return dir;
}

const TABS = {tabSize: 4, insertSpaces: false};
const DEFAULTS = {tabSize: 2, insertSpaces: true};

test('resolveFormatOptions: a section with a path is relative to its .editorconfig', async t => {
	const dir = await editorConfigProject(t, {
		'.editorconfig': 'root = true\n[src/*.ts]\nindent_style = tab\n',
		'lib/.editorconfig': '[/a.ts]\nindent_size = 3\n',
	});
	t.deepEqual(await resolveFormatOptions(join(dir, 'src/a.ts')), TABS);
	// `*` stays inside one directory, and `src/` means the project's own src.
	t.deepEqual(await resolveFormatOptions(join(dir, 'src/x/a.ts')), DEFAULTS);
	t.deepEqual(await resolveFormatOptions(join(dir, 'lib/src/a.ts')), DEFAULTS);
	// A leading `/` anchors the pattern to the directory of its .editorconfig.
	t.deepEqual(await resolveFormatOptions(join(dir, 'lib/a.ts')), {
		tabSize: 3,
		insertSpaces: true,
	});
	t.deepEqual(await resolveFormatOptions(join(dir, 'lib/x/a.ts')), DEFAULTS);
});

test('resolveFormatOptions: ** in a section matches across directories', async t => {
	for (const section of ['src/**.ts', '**/*.ts']) {
		const dir = await editorConfigProject(t, {
			'.editorconfig': `root = true\n[${section}]\nindent_style = tab\n`,
		});
		t.deepEqual(await resolveFormatOptions(join(dir, 'src/a.ts')), TABS, section);
		t.deepEqual(
			await resolveFormatOptions(join(dir, 'src/x/y/a.ts')),
			TABS,
			section,
		);
	}
});

test('resolveFormatOptions: a section without a path matches at any depth', async t => {
	const dir = await editorConfigProject(t, {
		'.editorconfig': 'root = true\n[*.{ts,tsx}]\nindent_style = tab\n',
	});
	t.deepEqual(await resolveFormatOptions(join(dir, 'a.ts')), TABS);
	t.deepEqual(await resolveFormatOptions(join(dir, 'src/x/A.tsx')), TABS);
	t.deepEqual(await resolveFormatOptions(join(dir, 'src/a.js')), DEFAULTS);
});

test('resolveFormatOptions: a nested .editorconfig overrides only the keys it sets', async t => {
	const dir = await editorConfigProject(t, {
		'.editorconfig': 'root = true\n[*]\nindent_style = tab\nindent_size = 8\n',
		'src/.editorconfig': '[*.ts]\nindent_size = 4\n',
		'lib/.editorconfig': '[*]\nindent_style = space\n',
		'old/.editorconfig': '[*]\nindent_style = unset\n',
	});
	t.deepEqual(await resolveFormatOptions(join(dir, 'src/a.ts')), TABS);
	t.deepEqual(await resolveFormatOptions(join(dir, 'lib/a.ts')), {
		tabSize: 8,
		insertSpaces: true,
	});
	// `unset` drops the parent's value instead of being ignored.
	t.deepEqual(await resolveFormatOptions(join(dir, 'old/a.ts')), {
		tabSize: 8,
		insertSpaces: true,
	});
});

test('resolveFormatOptions: only root = true before any section stops the walk', async t => {
	const dir = await editorConfigProject(t, {
		'.editorconfig': '[*]\nindent_style = tab\n',
		'src/.editorconfig': 'root = true\n[*.ts]\nindent_size = 4\n',
		'lib/.editorconfig': '[*.ts]\nroot = true\nindent_size = 4\n',
	});
	t.deepEqual(await resolveFormatOptions(join(dir, 'src/a.ts')), {
		tabSize: 4,
		insertSpaces: true,
	});
	t.deepEqual(await resolveFormatOptions(join(dir, 'lib/a.ts')), TABS);
});

test('resolveFormatOptions: spaces use indent_size and tabs use tab_width', async t => {
	const dir = await editorConfigProject(t, {
		'.editorconfig':
			'root = true\n[*]\nindent_size = 2\ntab_width = 8\n[*.go]\nindent_style = tab\n[*.ts]\nindent_style = space\n',
	});
	t.deepEqual(await resolveFormatOptions(join(dir, 'a.ts')), DEFAULTS);
	t.deepEqual(await resolveFormatOptions(join(dir, 'a.go')), {
		tabSize: 8,
		insertSpaces: false,
	});
});

// ============================================================================
// formatFileWithLsp orchestration
// ============================================================================

test('formatFileWithLsp: returns clear message when LSP not initialized', async t => {
	const message = await formatFileWithLsp(
		'/tmp/unused.ts',
		'src/unused.ts',
		mockManager({hasFinishedStartup: () => false}),
	);
	t.regex(message, /No language server available/);
});

test('formatFileWithLsp: returns clear message when file type unsupported', async t => {
	const message = await formatFileWithLsp(
		'/tmp/unused.xyz',
		'src/unused.xyz',
		mockManager({hasLanguageSupport: () => false}),
	);
	t.is(message, 'No language server available for file type: src/unused.xyz.');
});

test('formatFileWithLsp: returns clear message when server not ready', async t => {
	const message = await formatFileWithLsp(
		'/tmp/unused.ts',
		'src/unused.ts',
		mockManager({openDocument: async () => false}),
	);
	t.is(message, 'Language server for src/unused.ts is not ready.');
});

test('formatFileWithLsp: distinguishes missing formatting support from no-op', async t => {
	const message = await formatFileWithLsp(
		'/tmp/unused.ts',
		'src/unused.ts',
		mockManager({supportsDocumentFormatting: () => false}),
	);
	t.is(
		message,
		'Language server for src/unused.ts does not support document formatting.',
	);
});

test('formatFileWithLsp: reports no changes when edits are empty', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-'));
	t.teardown(async () => {
		await rm(dir, {recursive: true, force: true});
	});
	const filePath = join(dir, 'a.ts');
	await writeFile(filePath, 'const x = 1;\n', 'utf-8');

	const message = await formatFileWithLsp(
		filePath,
		'a.ts',
		mockManager({formatDocument: async () => []}),
	);
	t.is(message, 'No formatting changes needed for a.ts.');
});

test('formatFileWithLsp: passes resolved format options to the manager', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-'));
	t.teardown(async () => {
		resetSessionCwd();
		await rm(dir, {recursive: true, force: true});
	});
	await writeFile(
		join(dir, '.editorconfig'),
		'root = true\n[*]\nindent_style = tab\n',
		'utf-8',
	);
	const filePath = join(dir, 'a.ts');
	await writeFile(filePath, 'const x = 1;\n', 'utf-8');
	setProjectRoot(dir);
	setSessionCwd(dir);

	let seenOptions: {tabSize?: number; insertSpaces?: boolean} | undefined;
	await formatFileWithLsp(
		filePath,
		'a.ts',
		mockManager({
			formatDocument: async (_path, options) => {
				seenOptions = options;
				return [];
			},
		}),
	);

	t.deepEqual(seenOptions, {tabSize: 4, insertSpaces: false});
});

test('formatFileWithLsp: applies edits and writes the file', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-'));
	t.teardown(async () => {
		await rm(dir, {recursive: true, force: true});
	});
	const filePath = join(dir, 'a.ts');
	await writeFile(filePath, 'const x=1\n', 'utf-8');

	let updatedContent: string | undefined;
	const message = await formatFileWithLsp(
		filePath,
		'a.ts',
		mockManager({
			formatDocument: async () => [edit(0, 7, 0, 7, ' ')],
			updateDocument: (_path, content) => {
				updatedContent = content;
				return true;
			},
		}),
	);

	t.is(message, 'Formatted a.ts (1 edit applied).');
	t.is(await readFile(filePath, 'utf-8'), 'const x =1\n');
	t.is(updatedContent, 'const x =1\n');
});

test('formatFileWithLsp: refuses when the file changes while the server is formatting', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-'));
	t.teardown(async () => {
		await rm(dir, {recursive: true, force: true});
	});
	const filePath = join(dir, 'a.ts');
	await writeFile(filePath, 'const x=1\n', 'utf-8');

	await t.throwsAsync(
		formatFileWithLsp(
			filePath,
			'a.ts',
			mockManager({
				formatDocument: async () => {
					await writeFile(filePath, '// user edit\nconst x=1\n', 'utf-8');
					return [edit(0, 7, 0, 7, ' ')];
				},
			}),
		),
		{message: /changed while it was being formatted/},
	);
	t.is(await readFile(filePath, 'utf-8'), '// user edit\nconst x=1\n');
});

test('formatFileWithLsp: pluralizes edit count', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-'));
	t.teardown(async () => {
		await rm(dir, {recursive: true, force: true});
	});
	const filePath = join(dir, 'a.ts');
	await writeFile(filePath, 'ab\n', 'utf-8');

	const message = await formatFileWithLsp(
		filePath,
		'a.ts',
		mockManager({
			formatDocument: async () => [
				edit(0, 0, 0, 1, 'A'),
				edit(0, 1, 0, 2, 'B'),
			],
		}),
	);

	t.is(message, 'Formatted a.ts (2 edits applied).');
	t.is(await readFile(filePath, 'utf-8'), 'AB\n');
});

test('formatFileWithLsp: no-op when applied edits leave content unchanged', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-'));
	t.teardown(async () => {
		await rm(dir, {recursive: true, force: true});
	});
	const filePath = join(dir, 'a.ts');
	await writeFile(filePath, 'same\n', 'utf-8');

	const message = await formatFileWithLsp(
		filePath,
		'a.ts',
		mockManager({
			formatDocument: async () => [edit(0, 0, 0, 4, 'same')],
		}),
	);

	t.is(message, 'No formatting changes needed for a.ts.');
	t.is(await readFile(filePath, 'utf-8'), 'same\n');
});

// The file from #1867: line 1 is "café" in Latin-1 (a single E9 byte), line 2
// is what the language server's one edit replaces.
const LATIN1_FILE = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, ...Buffer.from('old\n')]);
const REPLACE_OLD_ON_LINE_2 = [edit(1, 0, 1, 3, 'new')];

test('formatFileWithLsp: refuses a file that is not valid UTF-8 and leaves its bytes alone', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-'));
	t.teardown(async () => {
		await rm(dir, {recursive: true, force: true});
	});
	const filePath = join(dir, 'legacy.legacy');
	await writeFile(filePath, LATIN1_FILE);

	const serverCalls: string[] = [];
	const error = await t.throwsAsync(
		formatFileWithLsp(
			filePath,
			'legacy.legacy',
			mockManager({
				openDocument: async () => {
					serverCalls.push('openDocument');
					return true;
				},
				formatDocument: async () => {
					serverCalls.push('formatDocument');
					return REPLACE_OLD_ON_LINE_2;
				},
				updateDocument: () => {
					serverCalls.push('updateDocument');
					return true;
				},
			}),
		),
	);

	t.regex(error?.message ?? '', /Cannot edit "legacy\.legacy": it is not valid UTF-8/);
	// Every byte stays, including the E9 on line 1 that U+FFFD used to replace.
	t.deepEqual(await readFile(filePath), LATIN1_FILE);
	// Refused before the language server is asked for edits, so nothing is
	// formatted or written and the server's copy is never updated.
	t.deepEqual(serverCalls, ['openDocument']);
});

test('formatFileWithLsp: still formats a UTF-8 file with non-ASCII text', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-'));
	t.teardown(async () => {
		await rm(dir, {recursive: true, force: true});
	});
	const filePath = join(dir, 'legacy.legacy');
	await writeFile(filePath, 'café\nold\n', 'utf-8');

	const message = await formatFileWithLsp(
		filePath,
		'legacy.legacy',
		mockManager({formatDocument: async () => REPLACE_OLD_ON_LINE_2}),
	);

	t.is(message, 'Formatted legacy.legacy (1 edit applied).');
	// Line 1 keeps its UTF-8 bytes (C3 A9); only line 2 changes.
	t.deepEqual(
		await readFile(filePath),
		Buffer.from([0x63, 0x61, 0x66, 0xc3, 0xa9, ...Buffer.from('\nnew\n')]),
	);
});

// ============================================================================
// Tool metadata / schema / formatter / validator
// ============================================================================

test('lsp_format_document: tool export metadata', t => {
	t.is(formatDocumentTool.name, 'lsp_format_document');
	t.falsy(formatDocumentTool.readOnly);
	t.truthy(formatDocumentTool.approval);
	t.truthy(formatDocumentTool.formatter);
	t.truthy(formatDocumentTool.validator);
	t.truthy(formatDocumentTool.tool);
	t.truthy(formatDocumentTool.tool.description);
	t.truthy(formatDocumentTool.tool.inputSchema);
	t.truthy(formatDocumentTool.tool.execute);
});

test('lsp_format_document formatter: preview without result', t => {
	const preview = formatDocumentTool.formatter?.({path: 'src/a.ts'});
	t.truthy(preview);
});

test('lsp_format_document formatter: preview with success result', t => {
	const preview = formatDocumentTool.formatter?.(
		{path: 'src/a.ts'},
		'Formatted src/a.ts (1 edit applied).',
	);
	t.truthy(preview);
});

test('lsp_format_document validator: rejects missing path', async t => {
	const result = await formatDocumentTool.validator?.({path: ''} as never);
	t.false(result?.valid);
	if (result && !result.valid) {
		t.regex(result.error, /path is required/i);
	}
});

test('lsp_format_document validator: rejects invalid tabSize', async t => {
	const result = await formatDocumentTool.validator?.({
		path: 'a.ts',
		tabSize: -1,
	});
	t.false(result?.valid);
	if (result && !result.valid) {
		t.regex(result.error, /tabSize/i);
	}
});

test('lsp_format_document validator: rejects nonexistent file', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-val-'));
	t.teardown(async () => {
		resetSessionCwd();
		await rm(dir, {recursive: true, force: true});
	});
	setProjectRoot(dir);
	setSessionCwd(dir);

	const result = await formatDocumentTool.validator?.({
		path: 'does-not-exist.ts',
	});
	t.false(result?.valid);
	if (result && !result.valid) {
		t.regex(result.error, /does not exist/i);
	}
});

test('lsp_format_document validator: refuses a file that is not valid UTF-8', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-val-'));
	t.teardown(async () => {
		resetSessionCwd();
		await rm(dir, {recursive: true, force: true});
	});
	await writeFile(join(dir, 'legacy.legacy'), LATIN1_FILE);
	setProjectRoot(dir);
	setSessionCwd(dir);

	const result = await formatDocumentTool.validator?.({path: 'legacy.legacy'});
	t.false(result?.valid);
	if (result && !result.valid) {
		t.regex(result.error, /Cannot edit "legacy\.legacy": it is not valid UTF-8/);
	}
});

test('lsp_format_document validator: accepts existing file in session cwd', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'nc-fmt-val-'));
	t.teardown(async () => {
		resetSessionCwd();
		await rm(dir, {recursive: true, force: true});
	});
	await writeFile(join(dir, 'ok.ts'), 'export {}\n', 'utf-8');
	setProjectRoot(dir);
	setSessionCwd(dir);

	const result = await formatDocumentTool.validator?.({path: 'ok.ts'});
	t.true(result?.valid);
});
