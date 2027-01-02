/**
 * Git Log Tool Tests
 */

import {execFileSync} from 'node:child_process';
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
import {gitLogTool} from './git-log';

// ============================================================================
// Test Helpers
// ============================================================================

console.log(`\ngit-log.spec.tsx – React ${React.version}`);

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

test('git_log tool has correct name', t => {
	t.is(gitLogTool.name, 'git_log');
});

test('git_log tool has AI SDK tool with execute', t => {
	t.truthy(gitLogTool.tool);
	// biome-ignore lint/suspicious/noExplicitAny: Test accessing internal tool structure
	t.is(typeof (gitLogTool.tool as any).execute, 'function');
});

test('git_log tool has formatter function', t => {
	t.is(typeof gitLogTool.formatter, 'function');
});

// ============================================================================
// Formatter Tests
// ============================================================================

test('git_log formatter renders tool name', t => {
	const formatter = gitLogTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({count: 5}, 'Showing 5 commit(s) on main:');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /git_log/);
});

test('git_log formatter shows branch name', t => {
	const formatter = gitLogTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({}, 'Showing 10 commit(s) on feature/test:');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /feature\/test/);
});

test('git_log formatter shows commit count', t => {
	const formatter = gitLogTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({count: 10}, 'Showing 10 commit(s) on main:');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /10 commits/);
});

test('git_log formatter shows author filter', t => {
	const formatter = gitLogTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{author: 'john'},
		'Showing 5 commit(s) on main:',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /author.*john/i);
});

test('git_log formatter shows grep filter', t => {
	const formatter = gitLogTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({grep: 'fix'}, 'Showing 3 commit(s) on main:');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /grep.*fix/i);
});

test('git_log formatter shows file filter', t => {
	const formatter = gitLogTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{file: 'src/index.ts'},
		'Showing 5 commit(s) on main:',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /file.*src\/index\.ts/i);
});

test('git_log formatter shows follow filter', t => {
	const formatter = gitLogTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{file: 'src/index.ts', follow: true},
		'Showing 5 commit(s) on main:',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /file: src\/index\.ts.*follow: true/i);
});

// ============================================================================
// Execution Tests
// ============================================================================

type GitLogArgs = {
	grep?: string;
	branch?: string;
	count?: number | string;
	file?: string;
	follow?: boolean;
};

// biome-ignore lint/suspicious/noExplicitAny: Test accesses the AI SDK execute function.
const executeGitLog = (gitLogTool.tool as any).execute as (
	args: GitLogArgs,
) => Promise<string>;

function git(cwd: string, ...args: string[]): void {
	execFileSync('git', args, {cwd, stdio: 'pipe'});
}

function commit(cwd: string, file: string, message: string): void {
	writeFileSync(join(cwd, file), `${message}\n`);
	git(cwd, 'add', file);
	git(
		cwd,
		'-c',
		'user.email=test@example.com',
		'-c',
		'user.name=Test',
		'-c',
		'commit.gpgsign=false',
		'commit',
		'-q',
		'-m',
		message,
	);
}

/**
 * Runs git_log inside a repo where `feature` has a commit `main` does not,
 * with `main` checked out.
 */
async function runInRepoWithFeatureBranch(
	args: GitLogArgs,
): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-log-test-'));
	const originalCwd = process.cwd();
	try {
		git(dir, 'init', '-q', '-b', 'main');
		commit(dir, 'base.txt', 'base commit');
		git(dir, 'checkout', '-q', '-b', 'feature');
		commit(dir, 'feature.txt', 'feature only commit');
		git(dir, 'checkout', '-q', 'main');
		commit(dir, 'main.txt', 'main only commit');

		process.chdir(dir);
		return await executeGitLog(args);
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
}

test.serial(
	'git_log returns the commits of the requested branch, not HEAD',
	async t => {
		const result = await runInRepoWithFeatureBranch({branch: 'feature'});

		t.regex(result, /^Showing 2 commit\(s\) on feature:/);
		t.regex(result, /feature only commit/);
		t.regex(result, /base commit/);
		t.false(result.includes('main only commit'));
	},
);

test.serial(
	'git_log without a branch still returns the checked-out branch',
	async t => {
		const result = await runInRepoWithFeatureBranch({});

		t.regex(result, /^Showing 2 commit\(s\) on main:/);
		t.regex(result, /main only commit/);
		t.false(result.includes('feature only commit'));
	},
);

test.serial(
	'git_log reports an unknown branch as an error',
	async t => {
		const result = await runInRepoWithFeatureBranch({
			branch: 'does-not-exist',
		});

		t.regex(result, /^Error: .*does-not-exist/);
	},
);

/**
 * Runs git_log inside a repo with both a `docs` branch and a `docs/` folder,
 * with `main` checked out. Without `--` after the revision, git refuses the
 * bare `docs` as ambiguous ("both revision and filename").
 */
async function runInRepoWithBranchNamedLikeAFolder(
	args: GitLogArgs,
): Promise<string> {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-log-test-'));
	const originalCwd = process.cwd();
	try {
		git(dir, 'init', '-q', '-b', 'main');
		mkdirSync(join(dir, 'docs'));
		commit(dir, 'docs/guide.md', 'add the guide');
		git(dir, 'checkout', '-q', '-b', 'docs');
		commit(dir, 'docs/guide.md', 'docs branch rewrites the guide');
		git(dir, 'checkout', '-q', 'main');
		commit(dir, 'main.txt', 'main only commit');

		process.chdir(dir);
		return await executeGitLog(args);
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
}

test.serial(
	'git_log reads a branch named like an existing folder as the branch',
	async t => {
		const result = await runInRepoWithBranchNamedLikeAFolder({branch: 'docs'});

		t.regex(result, /^Showing 2 commit\(s\) on docs:/);
		t.regex(result, /docs branch rewrites the guide/);
		t.false(result.includes('main only commit'));
	},
);

test.serial(
	'git_log narrows a branch named like a folder to a file in it',
	async t => {
		const result = await runInRepoWithBranchNamedLikeAFolder({
			branch: 'docs',
			file: 'docs/guide.md',
		});

		t.regex(result, /^Showing 2 commit\(s\) on docs:/);
		t.regex(result, /docs branch rewrites the guide/);
		t.regex(result, /add the guide/);
	},
);

test.serial(
	'git_log rejects a branch that git would parse as an option',
	async t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-log-test-'));
		const outputFile = join(dir, 'written-by-git.txt');
		const originalCwd = process.cwd();
		try {
			git(dir, 'init', '-q', '-b', 'main');
			commit(dir, 'base.txt', 'base commit');
			process.chdir(dir);

			const result = await executeGitLog({branch: `--output=${outputFile}`});

			t.is(result, `Error: Invalid branch name: --output=${outputFile}`);
			t.false(existsSync(outputFile));
		} finally {
			process.chdir(originalCwd);
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

// One repo with more commits than the 50 commit cap, shared by the count tests.
// fast-import writes all commits in a single git call, which keeps this quick.
let manyCommitsRepo: string | undefined;

function getManyCommitsRepo(): string {
	if (manyCommitsRepo) return manyCommitsRepo;
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-log-test-'));
	git(dir, 'init', '-q', '-b', 'main');
	let stream = '';
	for (let i = 1; i <= 55; i++) {
		const message = `commit ${i}`;
		stream += `commit refs/heads/main
committer Test <test@example.com> ${1700000000 + i} +0000
data ${message.length}
${message}

`;
	}
	execFileSync('git', ['fast-import', '--quiet'], {
		cwd: dir,
		input: stream,
		stdio: ['pipe', 'pipe', 'pipe'],
	});
	manyCommitsRepo = dir;
	return dir;
}

test.after.always(() => {
	if (manyCommitsRepo) {
		rmSync(manyCommitsRepo, {recursive: true, force: true});
	}
});

async function runInRepoWithManyCommits(args: GitLogArgs): Promise<string> {
	const dir = getManyCommitsRepo();
	const originalCwd = process.cwd();
	try {
		process.chdir(dir);
		return await executeGitLog(args);
	} finally {
		process.chdir(originalCwd);
	}
}

test.serial('git_log caps a large count at 50 commits', async t => {
	const result = await runInRepoWithManyCommits({count: 100});

	t.regex(result, /^Showing 50 commit\(s\) on main:/);
});

test.serial(
	'git_log uses the default for a negative count instead of the whole history',
	async t => {
		const result = await runInRepoWithManyCommits({count: -1});

		t.regex(result, /^Showing 10 commit\(s\) on main:/);
	},
);

test.serial('git_log uses the default for a count of zero', async t => {
	const result = await runInRepoWithManyCommits({count: 0});

	t.regex(result, /^Showing 10 commit\(s\) on main:/);
});

test.serial('git_log rounds a fractional count down', async t => {
	const result = await runInRepoWithManyCommits({count: 2.7});

	t.regex(result, /^Showing 2 commit\(s\) on main:/);
});

test.serial('git_log shows at least one commit for a count below 1', async t => {
	const result = await runInRepoWithManyCommits({count: 0.5});

	t.regex(result, /^Showing 1 commit\(s\) on main:/);
});

test.serial('git_log accepts a numeric string count', async t => {
	const result = await runInRepoWithManyCommits({count: '3'});

	t.regex(result, /^Showing 3 commit\(s\) on main:/);
});

test.serial('git_log uses the default for a non-numeric count', async t => {
	const result = await runInRepoWithManyCommits({count: 'abc'});

	t.regex(result, /^Showing 10 commit\(s\) on main:/);
});

test('git_log input schema requires a count of at least 1', t => {
	// biome-ignore lint/suspicious/noExplicitAny: Test accessing internal tool structure
	const schema = (gitLogTool.tool as any).inputSchema.jsonSchema;
	t.is(schema.properties.count.minimum, 1);
});

test('git_log input schema defines follow as a boolean', t => {
	// biome-ignore lint/suspicious/noExplicitAny: Test accessing internal tool structure
	const schema = (gitLogTool.tool as any).inputSchema.jsonSchema;
	t.is(schema.properties.follow.type, 'boolean');
});

test.serial(
	'git_log follows file history past renames when follow is true',
	async t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-log-follow-'));
		const originalCwd = process.cwd();
		try {
			git(dir, 'init', '-q', '-b', 'main');
			commit(dir, 'old-name.txt', 'create original file');
			git(dir, 'mv', 'old-name.txt', 'new-name.txt');
			git(
				dir,
				'-c',
				'user.email=test@example.com',
				'-c',
				'user.name=Test',
				'-c',
				'commit.gpgsign=false',
				'commit',
				'-q',
				'-m',
				'rename file to new-name.txt',
			);

			process.chdir(dir);

			const withoutFollow = await executeGitLog({file: 'new-name.txt'});
			t.regex(withoutFollow, /^Showing 1 commit\(s\) on main:/);
			t.regex(withoutFollow, /rename file to new-name\.txt/);
			t.false(withoutFollow.includes('create original file'));

			const withFollow = await executeGitLog({
				file: 'new-name.txt',
				follow: true,
			});
			t.regex(withFollow, /^Showing 2 commit\(s\) on main:/);
			t.regex(withFollow, /rename file to new-name\.txt/);
			t.regex(withFollow, /create original file/);
		} finally {
			process.chdir(originalCwd);
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial('git_log returns an error when follow is set without file', async t => {
	const result = await executeGitLog({follow: true});
	t.is(result, 'Error: The "follow" option requires a "file" parameter.');

	const blankResult = await executeGitLog({file: '   ', follow: true});
	t.is(blankResult, 'Error: The "follow" option requires a "file" parameter.');
});

test.serial(
	'git_log includes follow in the empty-result filter summary',
	async t => {
		const result = await runInRepoWithFeatureBranch({
			file: 'does-not-exist.txt',
			follow: true,
		});

		t.is(
			result,
			'No commits found matching filters: file: does-not-exist.txt, follow: true',
		);
	},
);

test.serial('git_log surfaces invalid grep patterns from git', async t => {
	const result = await runInRepoWithFeatureBranch({branch: 'main', grep: '['});
	t.regex(result, /^Error: .*\[/);
});

test.serial('git_log reports invalid revision ranges', async t => {
	const result = await runInRepoWithFeatureBranch({branch: 'main..missing'});
	t.regex(result, /^Error: .*main\.\.missing/);
});

test.serial('git_log keeps the filter summary for a valid empty search', async t => {
	const result = await runInRepoWithFeatureBranch({branch: 'main', grep: 'absent'});
	t.is(result, 'No commits found matching filters: branch: main, grep: absent');
});

test.serial('git_log treats brackets in a file name literally', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-log-test-'));
	const originalCwd = process.cwd();
	try {
		git(dir, 'init', '-q', '-b', 'main');
		commit(dir, '[id].ts', 'add dynamic route');
		commit(dir, 'i.ts', 'add first sibling');
		commit(dir, 'd.ts', 'add second sibling');

		process.chdir(dir);
		const result = await executeGitLog({file: '[id].ts'});
		t.regex(result, /add dynamic route/);
		t.notRegex(result, /sibling/);
	} finally {
		process.chdir(originalCwd);
		rmSync(dir, {recursive: true, force: true});
	}
});
