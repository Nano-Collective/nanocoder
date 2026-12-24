/**
 * Git Blame Tool Tests
 */

import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import {themes} from '../../config/themes';
import {ThemeContext} from '../../hooks/useTheme';
import {gitBlameTool} from './git-blame';

console.log(`\ngit-blame.spec.tsx – React ${React.version}`);

type GitBlameArgs = {
	path: string;
	startLine?: number;
	endLine?: number;
	rev?: string;
};

// biome-ignore lint/suspicious/noExplicitAny: Test accesses the AI SDK execute function.
const executeGitBlame = (gitBlameTool.tool as any).execute as (
	args: GitBlameArgs,
) => Promise<string>;

function git(cwd: string, ...args: string[]): string {
	return execFileSync('git', args, {
		cwd,
		stdio: 'pipe',
		encoding: 'utf8',
	}).trim();
}

function commitAs(
	cwd: string,
	author: string,
	date: string,
	file: string,
	content: string,
): void {
	writeFileSync(join(cwd, file), content);
	git(cwd, 'add', file);
	execFileSync(
		'git',
		[
			'-c',
			`user.name=${author}`,
			'-c',
			'user.email=test@example.com',
			'-c',
			'commit.gpgsign=false',
			'commit',
			'-q',
			'-m',
			`${author} edits ${file}`,
		],
		{
			cwd,
			stdio: 'pipe',
			env: {...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date},
		},
	);
}

/**
 * A repo where Alice wrote four lines of a.txt and Bob later rewrote the
 * third. Bob's commit is late in the evening at UTC-3, already the next day
 * in UTC.
 */
async function inBlameRepo(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-blame-test-'));
	const originalCwd = process.cwd();
	try {
		git(dir, 'init', '-q', '-b', 'main');
		commitAs(
			dir,
			'Alice',
			'2024-03-05T10:00:00+0000',
			'a.txt',
			'one\ntwo\nthree\nfour\n',
		);
		commitAs(
			dir,
			'Bob',
			'2024-06-07T23:30:00-0300',
			'a.txt',
			'one\ntwo\nTHREE\nfour\n',
		);
		process.chdir(dir);
		await run(dir);
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
}

const shortHash = (dir: string, rev: string) =>
	git(dir, 'rev-parse', rev).slice(0, 8);

test('git_blame is read-only and requires path', t => {
	t.is(gitBlameTool.name, 'git_blame');
	t.true(gitBlameTool.readOnly);
	// biome-ignore lint/suspicious/noExplicitAny: Test reads the JSON schema.
	const schema = (gitBlameTool.tool as any).inputSchema.jsonSchema;
	t.deepEqual(schema.required, ['path']);
});

test.serial(
	'git_blame returns hash, author, date and content for a line range',
	async t => {
		await inBlameRepo(async dir => {
			const result = await executeGitBlame({
				path: 'a.txt',
				startLine: 2,
				endLine: 3,
			});

			t.is(
				result,
				[
					'Blame for a.txt, lines 2-3:',
					'',
					`${shortHash(dir, 'HEAD~1')} (Alice 2024-03-05 2) two`,
					`${shortHash(dir, 'HEAD')} (Bob 2024-06-07 3) THREE`,
				].join('\n'),
			);
		});
	},
);

test.serial('git_blame blames the file as it was at rev', async t => {
	await inBlameRepo(async dir => {
		const result = await executeGitBlame({
			path: 'a.txt',
			startLine: 3,
			endLine: 3,
			rev: 'HEAD~1',
		});

		t.is(
			result,
			[
				'Blame for a.txt, lines 3-3 at HEAD~1:',
				'',
				`${shortHash(dir, 'HEAD~1')} (Alice 2024-03-05 3) three`,
			].join('\n'),
		);
	});
});

test.serial('git_blame without a range stops at the end of a short file', async t => {
	await inBlameRepo(async () => {
		const result = await executeGitBlame({path: 'a.txt', startLine: 3});

		t.regex(result, /^Blame for a\.txt, lines 3-4:/);
		t.is(result.split('\n').length, 4);
	});
});

test.serial('git_blame caps a long file when no range is given', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-blame-test-'));
	const originalCwd = process.cwd();
	try {
		git(dir, 'init', '-q', '-b', 'main');
		const content = Array.from({length: 250}, (_, i) => `line ${i + 1}`);
		commitAs(dir, 'Alice', '2024-03-05T10:00:00+0000', 'long.txt', `${content.join('\n')}\n`);
		process.chdir(dir);

		const result = await executeGitBlame({path: 'long.txt'});
		const blamed = result.split('\n').filter(line => / \(Alice /.test(line));

		t.regex(result, /^Blame for long\.txt, lines 1-200:/);
		t.is(blamed.length, 200);
		t.true(blamed[199].endsWith(') line 200'));
		t.true(
			result.endsWith(
				'Showing 200 lines. Pass startLine and endLine to see other lines.',
			),
		);
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('git_blame refuses a revision git would parse as an option', async t => {
	await inBlameRepo(async dir => {
		const outputFile = join(dir, 'written-by-git.txt');

		const result = await executeGitBlame({
			path: 'a.txt',
			rev: `--output=${outputFile}`,
		});

		t.is(result, `Error: Invalid revision: --output=${outputFile}`);
		t.false(existsSync(outputFile));
	});
});

test.serial('git_blame reports a revision that does not exist', async t => {
	await inBlameRepo(async () => {
		const result = await executeGitBlame({path: 'a.txt', rev: 'no-such-rev'});

		t.true(result.startsWith('Error: '));
		t.true(result.includes('no-such-rev'));
	});
});

test.serial('git_blame refuses a path outside the project', async t => {
	await inBlameRepo(async () => {
		const result = await executeGitBlame({path: '../outside.txt'});

		t.regex(result, /^Error: Invalid path: \.\.\/outside\.txt/);
	});
});

test.serial('git_blame refuses an endLine before startLine', async t => {
	const result = await executeGitBlame({path: 'a.txt', startLine: 5, endLine: 2});

	t.is(
		result,
		'Error: endLine must be a whole number no smaller than startLine (5), got 2.',
	);
});

test('git_blame formatter renders the tool name and range', t => {
	const element = gitBlameTool.formatter?.(
		{path: 'a.txt'},
		'Blame for a.txt, lines 2-3:\n',
	);
	const {lastFrame} = render(
		<ThemeContext.Provider
			value={{
				currentTheme: 'tokyo-night',
				colors: themes['tokyo-night'].colors,
				setCurrentTheme: () => {},
			}}
		>
			{element}
		</ThemeContext.Provider>,
	);

	const output = lastFrame() ?? '';
	t.regex(output, /git_blame/);
	t.regex(output, /a\.txt/);
	t.regex(output, /2-3/);
});
