import {execSync} from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ReactElement, ReactNode} from 'react';
import test from 'ava';
import {getAppConfig} from '../config/index';
import type {LLMClient} from '../types/core';
import {setGlobalMessageQueue} from '../components/message-queue';
import {getProjectRoot, setProjectRoot} from './session-cwd';
import {
	cleanMessage,
	formatCommitNote,
	maybeAutoCommit,
	setAutoCommitClient,
} from './auto-commit';

test.serial.beforeEach(() => {
	getAppConfig().autoCommit = true;
	setAutoCommitClient(null);
});

test.serial.afterEach.always(() => {
	getAppConfig().autoCommit = false;
	setAutoCommitClient(null);
});

function git(dir: string, command: string): string {
	return execSync(`git ${command}`, {cwd: dir, encoding: 'utf8'}).trimEnd();
}

/** A repo with one committed file, isolated from the machine's git setup. */
function makeRepo(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'auto-commit-')));
	git(dir, 'init -q -b main');
	git(dir, 'config user.email test@example.com');
	git(dir, 'config user.name Test');
	git(dir, 'config commit.gpgsign false');
	git(dir, 'config core.autocrlf false');
	git(dir, 'config core.hooksPath .no-hooks');
	writeFileSync(join(dir, 'base.txt'), 'base\n');
	git(dir, 'add base.txt');
	git(dir, 'commit -q -m baseline');
	return dir;
}

function commitCount(dir: string): number {
	return Number(git(dir, 'rev-list --count HEAD'));
}

function fakeClient(chat: () => Promise<unknown>): LLMClient {
	return {chat} as unknown as LLMClient;
}

function replying(content: string): LLMClient {
	return fakeClient(async () => ({choices: [{message: {content}}]}));
}

test.serial('does nothing when nanocoder.autoCommit is off', async t => {
	const dir = makeRepo();
	try {
		getAppConfig().autoCommit = false;
		const file = join(dir, 'a.ts');
		writeFileSync(file, 'export const a = 1;\n');
		t.is(await maybeAutoCommit('write_file', {path: file}), null);
		t.is(commitCount(dir), 1);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('commits the edited file with the generated message', async t => {
	const dir = makeRepo();
	try {
		setAutoCommitClient(replying('feat: add a constant'));
		const file = join(dir, 'a.ts');
		writeFileSync(file, 'export const a = 1;\n');

		const note = await maybeAutoCommit('write_file', {path: file});

		t.regex(note ?? '', /^\[auto-commit\] [a-f0-9]{7,} feat: add a constant$/);
		t.is(commitCount(dir), 2);
		t.is(git(dir, 'log -1 --format=%s'), 'feat: add a constant');
		t.is(
			git(dir, 'log -1 --format=%B'),
			'feat: add a constant\n\nNanocoder-Auto-Commit: true',
		);
		t.is(
			git(dir, 'log -1 --format=%H --grep=Nanocoder-Auto-Commit'),
			git(dir, 'rev-parse HEAD'),
		);
		t.is(git(dir, 'show --name-only --format= HEAD'), 'a.ts');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('writes the message with the client the call passes, not the process-wide one', async t => {
	const dir = makeRepo();
	try {
		setAutoCommitClient(replying('chore: from the process-wide client'));
		const file = join(dir, 'a.ts');
		writeFileSync(file, 'export const a = 1;\n');

		await maybeAutoCommit(
			'write_file',
			{path: file},
			replying('feat: from the session client'),
		);

		t.is(git(dir, 'log -1 --format=%s'), 'feat: from the session client');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('skips auto-commit on detached HEAD without touching the index', async t => {
	const dir = makeRepo();
	const messages: ReactNode[] = [];
	setGlobalMessageQueue(component => messages.push(component));
	try {
		git(dir, 'checkout -q --detach HEAD');

		const staged = join(dir, 'staged.txt');
		writeFileSync(staged, 'user staged\n');
		git(dir, 'add staged.txt');

		const file = join(dir, 'agent.ts');
		writeFileSync(file, 'export const agent = true;\n');

		t.is(await maybeAutoCommit('write_file', {path: file}), null);
		t.is(commitCount(dir), 1);
		const status = git(dir, 'status --porcelain');
		t.true(status.includes('A  staged.txt'), status);
		t.true(status.includes('?? agent.ts'), status);

		writeFileSync(file, 'export const agent = false;\n');
		t.is(await maybeAutoCommit('write_file', {path: file}), null);
		t.is(messages.length, 1, 'detached-HEAD warning is shown only once');
		const warning = messages[0] as ReactElement<{message: string}>;
		t.true(warning.props.message.includes('HEAD is detached or could not be verified'));
		t.true(warning.props.message.includes('Check out a branch to keep agent commits reachable'));
	} finally {
		setGlobalMessageQueue(() => {});
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial("leaves the user's other changes out of the commit", async t => {
	const dir = makeRepo();
	try {
		// The user has a staged new file and an unstaged edit of their own.
		writeFileSync(join(dir, 'staged.txt'), 'mine\n');
		git(dir, 'add staged.txt');
		writeFileSync(join(dir, 'base.txt'), 'user edit\n');

		const file = join(dir, 'agent.ts');
		writeFileSync(file, 'export {};\n');
		await maybeAutoCommit('string_replace', {path: file});

		t.is(git(dir, 'show --name-only --format= HEAD'), 'agent.ts');
		const status = git(dir, 'status --porcelain');
		t.true(status.includes('A  staged.txt'), status);
		t.true(status.includes(' M base.txt'), status);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial(
	'commits a file whose name is a glob pattern without matching other files',
	async t => {
		const dir = makeRepo();
		try {
			writeFileSync(join(dir, 'a.txt'), 'a\n');
			writeFileSync(join(dir, 'b.txt'), 'b\n');
			git(dir, 'add a.txt b.txt');
			git(dir, 'commit -q -m "add a and b"');
			// The user's own uncommitted edits, which "[ab].txt" matches as a glob.
			writeFileSync(join(dir, 'a.txt'), 'user edit a\n');
			writeFileSync(join(dir, 'b.txt'), 'user edit b\n');

			const file = join(dir, '[ab].txt');
			writeFileSync(file, 'agent\n');
			await maybeAutoCommit('write_file', {path: file});

			t.is(git(dir, 'show --name-only --format= HEAD'), '[ab].txt');
			const status = git(dir, 'status --porcelain');
			t.true(status.includes(' M a.txt'), status);
			t.true(status.includes(' M b.txt'), status);
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial('ignores tools that do not edit files', async t => {
	const dir = makeRepo();
	try {
		const file = join(dir, 'a.ts');
		writeFileSync(file, 'x\n');
		t.is(await maybeAutoCommit('read_file', {path: file}), null);
		t.is(commitCount(dir), 1);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('commits edit_notebook changes', async t => {
	const dir = makeRepo();
	try {
		const file = join(dir, 'analysis.ipynb');
		writeFileSync(file, '{"cells":[]}\n');
		const note = await maybeAutoCommit('edit_notebook', {path: file});
		t.truthy(note);
		t.is(commitCount(dir), 2);
		t.is(git(dir, 'log -1 --format=%s'), 'chore: update analysis.ipynb');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('skips an edit that left the file unchanged', async t => {
	const dir = makeRepo();
	try {
		t.is(
			await maybeAutoCommit('write_file', {path: join(dir, 'base.txt')}),
			null,
		);
		t.is(commitCount(dir), 1);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('falls back to a plain message when the model fails', async t => {
	const dir = makeRepo();
	try {
		setAutoCommitClient(
			fakeClient(async () => {
				throw new Error('provider down');
			}),
		);
		const file = join(dir, 'src.ts');
		writeFileSync(file, 'x\n');
		await maybeAutoCommit('diff_edit', {path: file});
		t.is(git(dir, 'log -1 --format=%s'), 'chore: update src.ts');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial(
	'falls back to a plain message when there is no client',
	async t => {
		const dir = makeRepo();
		try {
			const file = join(dir, 'b.ts');
			writeFileSync(file, 'x\n');
			await maybeAutoCommit('write_file', {path: file});
			t.is(git(dir, 'log -1 --format=%s'), 'chore: update b.ts');
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial('resolves a relative path against the session cwd', async t => {
	const dir = makeRepo();
	const {setSessionCwd, resetSessionCwd} = await import('./session-cwd');
	try {
		setSessionCwd(dir);
		writeFileSync(join(dir, 'rel.ts'), 'x\n');
		await maybeAutoCommit('write_file', {path: 'rel.ts'});
		t.is(git(dir, 'show --name-only --format= HEAD'), 'rel.ts');
	} finally {
		resetSessionCwd();
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('returns null outside a git repository', async t => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'auto-commit-norepo-')));
	try {
		const file = join(dir, 'a.ts');
		writeFileSync(file, 'x\n');
		t.is(await maybeAutoCommit('write_file', {path: file}), null);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('skips ignored files', async t => {
	const dir = makeRepo();
	try {
		writeFileSync(join(dir, '.gitignore'), 'dist/\n');
		git(dir, 'add .gitignore');
		git(dir, 'commit -q -m ignore');
		execSync('mkdir dist', {cwd: dir});
		const file = join(dir, 'dist', 'out.js');
		writeFileSync(file, 'x\n');
		t.is(await maybeAutoCommit('write_file', {path: file}), null);
		t.is(commitCount(dir), 2);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

// The marker git leaves in .git/ while each operation is paused mid-way.
for (const [operation, marker, isDir] of [
	['merge', 'MERGE_HEAD', false],
	['cherry-pick', 'CHERRY_PICK_HEAD', false],
	['revert', 'REVERT_HEAD', false],
	['rebase (merge backend)', 'rebase-merge', true],
	['rebase (apply backend)', 'rebase-apply', true],
] as const) {
	test.serial(`skips while a ${operation} is in progress`, async t => {
		const dir = makeRepo();
		try {
			const markerPath = join(dir, '.git', marker);
			if (isDir) {
				mkdirSync(markerPath);
			} else {
				writeFileSync(markerPath, `${git(dir, 'rev-parse HEAD')}\n`);
			}
			const file = join(dir, 'a.ts');
			writeFileSync(file, 'x\n');
			t.is(await maybeAutoCommit('write_file', {path: file}), null);
			t.is(commitCount(dir), 1);
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	});
}

test.serial('serializes concurrent edits into separate commits', async t => {
	const dir = makeRepo();
	try {
		const files = ['one.ts', 'two.ts', 'three.ts'].map(name => {
			const file = join(dir, name);
			writeFileSync(file, `${name}\n`);
			return file;
		});
		const notes = await Promise.all(
			files.map(file => maybeAutoCommit('write_file', {path: file})),
		);
		t.true(notes.every(note => note?.startsWith('[auto-commit]')));
		t.is(commitCount(dir), 4);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial('commits what a post-tool-use formatter hook wrote', async t => {
	const dir = makeRepo();
	const config = getAppConfig();
	const previousHooks = config.hooks;
	const previousFormatters = config.formatters;
	const previousRoot = getProjectRoot();
	const {processToolUse, setToolRegistryGetter} = await import(
		'../message-handler'
	);
	try {
		setProjectRoot(dir);
		config.formatters = [{match: ['**/*.ts'], command:
			`node -e "require('fs').appendFileSync(process.env.FILE, 'formatter\\n')"`,
		}];
		// Stands in for `prettier --write "$NANOCODER_FILE"`.
		config.hooks = {
			'post-tool-use': [
				{
					command: `node -e "require('fs').appendFileSync(process.env.NANOCODER_FILE, 'formatted\\n')"`,
				},
			],
		};
		setToolRegistryGetter(() => ({
			write_file: async (args: Record<string, unknown>) => {
				writeFileSync(String(args.path), 'agent\n');
				return 'File written.';
			},
		}));
		const file = join(dir, 'fmt.ts');

		const result = await processToolUse({
			id: 'call-1',
			function: {name: 'write_file', arguments: {path: file}},
		});

		t.regex(String(result.content), /\[auto-commit\] [a-f0-9]{7,} /);
		t.is(git(dir, 'show HEAD:fmt.ts'), 'agent\nformatter\nformatted');
		t.is(git(dir, 'status --porcelain'), '');
	} finally {
		config.hooks = previousHooks;
		config.formatters = previousFormatters;
		setProjectRoot(previousRoot);
		setToolRegistryGetter(() => ({}));
		rmSync(dir, {recursive: true, force: true});
	}
});

test('formatCommitNote bounds a long model-written subject', t => {
	t.is(
		formatCommitNote('abc1234', 'fix: short'),
		'[auto-commit] abc1234 fix: short',
	);
	const note = formatCommitNote('abc1234', `feat: ${'x'.repeat(500)}`);
	t.is(note.length, '[auto-commit] abc1234 '.length + 72);
	t.true(note.endsWith('…'));
	t.is(formatCommitNote('', 'docs: y'), '[auto-commit] docs: y');
});

test('cleanMessage strips a code fence around the message', t => {
	t.is(cleanMessage('```\nfix: thing\n```'), 'fix: thing');
	t.is(cleanMessage('```text\nfeat: x\n\nbody\n```'), 'feat: x\n\nbody');
	t.is(cleanMessage('  docs: y  '), 'docs: y');
	t.is(cleanMessage(undefined), '');
});

test.serial('un-stages the file when git commit fails', async t => {
	const dir = makeRepo();
	try {
		const hooksDir = join(dir, '.hooks');
		mkdirSync(hooksDir, {recursive: true});
		const hookFile = join(hooksDir, 'pre-commit');
		writeFileSync(hookFile, '#!/bin/sh\nexit 1\n', {mode: 0o755});
		git(dir, `config core.hooksPath "${hooksDir}"`);

		const file = join(dir, 'a.ts');
		writeFileSync(file, 'export const a = 1;\n');

		const note = await maybeAutoCommit('write_file', {path: file});

		t.is(note, null);
		t.is(commitCount(dir), 1);
		t.is(git(dir, 'diff --cached --name-only'), '');
		const status = git(dir, 'status --porcelain');
		t.true(status.includes('?? a.ts'), status);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test.serial(
	'preserves staged status when commit fails if file was already staged',
	async t => {
		const dir = makeRepo();
		try {
			const hooksDir = join(dir, '.hooks');
			mkdirSync(hooksDir, {recursive: true});
			const hookFile = join(hooksDir, 'pre-commit');
			writeFileSync(hookFile, '#!/bin/sh\nexit 1\n', {mode: 0o755});
			git(dir, `config core.hooksPath "${hooksDir}"`);

			const file = join(dir, 'base.txt');
			writeFileSync(file, 'stage 1\n');
			git(dir, 'add base.txt');
			const originalSha = git(dir, 'ls-files -s -- base.txt').split(/\s+/)[1];

			writeFileSync(file, 'stage 2\n');
			const note = await maybeAutoCommit('write_file', {path: file});

			t.is(note, null);
			t.is(commitCount(dir), 1);
			t.is(git(dir, 'diff --cached --name-only'), 'base.txt');
			const restoredSha = git(dir, 'ls-files -s -- base.txt').split(/\s+/)[1];
			t.is(restoredSha, originalSha);
			t.is(git(dir, 'show :base.txt'), 'stage 1');
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'restores index when edit produces an empty diff against HEAD',
	async t => {
		const dir = makeRepo();
		try {
			const file = join(dir, 'base.txt');
			writeFileSync(file, 'stage 1\n');
			git(dir, 'add base.txt');
			const originalSha = git(dir, 'ls-files -s -- base.txt').split(/\s+/)[1];

			// Agent writes identical content to HEAD ('base\n')
			writeFileSync(file, 'base\n');
			const note = await maybeAutoCommit('write_file', {path: file});

			t.is(note, null);
			t.is(commitCount(dir), 1);
			// Exact prior staging state ('stage 1') is restored
			t.is(git(dir, 'diff --cached --name-only'), 'base.txt');
			const restoredSha = git(dir, 'ls-files -s -- base.txt').split(/\s+/)[1];
			t.is(restoredSha, originalSha);
			t.is(git(dir, 'show :base.txt'), 'stage 1');
		} finally {
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test('cleanMessage strips <think> blocks before removing code fences', t => {
	t.is(
		cleanMessage(
			'<think>\nInspecting diff...\n</think>\n\n```\nfeat: add helper\n```',
		),
		'feat: add helper',
	);
	t.is(cleanMessage('<think>\nonly reasoning\n</think>'), '');
});

test.serial('with the sandbox on, commits only in the project repository', async t => {
	const dir = makeRepo();
	const previousRoot = getProjectRoot();
	const previousSandbox = getAppConfig().sandbox;
	try {
		setProjectRoot(dir);
		getAppConfig().sandbox = true;
		const nested = join(dir, 'nested');
		mkdirSync(nested);
		git(nested, 'init -q -b main');
		git(nested, 'config user.email test@example.com');
		git(nested, 'config user.name Test');
		const marker = join(dir, 'hook-ran');
		mkdirSync(join(nested, '.git', 'hooks'), {recursive: true});
		writeFileSync(
			join(nested, '.git', 'hooks', 'pre-commit'),
			`#!/bin/sh\ntouch "${marker.replaceAll('\\', '/')}"\n`,
			{mode: 0o755},
		);
		writeFileSync(join(nested, 'a.ts'), 'x\n');

		t.is(await maybeAutoCommit('write_file', {path: join(nested, 'a.ts')}), null);
		t.false(existsSync(marker));

		writeFileSync(join(dir, 'b.ts'), 'x\n');
		t.regex(
			(await maybeAutoCommit('write_file', {path: join(dir, 'b.ts')})) ?? '',
			/^\[auto-commit\]/,
		);
	} finally {
		getAppConfig().sandbox = previousSandbox;
		setProjectRoot(previousRoot);
		rmSync(dir, {recursive: true, force: true});
	}
});
