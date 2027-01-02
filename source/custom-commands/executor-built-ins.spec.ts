import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, join} from 'node:path';
import test from 'ava';
import {
	createSessionContext,
	runInSessionContext,
} from '@/services/session-context';
import {resetSessionCwd, setSessionCwd} from '@/services/session-cwd';
import type {CustomCommand} from '@/types/index';
import {CustomCommandExecutor} from './executor';

console.log('\ncustom-commands/executor-built-ins.spec.ts');

const executor = new CustomCommandExecutor();

function command(
	content: string,
	parameters?: string[],
): CustomCommand {
	return {
		name: 'vars',
		fullName: 'vars',
		namespace: '',
		path: '/test/vars.md',
		content,
		metadata: parameters ? {parameters} : {},
	};
}

function localDate(date: Date): string {
	const month = String(date.getMonth() + 1).padStart(2, '0');
	const day = String(date.getDate()).padStart(2, '0');
	return `${date.getFullYear()}-${month}-${day}`;
}

/** A session folder in a temp dir, optionally with a `.git/HEAD`. */
function withSessionRoot<T>(
	head: string | null,
	run: (root: string) => T,
): T {
	resetSessionCwd();
	const root = mkdtempSync(join(tmpdir(), 'nc-command-vars-'));
	try {
		if (head !== null) {
			mkdirSync(join(root, '.git'));
			writeFileSync(join(root, '.git', 'HEAD'), head);
		}
		return run(root);
	} finally {
		rmSync(root, {recursive: true, force: true});
	}
}

function expandIn(root: string, cmd: CustomCommand, args: string[] = []) {
	return runInSessionContext(createSessionContext(root), () =>
		executor.execute(cmd, args),
	);
}

test.serial('{{date}} is the local date as YYYY-MM-DD', t => {
	const before = localDate(new Date());
	const prompt = executor.execute(command('date={{date}}'), []);
	const after = localDate(new Date());

	const match = prompt.match(/date=(\S*)/);
	t.truthy(match, prompt);
	t.true([before, after].includes(match?.[1] ?? ''), prompt);
});

test.serial('{{branch}} is the branch of the session folder', t => {
	withSessionRoot('ref: refs/heads/feature/changelog\n', root => {
		const prompt = expandIn(root, command('branch={{branch}}'));
		t.true(prompt.includes('branch=feature/changelog'), prompt);
	});
});

test.serial('{{branch}} follows a cd into another repository', t => {
	withSessionRoot(null, root => {
		const other = join(root, 'other');
		mkdirSync(join(other, '.git'), {recursive: true});
		writeFileSync(join(other, '.git', 'HEAD'), 'ref: refs/heads/release\n');
		const scope = createSessionContext(root);
		runInSessionContext(scope, () => setSessionCwd(other));

		const prompt = runInSessionContext(scope, () =>
			executor.execute(command('branch={{branch}}'), []),
		);
		t.true(prompt.includes('branch=release'), prompt);
	});
});

test.serial('{{branch}} is empty on a detached HEAD and its section drops', t => {
	withSessionRoot('1234567890abcdef1234567890abcdef12345678\n', root => {
		const prompt = expandIn(
			root,
			command('review[{{# branch }} on {{branch}}{{/ branch }}] b={{branch}}.'),
		);
		t.true(prompt.includes('review[] b=.'), prompt);
		t.false(prompt.includes('1234567'), prompt);
	});
});

test.serial('{{branch}} is empty outside a git repository', t => {
	withSessionRoot(null, root => {
		const prompt = expandIn(
			root,
			command('{{^ branch }}no repo{{/ branch }} b={{branch}}.'),
		);
		t.true(prompt.includes('no repo b=.'), prompt);
	});
});

test.serial('{{project}} is the basename of the project root, even after a cd', t => {
	withSessionRoot(null, root => {
		const sub = join(root, 'packages', 'api');
		mkdirSync(sub, {recursive: true});
		const scope = createSessionContext(root);
		runInSessionContext(scope, () => setSessionCwd(sub));

		const prompt = runInSessionContext(scope, () =>
			executor.execute(command('project={{project}}'), []),
		);
		t.true(prompt.includes(`project=${basename(root)}`), prompt);
	});
});

test.serial('declared parameters override built-ins of the same name', t => {
	withSessionRoot('ref: refs/heads/main\n', root => {
		const prompt = expandIn(
			root,
			command('{{branch}}|{{date}}|{{project}}', ['branch', 'date', 'project']),
			['topic', 'yesterday', 'other'],
		);
		t.true(prompt.includes('topic|yesterday|other'), prompt);
	});
});

test.serial('a declared parameter left empty stays empty', t => {
	withSessionRoot('ref: refs/heads/main\n', root => {
		const prompt = expandIn(root, command('b={{branch}}.', ['branch']));
		t.true(prompt.includes('b=.'), prompt);
	});
});
