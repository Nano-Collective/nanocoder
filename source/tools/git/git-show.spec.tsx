/**
 * Git Show Tool Tests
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
import {gitShowTool} from './git-show';

console.log(`\ngit-show.spec.tsx – React ${React.version}`);

type GitShowArgs = {
	rev: string;
	path?: string;
	fileAtRevision?: boolean;
	stat?: boolean;
	maxLines?: number;
};

// biome-ignore lint/suspicious/noExplicitAny: Test accesses the AI SDK execute function.
const executeGitShow = (gitShowTool.tool as any).execute as (
	args: GitShowArgs,
) => Promise<string>;

function git(cwd: string, ...args: string[]): string {
	return execFileSync(
		'git',
		[
			'-c',
			'user.email=test@example.com',
			'-c',
			'user.name=Test',
			'-c',
			'commit.gpgsign=false',
			...args,
		],
		{cwd, stdio: 'pipe', encoding: 'utf8'},
	).trim();
}

function commit(cwd: string, files: Record<string, string>, message: string) {
	for (const [file, content] of Object.entries(files)) {
		writeFileSync(join(cwd, file), content);
		git(cwd, 'add', file);
	}
	git(cwd, 'commit', '-q', '-m', message);
}

/** Runs `run` with the working directory in a fresh repo built by `setup`. */
async function inRepo(
	setup: (dir: string) => void,
	run: (dir: string) => Promise<void>,
): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-show-test-'));
	const originalCwd = process.cwd();
	try {
		git(dir, 'init', '-q', '-b', 'main');
		setup(dir);
		process.chdir(dir);
		await run(dir);
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
}

test('git_show is read-only and requires rev', t => {
	t.is(gitShowTool.name, 'git_show');
	t.true(gitShowTool.readOnly);
	// biome-ignore lint/suspicious/noExplicitAny: Test reads the JSON schema.
	const schema = (gitShowTool.tool as any).inputSchema.jsonSchema;
	t.deepEqual(schema.required, ['rev']);
});

test.serial(
	'git_show returns the header, message and patch of a commit',
	async t => {
		await inRepo(
			dir => {
				commit(dir, {'a.txt': 'one\n'}, 'add a');
				commit(dir, {'a.txt': 'one\ntwo\n'}, 'append two to a');
			},
			async dir => {
				const result = await executeGitShow({rev: 'HEAD'});

				t.true(result.startsWith(`commit ${git(dir, 'rev-parse', 'HEAD')}`));
				t.regex(result, /^Author: Test <test@example\.com>$/m);
				t.regex(result, /^ {4}append two to a$/m);
				t.regex(result, /^diff --git a\/a\.txt b\/a\.txt$/m);
				t.regex(result, /^\+two$/m);
			},
		);
	},
);

test.serial('git_show shows both parents of a merge commit', async t => {
	await inRepo(
		dir => {
			commit(dir, {'base.txt': 'base\n'}, 'base');
			git(dir, 'checkout', '-q', '-b', 'feature');
			commit(dir, {'feature.txt': 'feature\n'}, 'feature work');
			git(dir, 'checkout', '-q', 'main');
			commit(dir, {'main.txt': 'main\n'}, 'main work');
			git(dir, 'merge', '-q', '--no-ff', '-m', 'merge feature', 'feature');
		},
		async dir => {
			const result = await executeGitShow({rev: 'HEAD'});
			const mainParent = git(dir, 'rev-parse', '--short', 'HEAD^1');
			const featureParent = git(dir, 'rev-parse', '--short', 'HEAD^2');

			t.regex(
				result,
				new RegExp(`^Merge: ${mainParent}\\w* ${featureParent}\\w*$`, 'm'),
			);
			t.regex(result, /^ {4}merge feature$/m);
		},
	);
});

test.serial('git_show reports a revision that does not exist', async t => {
	await inRepo(
		dir => commit(dir, {'a.txt': 'one\n'}, 'add a'),
		async () => {
			const result = await executeGitShow({rev: 'no-such-revision'});

			t.true(result.startsWith('Error: '));
			t.true(result.includes('no-such-revision'));
		},
	);
});

test.serial('git_show refuses a revision git would parse as an option', async t => {
	await inRepo(
		dir => commit(dir, {'a.txt': 'one\n'}, 'add a'),
		async dir => {
			const outputFile = join(dir, 'written-by-git.txt');

			const result = await executeGitShow({rev: `--output=${outputFile}`});

			t.is(result, `Error: Invalid revision: --output=${outputFile}`);
			t.false(existsSync(outputFile));
		},
	);
});

test.serial('git_show limits the patch to path', async t => {
	await inRepo(
		dir => commit(dir, {'a.txt': 'a\n', 'b.txt': 'b\n'}, 'add a and b'),
		async () => {
			const result = await executeGitShow({rev: 'HEAD', path: 'a.txt'});

			t.regex(result, /^diff --git a\/a\.txt b\/a\.txt$/m);
			t.false(result.includes('b.txt'));
		},
	);
});

test.serial('git_show returns a file as it was at a revision', async t => {
	await inRepo(
		dir => {
			commit(dir, {'a.txt': 'first version\n'}, 'add a');
			commit(dir, {'a.txt': 'second version\n'}, 'rewrite a');
		},
		async () => {
			const result = await executeGitShow({
				rev: 'HEAD~1',
				path: 'a.txt',
				fileAtRevision: true,
			});

			t.is(result, 'first version');
		},
	);
});

test.serial('git_show requires path with fileAtRevision', async t => {
	const result = await executeGitShow({rev: 'HEAD', fileAtRevision: true});

	t.is(
		result,
		'Error: The "fileAtRevision" option requires a "path" parameter.',
	);
});

test.serial('git_show refuses a path outside the project', async t => {
	await inRepo(
		dir => commit(dir, {'a.txt': 'one\n'}, 'add a'),
		async () => {
			const result = await executeGitShow({
				rev: 'HEAD',
				path: '../outside.txt',
				fileAtRevision: true,
			});

			t.regex(result, /^Error: Invalid path: \.\.\/outside\.txt/);
		},
	);
});

test.serial('git_show with stat lists the files without the patch', async t => {
	await inRepo(
		dir => commit(dir, {'a.txt': 'a\n', 'b.txt': 'b\n'}, 'add a and b'),
		async () => {
			const result = await executeGitShow({rev: 'HEAD', stat: true});

			t.regex(result, /2 files changed, 2 insertions\(\+\)/);
			t.false(result.includes('@@'));
		},
	);
});

test.serial(
	'git_show truncates a large commit and says how to narrow it',
	async t => {
		const big = Array.from({length: 300}, (_, i) => `line ${i + 1}`).join('\n');
		await inRepo(
			dir => commit(dir, {'big.txt': `${big}\n`}, 'add big'),
			async () => {
				const result = await executeGitShow({rev: 'HEAD', maxLines: 40});
				const lines = result.split('\n');

				t.true(lines.length < 50, `got ${lines.length} lines`);
				t.regex(result, /^commit [0-9a-f]{40}$/m);
				t.true(
					result.endsWith(
						'Pass stat: true to list the changed files, path to limit the patch to one file, or a larger maxLines (up to 2000).',
					),
				);
			},
		);
	},
);

test('git_show formatter renders the tool name and revision', t => {
	const element = gitShowTool.formatter?.({rev: 'HEAD~2', stat: true}, '');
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
	t.regex(output, /git_show/);
	t.regex(output, /HEAD~2/);
	t.regex(output, /stat only/);
});
