/**
 * Git Diff Tool Tests
 */

import {execSync} from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import React from 'react';
import test from 'ava';
import {render} from 'ink-testing-library';
import {ThemeContext} from '../../hooks/useTheme';
import {themes} from '../../config/themes';
import {resetSessionCwd, setProjectRoot, setSessionCwd} from '@/services/session-cwd';
import {gitDiffTool} from './git-diff';

// ============================================================================
// Test Helpers
// ============================================================================

console.log(`\ngit-diff.spec.tsx – React ${React.version}`);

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

test('git_diff tool has correct name', t => {
	t.is(gitDiffTool.name, 'git_diff');
});

test('git_diff tool has AI SDK tool with execute', t => {
	t.truthy(gitDiffTool.tool);
	// biome-ignore lint/suspicious/noExplicitAny: Test accessing internal tool structure
	t.is(typeof (gitDiffTool.tool as any).execute, 'function');
});

test('git_diff tool has formatter function', t => {
	t.is(typeof gitDiffTool.formatter, 'function');
});

test.serial(
	'git_diff preserves bounded patch output for an oversized file-scoped diff',
	async t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-diff-test-'));
		const originalCwd = process.cwd();

		try {
			execSync('git init -q -b main', {cwd: dir});
			execSync('git config user.email test@example.com', {cwd: dir});
			execSync('git config user.name Test', {cwd: dir});

			const file = join(dir, 'large.txt');
			writeFileSync(file, 'baseline\n');
			execSync('git add large.txt', {cwd: dir});
			execSync('git commit -q -m baseline', {cwd: dir});
			writeFileSync(
				file,
				`${Array.from({length: 600}, (_, index) => `line ${index + 1}`).join('\n')}\n`,
			);

			process.chdir(dir);
			// biome-ignore lint/suspicious/noExplicitAny: Test accesses the AI SDK execute function.
			const execute = (gitDiffTool.tool as any).execute as (
				args: {file?: string; stat?: boolean},
			) => Promise<string>;
			const result = await execute({file: 'large.txt'});

			t.regex(result, /diff --git a\/large\.txt b\/large\.txt/);
			t.regex(result, /^\+line 1$/m);
			t.regex(result, /^\+line 600$/m);
			t.regex(result, /Diff truncated: showing first 250 and last 250/);
			t.false(result.includes('Use the file parameter'));
		} finally {
			process.chdir(originalCwd);
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

// #2569: after a `cd pkg`, `read_file` resolves `a.txt` against the session
// cwd. git_diff has to mean the same file, or it reports "No unstaged changes"
// for a file the model just watched the user edit.
test.serial(
	'git_diff resolves a bare file against the session cwd after a cd',
	async t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-diff-cwd-'));

		try {
			execSync('git init -q -b main', {cwd: dir});
			execSync('git config user.email test@example.com', {cwd: dir});
			execSync('git config user.name Test', {cwd: dir});
			mkdirSync(join(dir, 'pkg'));
			writeFileSync(join(dir, 'pkg', 'a.txt'), 'baseline\n');
			execSync('git add .', {cwd: dir});
			execSync('git commit -q -m baseline', {cwd: dir});
			writeFileSync(join(dir, 'pkg', 'a.txt'), 'changed in pkg\n');

			setProjectRoot(dir);
			setSessionCwd(join(dir, 'pkg'));

			// biome-ignore lint/suspicious/noExplicitAny: Test accesses the AI SDK execute function.
			const execute = (gitDiffTool.tool as any).execute as (args: {
				file?: string;
			}) => Promise<string>;
			const result = await execute({file: 'a.txt'});

			t.regex(result, /diff --git a\/pkg\/a\.txt b\/pkg\/a\.txt/);
			t.regex(result, /^\+changed in pkg$/m);
		} finally {
			resetSessionCwd();
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'git_diff caps oversized multi-file stats while preserving the total file count',
	async t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-diff-test-'));
		const originalCwd = process.cwd();

		try {
			execSync('git init -q -b main', {cwd: dir});
			execSync('git config user.email test@example.com', {cwd: dir});
			execSync('git config user.name Test', {cwd: dir});

			for (let index = 1; index <= 25; index++) {
				writeFileSync(
					join(dir, `file-${String(index).padStart(2, '0')}.txt`),
					'baseline\n',
				);
			}
			execSync('git add .', {cwd: dir});
			execSync('git commit -q -m baseline', {cwd: dir});

			for (let index = 1; index <= 25; index++) {
				writeFileSync(
					join(dir, `file-${String(index).padStart(2, '0')}.txt`),
					`${Array.from(
						{length: 25},
						(_, lineIndex) => `file ${index} line ${lineIndex + 1}`,
					).join('\n')}\n`,
				);
			}

			process.chdir(dir);
			// biome-ignore lint/suspicious/noExplicitAny: Test accesses the AI SDK execute function.
			const execute = (gitDiffTool.tool as any).execute as (
				args: {stat?: boolean},
			) => Promise<string>;
			const result = await execute({});

			t.regex(result, /file-01\.txt/);
			t.regex(result, /file-20\.txt/);
			t.false(result.includes('file-21.txt'));
			t.regex(result, /25 files changed/);
			t.regex(result, /Diff is too large to return in full/);
		} finally {
			process.chdir(originalCwd);
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Base Validation Tests (#2199)
// ============================================================================

test.serial(
	'git_diff rejects a base that git would parse as an option',
	async t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-diff-test-'));
		const outputFile = join(dir, 'written-by-git.txt');
		const originalCwd = process.cwd();

		try {
			execSync('git init -q -b main', {cwd: dir});
			execSync('git config user.email test@example.com', {cwd: dir});
			execSync('git config user.name Test', {cwd: dir});

			const file = join(dir, 'f.txt');
			writeFileSync(file, 'baseline\n');
			execSync('git add f.txt', {cwd: dir});
			execSync('git commit -q -m baseline', {cwd: dir});
			writeFileSync(file, 'modified\n');

			process.chdir(dir);
			// biome-ignore lint/suspicious/noExplicitAny: Test accesses the AI SDK execute function.
			const execute = (gitDiffTool.tool as any).execute as (
				args: {base?: string},
			) => Promise<string>;
			const result = await execute({base: `--output=${outputFile}`});

			t.is(result, `Error: Invalid base: --output=${outputFile}`);
			t.false(existsSync(outputFile));
		} finally {
			process.chdir(originalCwd);
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial('git_diff rejects --ext-diff as a base', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-diff-test-'));
	const originalCwd = process.cwd();

	try {
		execSync('git init -q -b main', {cwd: dir});
		execSync('git config user.email test@example.com', {cwd: dir});
		execSync('git config user.name Test', {cwd: dir});

		const file = join(dir, 'f.txt');
		writeFileSync(file, 'baseline\n');
		execSync('git add f.txt', {cwd: dir});
		execSync('git commit -q -m baseline', {cwd: dir});
		writeFileSync(file, 'modified\n');

		process.chdir(dir);
		// biome-ignore lint/suspicious/noExplicitAny: Test accesses the AI SDK execute function.
		const execute = (gitDiffTool.tool as any).execute as (
			args: {base?: string},
		) => Promise<string>;
		const result = await execute({base: '--ext-diff'});

		t.is(result, 'Error: Invalid base: --ext-diff');
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial(
	'git_diff still diffs against a legitimate base',
	async t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-diff-test-'));
		const originalCwd = process.cwd();

		try {
			execSync('git init -q -b main', {cwd: dir});
			execSync('git config user.email test@example.com', {cwd: dir});
			execSync('git config user.name Test', {cwd: dir});

			const file = join(dir, 'f.txt');
			writeFileSync(file, 'baseline\n');
			execSync('git add f.txt', {cwd: dir});
			execSync('git commit -q -m baseline', {cwd: dir});
			writeFileSync(file, 'modified\n');

			process.chdir(dir);
			// biome-ignore lint/suspicious/noExplicitAny: Test accesses the AI SDK execute function.
			const execute = (gitDiffTool.tool as any).execute as (
				args: {base?: string},
			) => Promise<string>;
			const result = await execute({base: 'HEAD'});

			t.regex(result, /diff --git a\/f\.txt b\/f\.txt/);
			t.regex(result, /^\+modified$/m);
		} finally {
			process.chdir(originalCwd);
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Formatter Tests
// ============================================================================

test('git_diff formatter renders tool name', t => {
	const formatter = gitDiffTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({staged: true}, 'diff --git a/file.ts b/file.ts');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /git_diff/);
});

test('git_diff formatter shows staged comparison', t => {
	const formatter = gitDiffTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({staged: true}, 'diff output');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /staged/i);
});

test('git_diff formatter shows working tree comparison', t => {
	const formatter = gitDiffTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({}, 'diff output');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /working tree/i);
});

test('git_diff formatter shows base branch comparison', t => {
	const formatter = gitDiffTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({base: 'main'}, 'diff output');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /main/);
});

test('git_diff formatter shows no changes message', t => {
	const formatter = gitDiffTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({}, 'No staged changes');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /No changes/i);
});

test('git_diff formatter shows file stats', t => {
	const formatter = gitDiffTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{},
		'diff output\n3 files changed, 10 insertions(+), 5 deletions(-)',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /3 files/);
	t.regex(output!, /\+10/);
	t.regex(output!, /-5/);
});
