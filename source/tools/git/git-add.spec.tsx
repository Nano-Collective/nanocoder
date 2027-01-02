/**
 * Git Add Tool Tests
 */

import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import React from 'react';
import test from 'ava';
import {render} from 'ink-testing-library';
import {ThemeContext} from '../../hooks/useTheme';
import {themes} from '../../config/themes';
import {gitAddTool} from './git-add';

// ============================================================================
// Test Helpers
// ============================================================================

console.log(`\ngit-add.spec.tsx – React ${React.version}`);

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
// Tool Definition Tests
// ============================================================================

test('git_add tool has correct name', t => {
	t.is(gitAddTool.name, 'git_add');
});

test('git_add tool has AI SDK tool with execute', t => {
	t.truthy(gitAddTool.tool);
	// biome-ignore lint/suspicious/noExplicitAny: Test accessing internal tool structure
	t.is(typeof (gitAddTool.tool as any).execute, 'function');
});

test('git_add tool has formatter function', t => {
	t.is(typeof gitAddTool.formatter, 'function');
});

// ============================================================================
// Formatter Tests
// ============================================================================

test('git_add formatter renders tool name', t => {
	const formatter = gitAddTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({all: true}, 'Staged 3 file(s)');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /git_add/);
});

test('git_add formatter shows all mode', t => {
	const formatter = gitAddTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({all: true}, '');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /all/i);
});

test('git_add formatter shows specific files mode', t => {
	const formatter = gitAddTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({files: ['file1.ts', 'file2.ts']}, '');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /2 specific file/i);
});

test('git_add formatter shows update mode', t => {
	const formatter = gitAddTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({update: true}, '');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /tracked files only/i);
});

test('git_add formatter shows staging stats', t => {
	const formatter = gitAddTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({all: true}, 'Staged 5 file(s) (+100, -50)');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /5 files/);
	t.regex(output!, /\+100/);
	t.regex(output!, /-50/);
});

test('git_add formatter shows no changes warning', t => {
	const formatter = gitAddTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({all: true}, 'No changes to stage');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /No changes/i);
});

// ============================================================================
// Mode Tests
// ============================================================================

interface AddArgs {
	files?: string[];
	all?: boolean;
	update?: boolean;
}

function preview(args: AddArgs): string {
	const element = gitAddTool.formatter!(args, '') as React.ReactElement;
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);
	// The frame wraps at the terminal width
	return lastFrame()!.replace(/\s+/g, ' ');
}

/** Runs git_add in a repository with a changed a.ts and b.ts and a new extra.ts. */
async function addInRepo(
	args: AddArgs,
): Promise<{result: string; staged: string[]}> {
	const originalCwd = process.cwd();
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-add-test-'));
	const git = (...gitArgs: string[]) =>
		execFileSync('git', gitArgs, {cwd: dir, encoding: 'utf8'});

	try {
		git('init', '-q');
		git('config', 'user.name', 'Test');
		git('config', 'user.email', 'test@example.com');
		git('config', 'commit.gpgsign', 'false');
		writeFileSync(join(dir, 'a.ts'), 'a\n');
		writeFileSync(join(dir, 'b.ts'), 'b\n');
		git('add', '-A');
		git('commit', '-q', '-m', 'initial');
		writeFileSync(join(dir, 'a.ts'), 'a changed\n');
		writeFileSync(join(dir, 'b.ts'), 'b changed\n');
		writeFileSync(join(dir, 'extra.ts'), 'extra\n');

		process.chdir(dir);
		// biome-ignore lint/suspicious/noExplicitAny: Test accessing internal tool structure
		const result = await (gitAddTool.tool as any).execute(args, {
			toolCallId: 'test',
			messages: [],
		});
		const staged = git('diff', '--cached', '--name-only')
			.split('\n')
			.filter(Boolean);
		return {result, staged};
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
}

const conflicts: Array<{args: AddArgs; options: string[]}> = [
	{args: {files: ['a.ts'], all: true}, options: ['files', 'all']},
	{args: {files: ['a.ts'], update: true}, options: ['files', 'update']},
	{args: {all: true, update: true}, options: ['all', 'update']},
	{
		args: {files: ['a.ts'], all: true, update: true},
		options: ['files', 'all', 'update'],
	},
];

for (const {args, options} of conflicts) {
	test.serial(`git_add rejects ${options.join(' with ')}`, async t => {
		const {result, staged} = await addInRepo(args);
		t.deepEqual(staged, []);
		t.true(result.startsWith(`Error: ${options.join(' and ')} cannot`), result);
		t.true(
			preview(args).includes(
				`conflicting options (${options.join(', ')}), nothing will be staged`,
			),
		);
	});
}

const singleModes: Array<{args: AddArgs; mode: string; staged: string[]}> = [
	{args: {files: ['a.ts']}, mode: '1 specific file(s)', staged: ['a.ts']},
	{
		args: {files: ['a.ts'], all: false, update: false},
		mode: '1 specific file(s)',
		staged: ['a.ts'],
	},
	{
		args: {update: true},
		mode: 'tracked files only',
		staged: ['a.ts', 'b.ts'],
	},
	{
		args: {files: [], update: true},
		mode: 'tracked files only',
		staged: ['a.ts', 'b.ts'],
	},
	{args: {all: true}, mode: 'all', staged: ['a.ts', 'b.ts', 'extra.ts']},
	{args: {}, mode: 'all', staged: ['a.ts', 'b.ts', 'extra.ts']},
];

for (const {args, mode, staged} of singleModes) {
	test.serial(
		`git_add stages what it previews for ${JSON.stringify(args)}`,
		async t => {
			t.true(preview(args).includes(`Mode: ${mode}`));
			t.deepEqual((await addInRepo(args)).staged, staged);
		},
	);
}
