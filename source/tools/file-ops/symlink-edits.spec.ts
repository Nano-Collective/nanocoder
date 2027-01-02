import {
	lstatSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	resetSessionCwd,
	setProjectRoot,
	setSessionCwd,
} from '../../services/session-cwd.js';
import type {NanocoderToolExport} from '../../types/core.js';
import {readFileTool} from '../read-file.js';
import {clearReadTracker} from '../runtime/read-tracker.js';
import {diffEditTool} from './diff-edit.js';
import {stringReplaceTool} from './string-replace.js';
import {writeFileTool} from './write-file.js';

console.log('\nsymlink-edits.spec.ts');

let root: string;

test.beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'symlink-edits-'));
	resetSessionCwd();
	setProjectRoot(root);
	setSessionCwd(root);
	clearReadTracker();
	writeFileSync(join(root, 'CLAUDE.md'), 'one\ntwo\nthree\n');
	if (process.platform !== 'win32') {
		symlinkSync('CLAUDE.md', join(root, 'AGENTS.md'));
	}
});

test.afterEach(() => {
	resetSessionCwd();
	clearReadTracker();
	rmSync(root, {recursive: true, force: true});
});

/** Validate, then execute, the way the tool runner does. */
async function run(
	tool: NanocoderToolExport,
	args: Record<string, unknown>,
): Promise<string> {
	// biome-ignore lint/suspicious/noExplicitAny: validators are typed per tool
	const check = await tool.validator?.(args as any);
	if (check && !check.valid) return `INVALID: ${check.error}`;
	// biome-ignore lint/suspicious/noExplicitAny: Tool internals require any
	return (tool.tool as any).execute(args, {toolCallId: 'test', messages: []});
}

// Creating a symlink needs extra rights on Windows.
const symlinkTest = process.platform === 'win32' ? test.skip : test;

const link = 'AGENTS.md';
const replaceTwo = {path: link, old_str: 'two', new_str: 'TWO'};
const edits: Array<[NanocoderToolExport, Record<string, unknown>[], string]> = [
	[
		stringReplaceTool,
		[replaceTwo, {path: link, old_str: 'three', new_str: 'THREE'}],
		'one\nTWO\nTHREE\n',
	],
	[
		diffEditTool,
		[
			{
				path: link,
				diff: '<<<<<<< SEARCH\ntwo\n=======\nTWO\n>>>>>>> REPLACE',
			},
			{
				path: link,
				diff: '<<<<<<< SEARCH\nthree\n=======\nTHREE\n>>>>>>> REPLACE',
			},
		],
		'one\nTWO\nTHREE\n',
	],
	[
		writeFileTool,
		[
			{path: link, content: 'first\n'},
			{path: link, content: 'second\n'},
		],
		'second\n',
	],
];

for (const [tool, calls, expected] of edits) {
	symlinkTest(`${tool.name} edits a file read through a symlink, twice in a row`, async t => {
		await run(readFileTool, {path: link});
		for (const args of calls) {
			t.regex(await run(tool, args), /successfully/i);
		}
		t.is(readFileSync(join(root, 'CLAUDE.md'), 'utf-8'), expected);
		t.true(lstatSync(join(root, link)).isSymbolicLink());
	});

	symlinkTest(`${tool.name} still refuses when the symlink's target changed`, async t => {
		await run(readFileTool, {path: link});
		writeFileSync(join(root, 'CLAUDE.md'), 'one\ntwo\nthree\nuser edit\n');
		t.regex(await run(tool, calls[0]), /^INVALID: /);
		t.is(
			readFileSync(join(root, 'CLAUDE.md'), 'utf-8'),
			'one\ntwo\nthree\nuser edit\n',
		);
	});

	symlinkTest(`${tool.name} still refuses when the symlink was pointed elsewhere`, async t => {
		await run(readFileTool, {path: link});
		writeFileSync(join(root, 'OTHER.md'), 'one\ntwo\nthree\nother\n');
		rmSync(join(root, link));
		symlinkSync('OTHER.md', join(root, link));
		t.regex(await run(tool, calls[0]), /^INVALID: /);
	});

	symlinkTest(`${tool.name} refuses a symlink that leaves the project`, async t => {
		const outside = mkdtempSync(join(tmpdir(), 'symlink-edits-outside-'));
		try {
			writeFileSync(join(outside, 'x.md'), 'one\ntwo\nthree\n');
			rmSync(join(root, link));
			symlinkSync(join(outside, 'x.md'), join(root, link));
			t.regex(
				await run(tool, calls[0]),
				/^INVALID: .*escapes project directory via symlink/,
			);
			t.is(
				readFileSync(join(outside, 'x.md'), 'utf-8'),
				'one\ntwo\nthree\n',
			);
		} finally {
			rmSync(outside, {recursive: true, force: true});
		}
	});
}
