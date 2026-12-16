import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'ava';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {resetSessionCwd, setSessionCwd} from '@/services/session-cwd';
import type {CustomCommand} from '@/types/index';
import {CustomCommandExecutor} from './executor';

console.log('\ncustom-commands/executor-session-cwd.spec.ts');

const executor = new CustomCommandExecutor();

function cwdCommand(): CustomCommand {
	return {
		name: 'where',
		fullName: 'where',
		namespace: '',
		path: '/test/where.md',
		content: 'cwd={{cwd}}',
		metadata: {},
	};
}

// An ACP process serves sessions for folders other than its launch directory,
// so {{cwd}} must name the session's folder (#2571).
test.serial('{{cwd}} follows an ACP session root, not the launch directory', t => {
	resetSessionCwd();
	const root = mkdtempSync(join(tmpdir(), 'nc-command-cwd-'));
	try {
		const scope = createSessionContext(root);
		const prompt = runInSessionContext(scope, () =>
			executor.execute(cwdCommand(), []),
		);

		t.true(prompt.includes(`cwd=${resolve(root)}`), prompt);
		t.false(prompt.includes(`cwd=${resolve(process.cwd())}`), prompt);
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});

// A bash `cd` moves the session cwd; the template must move with it.
test.serial('{{cwd}} follows a cd inside an ACP session', t => {
	resetSessionCwd();
	const root = mkdtempSync(join(tmpdir(), 'nc-command-cwd-'));
	const sub = join(root, 'sub');
	mkdirSync(sub);
	try {
		const scope = createSessionContext(root);
		runInSessionContext(scope, () => setSessionCwd(sub));

		const prompt = runInSessionContext(scope, () =>
			executor.execute(cwdCommand(), []),
		);
		t.true(prompt.includes(`cwd=${resolve(sub)}`), prompt);
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
});

// The TUI, --plain and the daemon have one session per process, so the cwd is
// process-wide rather than carried by a session context.
test.serial('{{cwd}} follows a cd in a single-session process', t => {
	resetSessionCwd();
	const dir = mkdtempSync(join(tmpdir(), 'nc-command-cwd-'));
	try {
		setSessionCwd(dir);

		const prompt = executor.execute(cwdCommand(), []);
		t.true(prompt.includes(`cwd=${resolve(dir)}`), prompt);
	} finally {
		resetSessionCwd();
		rmSync(dir, {recursive: true, force: true});
	}
});

// getSafeSessionCwd() clamps a removed directory (torn-down worktree) back to
// the launch folder instead of handing the model a path that no longer exists.
test.serial('{{cwd}} falls back to the launch directory when the session dir is gone', t => {
	resetSessionCwd();
	const dir = mkdtempSync(join(tmpdir(), 'nc-command-cwd-'));
	setSessionCwd(dir);
	rmSync(dir, {recursive: true, force: true});
	try {
		const prompt = executor.execute(cwdCommand(), []);
		t.true(prompt.includes(`cwd=${resolve(process.cwd())}`), prompt);
	} finally {
		resetSessionCwd();
	}
});
