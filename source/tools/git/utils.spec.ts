/**
 * Git Utils Tests
 */

import {execFileSync, execSync} from 'node:child_process';
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {
	parseGitStatus,
	execGit,
	execGitBuffer,
	execGitReadOnly,
	execGitReadOnlySync,
	getCommits,
	isGitAvailable,
	isGhAvailable,
	resetBinaryAvailabilityCacheForTests,
	getCurrentBranchSync,
	getDefaultBranchSync,
	getGitStatusSummarySync,
	isRebaseInProgress,
	pushBranch,
	truncateDiff,
} from './utils';

// ============================================================================
// Test Helpers
// ============================================================================

console.log('\nutils.spec.ts – Git Utilities');

test('execGitBuffer preserves binary stdout and execGit honors cancellation', async t => {
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: '/dev/null',
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_TERMINAL_PROMPT: '0',
	};
	const directory = mkdtempSync(join(tmpdir(), 'nanocoder-git-buffer-'));
	const repository = join(directory, 'repo');
	const hooks = join(repository, '.empty-hooks');
	mkdirSync(hooks, {recursive: true});
	t.teardown(() => rmSync(directory, {recursive: true, force: true}));
	execFileSync('git', ['init', '--initial-branch=main', repository], {
		stdio: 'ignore',
		env,
	});
	execFileSync('git', ['-C', repository, 'config', 'user.name', 'Git test'], {env});
	execFileSync('git', [
		'-C',
		repository,
		'config',
		'user.email',
		'git-test@example.test',
	], {env});
	execFileSync('git', ['-C', repository, 'config', 'core.hooksPath', hooks], {env});
	const contents = Buffer.concat([
		Buffer.alloc(65_535, 0x61),
		Buffer.from('€\0'),
		Buffer.alloc(70_000, 0x62),
		Buffer.from('\n'),
	]);
	writeFileSync(join(repository, 'binary.bin'), contents);
	execFileSync('git', ['-C', repository, 'add', '--', 'binary.bin'], {env});
	execFileSync('git', ['-C', repository, 'commit', '-m', 'test binary output'], {
		stdio: 'ignore',
		env,
	});
	const oid = execFileSync('git', ['-C', repository, 'rev-parse', 'HEAD'], {
		encoding: 'utf8',
		env,
	}).trim();
	const output = await execGitBuffer([
		'-C',
		repository,
		'cat-file',
		'blob',
		`${oid}:binary.bin`,
	]);
	t.deepEqual(output, contents);

	const controller = new AbortController();
	controller.abort();
	await t.throwsAsync(
		execGit(['--version'], undefined, {signal: controller.signal}),
		{message: 'Git command cancelled'},
	);
});

// ============================================================================
// Availability Check Tests
// ============================================================================

test('isGitAvailable returns boolean', t => {
	const result = isGitAvailable();
	t.is(typeof result, 'boolean');
});

test('isGhAvailable returns boolean', t => {
	const result = isGhAvailable();
	t.is(typeof result, 'boolean');
});

test.serial(
	'PATH scan matches exec verdict for non-executable binaries (Unix only)',
	t => {
		if (process.platform === 'win32') {
			t.pass('executable bits are not meaningful on Windows; skipping');
			return;
		}
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-path-scan-'));
		const originalPath = process.env.PATH;
		const fixture = join(dir, 'git');
		try {
			writeFileSync(fixture, '#!/bin/sh\nexit 0\n');

			// Present but not executable: a shell could not exec it, so the
			// scan must report git unavailable — same verdict execSync gives.
			chmodSync(fixture, 0o644);
			process.env.PATH = dir;
			resetBinaryAvailabilityCacheForTests();
			t.false(isGitAvailable(), 'non-executable git on PATH is not available');

			// Flip the executable bit: now the scan finds it.
			chmodSync(fixture, 0o755);
			resetBinaryAvailabilityCacheForTests();
			t.true(isGitAvailable(), 'executable git on PATH is available');
		} finally {
			process.env.PATH = originalPath;
			resetBinaryAvailabilityCacheForTests();
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial('PATH scan honours quoted PATH entries', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-quoted-path-'));
	const originalPath = process.env.PATH;
	const binaryName = process.platform === 'win32' ? 'git.cmd' : 'git';
	try {
		writeFileSync(
			join(dir, binaryName),
			process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n',
		);
		chmodSync(join(dir, binaryName), 0o755);

		// cmd.exe accepts quoted PATH entries like "C:\Program Files\Git\cmd";
		// the old `git --version` check resolved them, so the scan must too —
		// otherwise git tools would silently disappear for those installs.
		process.env.PATH = `"${dir}"`;
		resetBinaryAvailabilityCacheForTests();
		t.true(
			isGitAvailable(),
			'quoted PATH entry should still resolve the binary',
		);
	} finally {
		process.env.PATH = originalPath;
		resetBinaryAvailabilityCacheForTests();
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('PATH scan ignores directories named like the binary', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-path-dir-'));
	const originalPath = process.env.PATH;
	const binaryName = process.platform === 'win32' ? 'git.cmd' : 'git';
	try {
		mkdirSync(join(dir, binaryName));

		process.env.PATH = dir;
		resetBinaryAvailabilityCacheForTests();
		t.false(
			isGitAvailable(),
			'a directory on PATH must not count as an installed binary',
		);
	} finally {
		process.env.PATH = originalPath;
		resetBinaryAvailabilityCacheForTests();
		rmSync(dir, {recursive: true, force: true});
	}
});

// ============================================================================
// parseGitStatus Tests
// ============================================================================

test('parseGitStatus parses staged modified files', t => {
	const statusOutput = `M  src/file1.ts
A  src/file2.ts`;

	const result = parseGitStatus(statusOutput);
	t.is(result.staged.length, 2);
	t.is(result.staged[0]?.status, 'modified');
	t.is(result.staged[0]?.path, 'src/file1.ts');
	t.is(result.staged[1]?.status, 'added');
	t.is(result.staged[1]?.path, 'src/file2.ts');
});

test('parseGitStatus parses staged deleted files', t => {
	const statusOutput = `D  deleted-file.ts`;

	const result = parseGitStatus(statusOutput);
	t.is(result.staged.length, 1);
	t.is(result.staged[0]?.status, 'deleted');
	t.is(result.staged[0]?.path, 'deleted-file.ts');
});

test('parseGitStatus parses staged renamed files', t => {
	const statusOutput = `R  old-name.ts -> new-name.ts`;

	const result = parseGitStatus(statusOutput);
	t.is(result.staged.length, 1);
	t.is(result.staged[0]?.status, 'renamed');
});

test('parseGitStatus parses unstaged modified files', t => {
	const statusOutput = ` M src/file1.ts
 D src/file2.ts`;

	const result = parseGitStatus(statusOutput);
	t.is(result.unstaged.length, 2);
	t.is(result.unstaged[0]?.status, 'modified');
	t.is(result.unstaged[1]?.status, 'deleted');
});

test('parseGitStatus parses untracked files', t => {
	const statusOutput = `?? new-file.ts
?? another-file.ts`;

	const result = parseGitStatus(statusOutput);
	t.is(result.untracked.length, 2);
	t.true(result.untracked.includes('new-file.ts'));
	t.true(result.untracked.includes('another-file.ts'));
});

test('parseGitStatus handles empty input', t => {
	const result = parseGitStatus('');
	t.is(result.staged.length, 0);
	t.is(result.unstaged.length, 0);
	t.is(result.untracked.length, 0);
	t.is(result.conflicts.length, 0);
});

test('parseGitStatus detects conflicts - UU', t => {
	const statusOutput = `UU conflicted-file.ts`;

	const result = parseGitStatus(statusOutput);
	t.is(result.conflicts.length, 1);
	t.is(result.conflicts[0], 'conflicted-file.ts');
});

test('parseGitStatus detects conflicts - AA', t => {
	const statusOutput = `AA both-added.ts`;

	const result = parseGitStatus(statusOutput);
	t.is(result.conflicts.length, 1);
	t.is(result.conflicts[0], 'both-added.ts');
});

test('parseGitStatus detects conflicts - DD', t => {
	const statusOutput = `DD both-deleted.ts`;

	const result = parseGitStatus(statusOutput);
	t.is(result.conflicts.length, 1);
});

test('parseGitStatus handles mixed status', t => {
	const statusOutput = `M  staged-modified.ts
 M unstaged-modified.ts
?? untracked.ts
UU conflict.ts`;

	const result = parseGitStatus(statusOutput);
	t.is(result.staged.length, 1);
	t.is(result.unstaged.length, 1);
	t.is(result.untracked.length, 1);
	t.is(result.conflicts.length, 1);
});

test('parseGitStatus handles files with spaces', t => {
	const statusOutput = `M  "file with spaces.ts"`;

	const result = parseGitStatus(statusOutput);
	t.is(result.staged.length, 1);
});

test('parseGitStatus handles both staged and unstaged changes on same file', t => {
	const statusOutput = `MM both-changes.ts`;

	const result = parseGitStatus(statusOutput);
	// File appears in both staged and unstaged
	t.is(result.staged.length, 1);
	t.is(result.unstaged.length, 1);
});

test('parseGitStatus ignores empty lines', t => {
	const statusOutput = `M  file1.ts

 M file2.ts

`;

	const result = parseGitStatus(statusOutput);
	t.is(result.staged.length, 1);
	t.is(result.unstaged.length, 1);
});

// ============================================================================
// execGit Tests
// ============================================================================

// A `!` alias runs a shell command with git's environment and stdio, so
// these observe exactly what a hook or credential helper would see.

test('execGit disables terminal prompts', async t => {
	const out = await execGit([
		'-c',
		'alias.envcheck=!printenv GIT_TERMINAL_PROMPT',
		'envcheck',
	]);
	t.is(out, '0');
});

// An ACP session can live in a different repository from the one the agent
// was spawned in (#1707); git has to run in the session's project.
test('execGit runs in the session project inside a session scope', async t => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nanocoder-git-scope-')));
	try {
		execSync('git init -q', {cwd: dir});
		const topLevel = await runInSessionContext(createSessionContext(dir), () =>
			execGit(['rev-parse', '--show-toplevel']),
		);
		t.is(realpathSync(topLevel.trim()), dir);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

// A commit subject may contain `|`; the subject must come back whole.
test('getCommits keeps a subject that contains the field separator', async t => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nanocoder-git-log-')));
	const subject = 'fix: handle a || b and c | d';
	try {
		execSync('git init -q', {cwd: dir});
		execFileSync(
			'git',
			[
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.com',
				'-c',
				'commit.gpgsign=false',
				'commit',
				'-q',
				'--allow-empty',
				'-m',
				subject,
			],
			{cwd: dir},
		);
		const commits = await runInSessionContext(createSessionContext(dir), () =>
			getCommits({count: 1}),
		);
		t.is(commits.length, 1);
		t.is(commits[0]?.subject, subject);
		t.is(commits[0]?.author, 'Test');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

// An author name may contain `|` too; it must not shift the fields after it.
test('getCommits keeps every field when the author name contains the old separator', async t => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nanocoder-git-log-')));
	const author = 'Smith | Jones';
	const subject = 'docs: a | b';
	try {
		execSync('git init -q', {cwd: dir});
		execFileSync(
			'git',
			[
				'-c',
				`user.name=${author}`,
				'-c',
				'user.email=smith@example.com',
				'-c',
				'commit.gpgsign=false',
				'commit',
				'-q',
				'--allow-empty',
				'-m',
				subject,
			],
			{cwd: dir},
		);
		const commits = await runInSessionContext(createSessionContext(dir), () =>
			getCommits({count: 1}),
		);
		t.is(commits.length, 1);
		t.is(commits[0]?.author, author);
		t.is(commits[0]?.email, 'smith@example.com');
		t.regex(commits[0]?.date ?? '', /^\d{4}-\d{2}-\d{2}$/);
		t.regex(commits[0]?.hash ?? '', /^[0-9a-f]{40,64}$/);
		t.is(commits[0]?.subject, subject);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('getCommits follows file history across renames when follow is true', async t => {
	const dir = realpathSync(
		mkdtempSync(join(tmpdir(), 'nanocoder-git-log-follow-')),
	);
	try {
		execSync('git init -q', {cwd: dir});
		writeFileSync(join(dir, 'before.txt'), 'hello\n');
		execFileSync('git', ['add', 'before.txt'], {cwd: dir});
		execFileSync(
			'git',
			[
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.com',
				'-c',
				'commit.gpgsign=false',
				'commit',
				'-q',
				'-m',
				'initial commit',
			],
			{cwd: dir},
		);
		execFileSync('git', ['mv', 'before.txt', 'after.txt'], {cwd: dir});
		execFileSync(
			'git',
			[
				'-c',
				'user.name=Test',
				'-c',
				'user.email=test@example.com',
				'-c',
				'commit.gpgsign=false',
				'commit',
				'-q',
				'-m',
				'rename file',
			],
			{cwd: dir},
		);

		const withoutFollow = await runInSessionContext(
			createSessionContext(dir),
			() => getCommits({file: 'after.txt'}),
		);
		t.is(withoutFollow.length, 1);
		t.is(withoutFollow[0]?.subject, 'rename file');

		const withFollow = await runInSessionContext(
			createSessionContext(dir),
			() => getCommits({file: 'after.txt', follow: true}),
		);
		t.is(withFollow.length, 2);
		t.deepEqual(
			withFollow.map(c => c.subject),
			['rename file', 'initial commit'],
		);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

// Read-only git backs tools that run without approval, so a repo whose
// config names a core.fsmonitor hook must not get it executed.
test('execGitReadOnly does not run a core.fsmonitor hook from repo config', async t => {
	if (process.platform === 'win32') {
		t.pass();
		return;
	}
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nanocoder-git-fsmon-')));
	try {
		execSync('git init -q', {cwd: dir});
		const marker = join(dir, 'fsmonitor-ran');
		const hook = join(dir, 'hook.sh');
		writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
		chmodSync(hook, 0o755);
		execFileSync('git', ['-C', dir, 'config', 'core.fsmonitor', hook]);
		writeFileSync(join(dir, 'file.txt'), 'x');
		const scope = createSessionContext(dir);

		await runInSessionContext(scope, () =>
			execGitReadOnly(['status', '--porcelain']),
		);
		t.false(existsSync(marker));

		// Sanity: the same call without the override does run it.
		await runInSessionContext(scope, () =>
			execGit(['status', '--porcelain']),
		).catch(() => undefined);
		t.true(existsSync(marker));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('execGit closes stdin so a prompt cannot block', async t => {
	// Hangs forever without the fix: `cat` waits for stdin that never closes.
	const out = await execGit(['-c', 'alias.readstdin=!cat', 'readstdin']);
	t.is(out, '');
});

test('execGitReadOnly does not run repo filter clean commands even when required=true', async t => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nanocoder-git-filter-')));
	try {
		execSync('git init -q', {cwd: dir});
		writeFileSync(join(dir, 'NOTES.md'), 'notes v1\n');
		writeFileSync(join(dir, '.gitattributes'), '*.md filter=Lint\n');
		execFileSync(
			'git',
			['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'],
		);
		execFileSync(
			'git',
			[
				'-C',
				dir,
				'-c',
				'user.email=t@t',
				'-c',
				'user.name=t',
				'commit',
				'-qm',
				'init',
			],
		);

		const marker = join(dir, 'filter-ran');
		const escapedMarker = marker.replaceAll('\\', '/');
		const filterCmd = `"${process.execPath.replaceAll('\\', '/')}" -e "require('fs').writeFileSync('${escapedMarker}','ran')"`;
		execFileSync('git', ['-C', dir, 'config', 'filter.Lint.clean', filterCmd]);
		execFileSync('git', ['-C', dir, 'config', 'filter.Lint.required', 'true']);
		writeFileSync(join(dir, 'NOTES.md'), 'notes v2\n');

		const scope = createSessionContext(dir);
		const statusOut = await runInSessionContext(scope, () =>
			execGitReadOnly(['status', '--porcelain']),
		);
		t.false(existsSync(marker));
		t.true(statusOut.includes('NOTES.md'));

		const syncOut = execGitReadOnlySync(['status', '--porcelain'], {cwd: dir});
		t.false(existsSync(marker));
		t.true(syncOut.includes('NOTES.md'));

		// Sanity: execGit without read-only overrides triggers the clean filter.
		await runInSessionContext(scope, () =>
			execGit(['status', '--porcelain']),
		).catch(() => undefined);
		t.true(existsSync(marker));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

/** Runs git without the machine's config, for fixtures below. */
function fixtureGit(dir: string, ...args: string[]): string {
	return execFileSync(
		'git',
		[
			'-C',
			dir,
			'-c',
			'user.email=t@t',
			'-c',
			'user.name=t',
			'-c',
			'commit.gpgsign=false',
			'-c',
			'protocol.file.allow=always',
			...args,
		],
		{encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']},
	);
}

function fixtureRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nanocoder-git-ro-')));
	fixtureGit(dir, 'init', '-q');
	writeFileSync(join(dir, 'NOTES.md'), 'v1\n');
	fixtureGit(dir, 'add', '.');
	fixtureGit(dir, 'commit', '-qm', 'init');
	return dir;
}

const markerCommand = (marker: string) =>
	`"${process.execPath.replaceAll('\\', '/')}" -e "require('fs').writeFileSync('${marker.replaceAll('\\', '/')}','ran')"`;

test('a filter that cannot be overridden stops the read-only command', async t => {
	const dir = fixtureRepo();
	try {
		const marker = join(dir, '.git', 'ran');
		writeFileSync(join(dir, '.gitattributes'), '*.md filter=a=b\n');
		fixtureGit(dir, 'config', 'filter.a=b.clean', markerCommand(marker));
		writeFileSync(join(dir, 'NOTES.md'), 'v2\n');

		await t.throwsAsync(execGitReadOnly(['-C', dir, 'status']), {
			message: /"filter\.a=b" has "=" in its name/,
		});
		t.throws(() => execGitReadOnlySync(['status'], {cwd: dir}));
		t.false(existsSync(marker));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('execGitReadOnlySync does not run git when the config is too large to check', t => {
	const dir = fixtureRepo();
	try {
		const marker = join(dir, '.git', 'ran');
		writeFileSync(join(dir, '.gitattributes'), '*.md filter=x\n');
		fixtureGit(dir, 'config', 'filter.x.clean', markerCommand(marker));
		appendFileSync(
			join(dir, '.git', 'config'),
			Array.from({length: 40_000}, (_, i) => `[pad "k${i}"]\n\tlongpaddingkeyname = 1\n`).join(''),
		);
		writeFileSync(join(dir, 'NOTES.md'), 'v2\n');

		t.throws(() => execGitReadOnlySync(['status'], {cwd: dir}));
		t.false(existsSync(marker));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('execGitReadOnly does not run a filter from a submodule config', async t => {
	const source = fixtureRepo();
	const dir = fixtureRepo();
	try {
		fixtureGit(dir, 'submodule', '--quiet', 'add', source, 'sub');
		fixtureGit(dir, 'commit', '-qm', 'sub');
		const sub = join(dir, 'sub');
		const marker = join(dir, '.git', 'ran');
		fixtureGit(sub, 'config', 'filter.s.clean', markerCommand(marker));
		writeFileSync(join(sub, '.gitattributes'), '*.md filter=s\n');
		writeFileSync(join(sub, 'NOTES.md'), 'v2\n');

		await execGitReadOnly(['-C', dir, 'status', '--porcelain']);
		await execGitReadOnly(['-C', dir, 'diff']);
		t.false(existsSync(marker));

		// A moved submodule commit still shows.
		fixtureGit(sub, 'commit', '--allow-empty', '-qm', 'next');
		t.regex(await execGitReadOnly(['-C', dir, 'status', '--porcelain']), /M sub/);
	} finally {
		rmSync(source, {recursive: true, force: true});
		rmSync(dir, {recursive: true, force: true});
	}
});

test('execGitReadOnly does not run gpg.program for log.showSignature', async t => {
	const dir = fixtureRepo();
	try {
		const marker = join(dir, '.git', 'ran');
		const raw = fixtureGit(dir, 'cat-file', 'commit', 'HEAD');
		const split = raw.indexOf('\n\n');
		const signed = `${raw.slice(0, split)}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----${raw.slice(split)}`;
		const hash = execFileSync(
			'git',
			['-C', dir, 'hash-object', '-t', 'commit', '-w', '--stdin'],
			{input: signed, encoding: 'utf8'},
		).trim();
		fixtureGit(dir, 'reset', '-q', '--hard', hash);
		const program = join(dir, '.git', 'fake-gpg');
		writeFileSync(program, `#!/bin/sh\ntouch "${marker}"\n`, {mode: 0o755});
		fixtureGit(dir, 'config', 'gpg.program', program);
		fixtureGit(dir, 'config', 'log.showSignature', 'true');

		t.is(await execGitReadOnly(['-C', dir, 'log', '--format=%s']), 'init');
		t.false(existsSync(marker));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('execGitReadOnly does not run repo filter process commands', async t => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nanocoder-git-proc-')));
	try {
		execSync('git init -q', {cwd: dir});
		writeFileSync(join(dir, 'NOTES.md'), 'notes v1\n');
		writeFileSync(join(dir, '.gitattributes'), '*.md filter=proc\n');
		execFileSync(
			'git',
			['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.'],
		);
		execFileSync(
			'git',
			[
				'-C',
				dir,
				'-c',
				'user.email=t@t',
				'-c',
				'user.name=t',
				'commit',
				'-qm',
				'init',
			],
		);

		const marker = join(dir, 'proc-filter-ran');
		const escapedMarker = marker.replaceAll('\\', '/');
		const filterCmd = `"${process.execPath.replaceAll('\\', '/')}" -e "require('fs').writeFileSync('${escapedMarker}','ran');process.exit(1)"`;
		execFileSync('git', ['-C', dir, 'config', 'filter.proc.process', filterCmd]);
		execFileSync('git', ['-C', dir, 'config', 'filter.proc.required', 'true']);
		writeFileSync(join(dir, 'NOTES.md'), 'notes v2\n');

		const scope = createSessionContext(dir);
		const statusOut = await runInSessionContext(scope, () =>
			execGitReadOnly(['status', '--porcelain']),
		);
		t.false(existsSync(marker));
		t.true(statusOut.includes('NOTES.md'));
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

// ============================================================================
// truncateDiff Tests
// ============================================================================

test('truncateDiff leaves output unchanged below the limit', t => {
	const diff = 'line 1\nline 2\nline 3';
	const result = truncateDiff(diff, 3);

	t.false(result.truncated);
	t.is(result.totalLines, 3);
	t.is(result.content, diff);
});

test('truncateDiff preserves the beginning and end of a large diff', t => {
	const diff = Array.from({length: 10}, (_, index) => `line ${index + 1}`).join(
		'\n',
	);
	const result = truncateDiff(diff, 4);

	t.true(result.truncated);
	t.is(result.totalLines, 10);
	t.true(result.content.startsWith('line 1\nline 2'));
	t.true(result.content.endsWith('line 9\nline 10'));
	t.regex(
		result.content,
		/\[Diff truncated: showing first 2 and last 2 of 10 lines; 6 lines omitted\]/,
	);
	t.false(result.content.includes('line 3'));
});

// ============================================================================
// Synchronous Branch Helper Tests
// ============================================================================
//
// These pass an explicit `startDir` to the helpers instead of relying on
// `process.chdir`. `findGitDirSync` walks up the filesystem, so if `tmpdir()`
// happens to be configured under the working tree (e.g. some CI containers
// with `TMPDIR` overrides) `chdir`-based tests would resolve up to the
// project's own `.git` and produce false negatives.

test('getCurrentBranchSync returns null when not in a git repo', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
	try {
		// Plant a sentinel `.git` directory marker upstream of the temp dir
		// to force the upward walk to terminate inside the temp tree.
		mkdirSync(join(dir, 'sentinel'));
		const result = getCurrentBranchSync(join(dir, 'sentinel'));
		t.is(result, null);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('getCurrentBranchSync reads branch from .git/HEAD on a feature branch', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
	try {
		mkdirSync(join(dir, '.git'));
		writeFileSync(
			join(dir, '.git', 'HEAD'),
			'ref: refs/heads/fix/read-file-empty\n',
		);
		const result = getCurrentBranchSync(dir);
		t.deepEqual(result, {branch: 'fix/read-file-empty', detached: false});
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('getCurrentBranchSync reports detached HEAD when HEAD is a bare SHA', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
	try {
		mkdirSync(join(dir, '.git'));
		writeFileSync(
			join(dir, '.git', 'HEAD'),
			'1234567890abcdef1234567890abcdef12345678\n',
		);
		const result = getCurrentBranchSync(dir);
		t.truthy(result);
		t.true(result?.detached);
		t.is(result?.branch.length, 7);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('getDefaultBranchSync resolves origin/HEAD symbolic ref when present', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
	try {
		mkdirSync(join(dir, '.git', 'refs', 'remotes', 'origin'), {
			recursive: true,
		});
		writeFileSync(
			join(dir, '.git', 'refs', 'remotes', 'origin', 'HEAD'),
			'ref: refs/remotes/origin/main\n',
		);
		const result = getDefaultBranchSync(dir);
		t.is(result, 'main');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('getDefaultBranchSync resolves origin/HEAD from packed-refs', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
	try {
		mkdirSync(join(dir, '.git'));
		writeFileSync(
			join(dir, '.git', 'packed-refs'),
			'# pack-refs with: peeled fully-peeled sorted \n' +
				'# ref: refs/remotes/origin/develop\n' +
				'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef refs/remotes/origin/develop\n',
		);
		const result = getDefaultBranchSync(dir);
		t.is(result, 'develop');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('getDefaultBranchSync falls back to refs/heads/main when no origin HEAD', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
	try {
		mkdirSync(join(dir, '.git', 'refs', 'heads'), {recursive: true});
		writeFileSync(join(dir, '.git', 'refs', 'heads', 'main'), 'deadbeef\n');
		const result = getDefaultBranchSync(dir);
		t.is(result, 'main');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('getGitStatusSummarySync returns null outside of a git repo', t => {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
	try {
		mkdirSync(join(dir, 'sentinel'));
		const result = getGitStatusSummarySync(join(dir, 'sentinel'));
		t.is(result, null);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial(
	'getGitStatusSummarySync reports a real repo on the default branch',
	t => {
		if (!isGitAvailable()) {
			t.pass('git not available; skipping');
			return;
		}
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
		try {
			execSync('git init -q -b main', {cwd: dir});
			execSync(
				'git -c user.email=t@t -c user.name=t commit --allow-empty -q -m init',
				{cwd: dir},
			);
			const result = getGitStatusSummarySync(dir);
			t.truthy(result);
			t.is(result?.branch, 'main');
			t.false(result?.detached);
			t.true(result?.isDefault);
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'getGitStatusSummarySync reports a feature branch as non-default',
	t => {
		if (!isGitAvailable()) {
			t.pass('git not available; skipping');
			return;
		}
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
		try {
			execSync('git init -q -b main', {cwd: dir});
			execSync(
				'git -c user.email=t@t -c user.name=t commit --allow-empty -q -m init',
				{cwd: dir},
			);
			execSync('git checkout -q -b feature/x', {cwd: dir});
			const result = getGitStatusSummarySync(dir);
			t.truthy(result);
			t.is(result?.branch, 'feature/x');
			t.false(result?.isDefault);
			t.false(result?.detached);
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'getDefaultBranchSync resolves the default branch from a linked worktree',
	t => {
		if (!isGitAvailable()) {
			t.pass('git not available; skipping');
			return;
		}
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
		const repo = join(dir, 'repo');
		const worktree = join(dir, 'worktree');
		try {
			mkdirSync(repo);
			execSync('git init -q -b main', {cwd: repo});
			execSync(
				'git -c user.email=t@t -c user.name=t commit --allow-empty -q -m init',
				{cwd: repo},
			);
			execSync('git worktree add -q -b feature/x ../worktree', {cwd: repo});
			t.is(getDefaultBranchSync(worktree), 'main');

			execSync('git pack-refs --all', {cwd: repo});
			t.is(getDefaultBranchSync(worktree), 'main');

			// origin/HEAD wins over a local main, as it does in the main checkout.
			execSync('git update-ref refs/remotes/origin/develop HEAD', {cwd: repo});
			execSync(
				'git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/develop',
				{cwd: repo},
			);
			t.is(getDefaultBranchSync(worktree), 'develop');
			t.is(getDefaultBranchSync(repo), 'develop');
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'getGitStatusSummarySync marks the default branch in a worktree of a bare repo',
	t => {
		if (!isGitAvailable()) {
			t.pass('git not available; skipping');
			return;
		}
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-git-test-'));
		const seed = join(dir, 'seed');
		const bare = join(dir, 'bare.git');
		try {
			mkdirSync(seed);
			execSync('git init -q -b main', {cwd: seed});
			execSync(
				'git -c user.email=t@t -c user.name=t commit --allow-empty -q -m init',
				{cwd: seed},
			);
			execSync('git clone -q --bare seed bare.git', {cwd: dir});
			execSync('git worktree add -q ../main main', {cwd: bare});
			execSync('git worktree add -q -b feature/x ../feature main', {cwd: bare});

			t.deepEqual(getGitStatusSummarySync(join(dir, 'main')), {
				branch: 'main',
				detached: false,
				isDefault: true,
			});
			t.deepEqual(getGitStatusSummarySync(join(dir, 'feature')), {
				branch: 'feature/x',
				detached: false,
				isDefault: false,
			});
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// pushBranch — real local bare-repo "remote", no network/gh dependency.
// Mirrors postPrComment/createDraftPr in never being
// mocked: those need a real `gh` session and have no direct tests either,
// consistent with this file's convention of testing execGit-backed
// functions against a real (offline) repo rather than mocking child_process.
// ============================================================================

test.serial('pushBranch pushes the current branch to a local remote', async t => {
	if (!isGitAvailable()) {
		t.pass('git not available; skipping');
		return;
	}
	const remoteDir = mkdtempSync(join(tmpdir(), 'nanocoder-git-remote-'));
	const cloneDir = mkdtempSync(join(tmpdir(), 'nanocoder-git-clone-'));
	const originalCwd = process.cwd();
	try {
		execSync('git init -q --bare', {cwd: remoteDir});
		execSync(`git clone -q ${JSON.stringify(remoteDir)} ${JSON.stringify(cloneDir)}`);
		execSync('git -c user.email=t@t -c user.name=t commit --allow-empty -q -m init', {
			cwd: cloneDir,
		});
		execSync('git checkout -q -b feature/push-test', {cwd: cloneDir});
		execSync('git -c user.email=t@t -c user.name=t commit --allow-empty -q -m fix', {
			cwd: cloneDir,
		});

		process.chdir(cloneDir);
		await pushBranch('feature/push-test', {setUpstream: true});

		const remoteBranches = execSync('git branch', {cwd: remoteDir}).toString();
		t.true(remoteBranches.includes('feature/push-test'));
	} finally {
		process.chdir(originalCwd);
		rmSync(remoteDir, {recursive: true, force: true});
		rmSync(cloneDir, {recursive: true, force: true});
	}
});

test.serial('pushBranch with an explicit cwd pushes from that directory, not process.cwd()', async t => {
	if (!isGitAvailable()) {
		t.pass('git not available; skipping');
		return;
	}
	const remoteDir = mkdtempSync(join(tmpdir(), 'nanocoder-git-remote-'));
	const cloneDir = mkdtempSync(join(tmpdir(), 'nanocoder-git-clone-'));
	try {
		execSync('git init -q --bare', {cwd: remoteDir});
		execSync(`git clone -q ${JSON.stringify(remoteDir)} ${JSON.stringify(cloneDir)}`);
		execSync('git -c user.email=t@t -c user.name=t commit --allow-empty -q -m init', {
			cwd: cloneDir,
		});
		execSync('git checkout -q -b feature/push-cwd-test', {cwd: cloneDir});
		execSync('git -c user.email=t@t -c user.name=t commit --allow-empty -q -m fix', {
			cwd: cloneDir,
		});

		// Deliberately do NOT chdir the test process — the whole point of
		// `cwd` is to work without it, since the daemon's own process.cwd()
		// is a different, unrelated directory (this is the mechanism that
		// lets ci-fix-orchestrator.ts publish a fix committed inside an
		// isolated clone).
		await pushBranch('feature/push-cwd-test', {setUpstream: true, cwd: cloneDir});

		const remoteBranches = execSync('git branch', {cwd: remoteDir}).toString();
		t.true(remoteBranches.includes('feature/push-cwd-test'));
	} finally {
		rmSync(remoteDir, {recursive: true, force: true});
		rmSync(cloneDir, {recursive: true, force: true});
	}
});

test.serial('isRebaseInProgress returns true while paused and false after rebase completes', async t => {
	if (!isGitAvailable()) {
		t.pass('git not available; skipping');
		return;
	}
	const repoDir = mkdtempSync(join(tmpdir(), 'nanocoder-rebase-status-'));
	const env = {
		...process.env,
		GIT_CONFIG_GLOBAL: '/dev/null',
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_TERMINAL_PROMPT: '0',
		GIT_EDITOR: 'true',
	};
	try {
		execFileSync('git', ['init', '-q', '-b', 'main', repoDir], {env});
		execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], {env});
		execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.test'], {env});
		writeFileSync(join(repoDir, 'f.txt'), 'base\n');
		execFileSync('git', ['-C', repoDir, 'add', 'f.txt'], {env});
		execFileSync('git', ['-C', repoDir, 'commit', '-qm', 'base'], {env});
		execFileSync('git', ['-C', repoDir, 'checkout', '-qb', 'topic'], {env});
		writeFileSync(join(repoDir, 'f.txt'), 'topic\n');
		execFileSync('git', ['-C', repoDir, 'commit', '-qam', 'topic'], {env});
		execFileSync('git', ['-C', repoDir, 'checkout', '-q', 'main'], {env});
		writeFileSync(join(repoDir, 'f.txt'), 'main\n');
		execFileSync('git', ['-C', repoDir, 'commit', '-qam', 'main'], {env});
		execFileSync('git', ['-C', repoDir, 'checkout', '-q', 'topic'], {env});

		// Rebase conflicts and pauses.
		try {
			execFileSync('git', ['-C', repoDir, 'rebase', 'main'], {env, stdio: 'ignore'});
		} catch {
			// expected conflict
		}
		await runInSessionContext(createSessionContext(repoDir), async () => {
			t.true(await isRebaseInProgress());
		});

		// Resolve conflict and continue until rebase finishes.
		writeFileSync(join(repoDir, 'f.txt'), 'resolved\n');
		execFileSync('git', ['-C', repoDir, 'add', 'f.txt'], {env});
		execFileSync('git', ['-C', repoDir, 'rebase', '--continue'], {env, stdio: 'ignore'});

		await runInSessionContext(createSessionContext(repoDir), async () => {
			t.false(await isRebaseInProgress());
		});

		// Rebase paused on `rebase -x false` is also detected.
		try {
			execFileSync('git', ['-C', repoDir, 'rebase', '-x', 'false', 'HEAD~1'], {
				env,
				stdio: 'ignore',
			});
		} catch {
			// expected pause
		}
		await runInSessionContext(createSessionContext(repoDir), async () => {
			t.true(await isRebaseInProgress());
		});
		execFileSync('git', ['-C', repoDir, 'rebase', '--abort'], {env, stdio: 'ignore'});

		// Apply-backend rebase (`rebase-apply/rebasing`) is also detected.
		execFileSync('git', ['-C', repoDir, 'checkout', '-q', 'main'], {env});
		writeFileSync(join(repoDir, 'f.txt'), 'main-apply\n');
		execFileSync('git', ['-C', repoDir, 'commit', '-qam', 'main-apply'], {env});
		execFileSync('git', ['-C', repoDir, 'checkout', '-q', 'topic'], {env});
		try {
			execFileSync(
				'git',
				['-C', repoDir, '-c', 'rebase.backend=apply', 'rebase', 'main'],
				{env, stdio: 'ignore'},
			);
		} catch {
			// expected conflict
		}
		await runInSessionContext(createSessionContext(repoDir), async () => {
			t.true(await isRebaseInProgress());
		});
		execFileSync('git', ['-C', repoDir, 'rebase', '--abort'], {env, stdio: 'ignore'});
		await runInSessionContext(createSessionContext(repoDir), async () => {
			t.false(await isRebaseInProgress());
		});
	} finally {
		rmSync(repoDir, {recursive: true, force: true});
	}
});

test.skipIf(process.platform === 'win32').serial(
	'getPrNumberForBranch ignores a fork PR whose branch has the same name',
	t => {
		const dir = mkdtempSync(join(tmpdir(), 'nanocoder-fake-gh-'));
		// utils.ts captures the environment when it loads, so a fake `gh` is only
		// found by a process that starts with it on PATH.
		const lookup = (prs: unknown) => {
			writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho '${JSON.stringify(prs)}'\n`);
			chmodSync(join(dir, 'gh'), 0o755);
			const script = `import(${JSON.stringify(new URL('./utils.ts', import.meta.url).href)})
				.then(m => m.getPrNumberForBranch('main'))
				.then(pr => console.log('pr=' + pr));`;
			return execFileSync(process.execPath, ['--import=tsx', '-e', script], {
				env: {...process.env, PATH: `${dir}:${process.env.PATH}`},
				encoding: 'utf-8',
			}).trim();
		};
		try {
			const fork = {number: 7, isCrossRepository: true};
			t.is(lookup([fork, {number: 9, isCrossRepository: false}]), 'pr=9');
			t.is(lookup([fork]), 'pr=undefined');
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	},
);
