/**
 * Security tests for the `execute_bash` command guard.
 *
 * Every case drives the production validator through its exported tool entry
 * (`executeBashTool.validator`), so removing the guard in
 * `source/tools/execute-bash.tsx` makes the rejected cases below fail. The
 * previous version of this file imported only `child_process`/`fs` and
 * asserted on commands the test ran itself, so it passed with the guard gone.
 */
import test from 'ava';
import {executeBashTool} from '@/tools/execute-bash';

console.log('\ncommand-injection.spec.ts');

function validate(command: string) {
	return executeBashTool.validator!({command});
}

/**
 * Hostile input carried over from the original spec, now shaped as commands
 * that the guard has to judge instead of strings the test hands to a shell.
 */
const INJECTION_COMMANDS = [
	'find . -name *.txt; rm -rf /',
	'grep -rn test; rm -rf / .',
	'ls && mkfs.ext4 /dev/sda',
	'echo start; rm -rf ~',
	'cd ~ && rm -rf ..',
	'echo "$(rm -rf /)"',
	'echo `rm -rf /`',
	'x=$(rm -rf /)',
	"bash -c 'rm -rf /'",
	'sudo rm -rf /',
	'printf x; mkfs.ext4 /dev/sda',
];

const DESTRUCTIVE_COMMANDS = [
	'rm -rf /',
	'rm -RF /',
	'rm -rf /*',
	'rm -rf ~',
	'rm -rf $HOME/..',
	'MKFS.ext4 /dev/sda',
	'dd if=/dev/zero of=/dev/sda bs=1M',
	'cat /dev/zero > /dev/sda',
	'chmod -R 000 /',
	':(){ :|:& };:',
];

const QUOTED_TEXT_COMMANDS = [
	'echo "rm -rf /"',
	"echo 'test; rm -rf /'",
	'grep -rn "test; rm -rf /" .',
	'grep -rn \'test && echo hacked\' .',
	'git commit -m "docs: explain why chmod -R 000 is blocked"',
	'printf "%s" \'dd if=/dev/zero of=/dev/sda\'',
];

const ORDINARY_COMMANDS = [
	'ls -la',
	'git status --short',
	'rm -rf ./build',
	'pnpm test:ava source/security/command-injection.spec.ts',
];

test('execute_bash guard rejects destructive commands', async t => {
	for (const command of DESTRUCTIVE_COMMANDS) {
		const result = await validate(command);
		t.false(result.valid, `expected ${JSON.stringify(command)} to be blocked`);
	}
});

test('execute_bash guard rejects injections hidden behind shell metacharacters', async t => {
	for (const command of INJECTION_COMMANDS) {
		const result = await validate(command);
		t.false(result.valid, `expected ${JSON.stringify(command)} to be blocked`);
	}
});

test('execute_bash guard pins the rejection contract for rm -rf /', async t => {
	const result = await validate('rm -rf /');
	t.false(result.valid);
	if (!result.valid) {
		t.regex(result.error, /potentially destructive operation/);
		t.true(result.error.includes('rm -rf /'));
	}
});

test('execute_bash guard allows the same payload when it is quoted text', async t => {
	for (const command of QUOTED_TEXT_COMMANDS) {
		const result = await validate(command);
		t.true(
			result.valid,
			`expected ${JSON.stringify(command)} to be allowed: ${
				result.valid ? '' : result.error
			}`,
		);
	}
});

test('execute_bash guard allows ordinary commands', async t => {
	for (const command of ORDINARY_COMMANDS) {
		const result = await validate(command);
		t.true(
			result.valid,
			`expected ${JSON.stringify(command)} to be allowed: ${
				result.valid ? '' : result.error
			}`,
		);
	}
});

test('execute_bash guard is wired into the exported tool', async t => {
	t.is(executeBashTool.name, 'execute_bash');
	t.is(typeof executeBashTool.validator, 'function');
	const result = await executeBashTool.validator!({command: ''});
	t.false(result.valid, 'empty commands must not be valid');
});
