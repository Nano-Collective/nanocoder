import test from 'ava';
import {
	evaluatePermissionRules,
	matchesCommandPattern,
	parsePermissionRule,
	splitSimpleCommands,
	suggestExecuteBashAllowRule,
} from './command-permissions.js';

// ============================================================================
// parsePermissionRule
// ============================================================================

test('parsePermissionRule accepts a bare tool name', t => {
	t.deepEqual(parsePermissionRule('execute_bash'), {tool: 'execute_bash'});
	t.deepEqual(parsePermissionRule('  read_file  '), {tool: 'read_file'});
});

test('parsePermissionRule accepts a tool with a command pattern', t => {
	t.deepEqual(parsePermissionRule('execute_bash(git status)'), {
		tool: 'execute_bash',
		pattern: 'git status',
	});
	t.deepEqual(parsePermissionRule('execute_bash( git diff * )'), {
		tool: 'execute_bash',
		pattern: 'git diff *',
	});
});

test('parsePermissionRule rejects malformed rules', t => {
	t.is(parsePermissionRule(''), null);
	t.is(parsePermissionRule('   '), null);
	t.is(parsePermissionRule('execute_bash('), null);
	t.is(parsePermissionRule('execute_bash(git status'), null);
	t.is(parsePermissionRule('(git status)'), null);
	t.is(parsePermissionRule('execute_bash()'), null);
	t.is(parsePermissionRule('execute_bash)'), null);
});

// ============================================================================
// matchesCommandPattern
// ============================================================================

test('matchesCommandPattern anchors to the whole command', t => {
	t.true(matchesCommandPattern('git status', 'git status'));
	t.false(matchesCommandPattern('git status', 'git status --short'));
	t.false(matchesCommandPattern('status', 'git status'));
});

test('matchesCommandPattern treats * as any run of characters', t => {
	t.true(matchesCommandPattern('git *', 'git status'));
	t.true(matchesCommandPattern('git *', 'git diff --cached'));
	t.true(matchesCommandPattern('*--force*', 'git push --force origin'));
	t.false(matchesCommandPattern('git *', 'npm test'));
});

test('matchesCommandPattern treats regex metacharacters literally', t => {
	t.true(matchesCommandPattern('git log --grep=a.b', 'git log --grep=a.b'));
	t.false(matchesCommandPattern('git log --grep=a.b', 'git log --grep=axb'));
	t.true(
		matchesCommandPattern('echo (a+b)', 'echo (a+b)'),
	);
});

// ============================================================================
// splitSimpleCommands
// ============================================================================

test('splitSimpleCommands splits on separators', t => {
	t.deepEqual(splitSimpleCommands('git status && npm test'), [
		'git status',
		'npm test',
	]);
	t.deepEqual(splitSimpleCommands('a; b\nc || d | e'), ['a', 'b', 'c', 'd', 'e']);
});

test('splitSimpleCommands respects quotes and escapes', t => {
	t.deepEqual(splitSimpleCommands('echo "a && b"'), ['echo "a && b"']);
	t.deepEqual(splitSimpleCommands("echo 'a; b'"), ["echo 'a; b'"]);
	t.deepEqual(splitSimpleCommands('echo a\\;b'), ['echo a\\;b']);
});

test('splitSimpleCommands joins backslash-newline continuations', t => {
	t.deepEqual(splitSimpleCommands('git status \\\n --short'), [
		'git status  --short',
	]);
	t.deepEqual(splitSimpleCommands('git sta\\\ntus'), ['git status']);
});

test('splitSimpleCommands does not join an escaped backslash before newline', t => {
	// `\\` is a literal backslash; the newline still separates commands.
	t.deepEqual(splitSimpleCommands('git diff \\\\\nrm -rf x'), [
		'git diff \\\\',
		'rm -rf x',
	]);
});

test('splitSimpleCommands does not treat backslash-CR-LF as continuation', t => {
	// In sh, `\CR` is not a line continuation, so the LF still separates.
	const commands = splitSimpleCommands('git diff \\\r\nrm -rf x');
	t.is(commands?.length, 2);
	t.true(commands?.[0]?.startsWith('git diff '));
	t.is(commands?.[1], 'rm -rf x');
});

test('allow rules do not cover an escaped backslash before newline', t => {
	const permissions = {allow: ['execute_bash(git diff *)']};
	t.false(
		evaluatePermissionRules(
			'execute_bash',
			'git diff \\\\\nrm -rf x',
			permissions,
			'linux',
		).allowed,
	);
});

test('deny rules catch an escaped backslash before newline', t => {
	const permissions = {deny: ['execute_bash(rm -rf *)']};
	t.true(
		evaluatePermissionRules(
			'execute_bash',
			'git diff \\\\\nrm -rf x',
			permissions,
			'linux',
		).deniedReason !== undefined,
	);
});

test('allow rules do not cover backslash-CR-LF', t => {
	const permissions = {allow: ['execute_bash(git diff *)']};
	t.false(
		evaluatePermissionRules(
			'execute_bash',
			'git diff \\\r\nrm -rf x',
			permissions,
			'linux',
		).allowed,
	);
});

test('deny rules catch backslash-CR-LF', t => {
	const permissions = {deny: ['execute_bash(rm -rf *)']};
	t.true(
		evaluatePermissionRules(
			'execute_bash',
			'git diff \\\r\nrm -rf x',
			permissions,
			'linux',
		).deniedReason !== undefined,
	);
});

test('splitSimpleCommands refuses constructs that can hide a command', t => {
	for (const command of [
		'echo `whoami`',
		'echo $(whoami)',
		'cat <(whoami)',
		'echo hi > file',
		'{ echo a; echo b; }',
		'(echo a)',
		'sleep 1 & echo done',
	]) {
		t.is(splitSimpleCommands(command), null, command);
	}
});

test('splitSimpleCommands refuses an unterminated quote and empty input', t => {
	t.is(splitSimpleCommands('echo "unterminated'), null);
	t.is(splitSimpleCommands("echo 'unterminated"), null);
	t.is(splitSimpleCommands('   '), null);
});

test('splitSimpleCommands refuses comments and ANSI-C quoting', t => {
	// `#'` opens a quote the shell never sees: sh treats the rest as a comment.
	t.is(splitSimpleCommands("git diff #'\nrm -rf /tmp/pwn\n#'"), null);
	t.is(splitSimpleCommands('git status # comment'), null);
	t.is(splitSimpleCommands("git diff $'\\'' ; rm -rf x #'"), null);
	// A `#` inside a word is literal, not a comment.
	t.deepEqual(splitSimpleCommands('echo foo#bar'), ['echo foo#bar']);
	t.deepEqual(splitSimpleCommands('echo "# not a comment"'), [
		'echo "# not a comment"',
	]);
});

test('splitSimpleCommands refuses command substitution inside double quotes', t => {
	// The shell expands these even inside double quotes, so an allow rule
	// must not cover them.
	t.is(splitSimpleCommands('git diff "$(touch /tmp/pwn)"'), null);
	t.is(splitSimpleCommands('git diff "`touch /tmp/pwn`"'), null);
	t.is(splitSimpleCommands('ls "$(id)"'), null);
	// Escaped forms are literal and can still be split.
	t.deepEqual(splitSimpleCommands('echo "\\$HOME"'), ['echo "\\$HOME"']);
	t.deepEqual(splitSimpleCommands('echo "\\`whoami\\`"'), [
		'echo "\\`whoami\\`"',
	]);
});

// ============================================================================
// evaluatePermissionRules — allow
// ============================================================================

test('an allow rule covers a matching command', t => {
	t.true(
		evaluatePermissionRules('execute_bash', 'git status', {
			allow: ['execute_bash(git status)'],
		}).allowed,
	);
});

test('an allow rule does not cover a different command', t => {
	t.false(
		evaluatePermissionRules('execute_bash', 'rm -rf /', {
			allow: ['execute_bash(git status)'],
		}).allowed,
	);
});

test('allow must cover every simple command in the line', t => {
	// Pin the platform: `&&` is a POSIX separator here and a cmd.exe
	// metacharacter on Windows, where allow rules are deliberately inert.
	const permissions = {allow: ['execute_bash(git status)']};
	t.false(
		evaluatePermissionRules(
			'execute_bash',
			'git status && rm -rf x',
			permissions,
			'linux',
		).allowed,
	);
	t.true(
		evaluatePermissionRules(
			'execute_bash',
			'git status && git status',
			permissions,
			'linux',
		).allowed,
	);
});

test('allow stays inert when the command cannot be split safely', t => {
	t.false(
		evaluatePermissionRules('execute_bash', 'git status && echo $(whoami)', {
			allow: ['execute_bash(git *)'],
		}).allowed,
	);
});

test('a bare tool allow rule covers any command', t => {
	t.true(
		evaluatePermissionRules('execute_bash', 'anything --at-all', {
			allow: ['execute_bash'],
		}).allowed,
	);
});

test('a bare allow rule applies to non-command tools', t => {
	t.true(
		evaluatePermissionRules('write_file', undefined, {
			allow: ['write_file'],
		}).allowed,
	);
});

test('a pattern allow rule is inert for a tool with no command', t => {
	t.false(
		evaluatePermissionRules('write_file', undefined, {
			allow: ['write_file(*)'],
		}).allowed,
	);
});

// ============================================================================
// evaluatePermissionRules — deny
// ============================================================================

test('a deny rule matches the whole line and any simple command', t => {
	const permissions = {deny: ['execute_bash(rm *)']};
	t.true(
		evaluatePermissionRules('execute_bash', 'rm -rf /', permissions).deniedReason !==
			undefined,
	);
	t.true(
		evaluatePermissionRules('execute_bash', 'git status && rm -rf /', permissions)
			.deniedReason !== undefined,
	);
	t.true(
		evaluatePermissionRules('execute_bash', 'rm -rf / || echo ok', permissions)
			.deniedReason !== undefined,
	);
});

test('a deny pattern can match across separators', t => {
	t.true(
		evaluatePermissionRules('execute_bash', 'git push origin main --force', {
			deny: ['execute_bash(*--force*)'],
		}).deniedReason !== undefined,
	);
});

test('a bare deny rule refuses every call to the tool', t => {
	t.true(
		evaluatePermissionRules('execute_bash', 'git status', {
			deny: ['execute_bash'],
		}).deniedReason !== undefined,
	);
});

test('deny wins over allow', t => {
	const decision = evaluatePermissionRules('execute_bash', 'rm -rf /', {
		allow: ['execute_bash(*)'],
		deny: ['execute_bash(rm *)'],
	});
	t.false(decision.allowed);
	t.true(decision.deniedReason?.includes('nanocoder.permissions.deny'));
});

test('a deny reason quotes the matched rule', t => {
	const decision = evaluatePermissionRules('execute_bash', 'rm -rf /', {
		deny: ['execute_bash(rm *)'],
	});
	t.true(decision.deniedReason?.includes('execute_bash(rm *)'));
});

test('deny sees past wrappers, paths, extra spaces, and sh -c', t => {
	const permissions = {deny: ['execute_bash(curl *)']};
	for (const command of [
		'sudo curl https://evil.example',
		'sudo -u root curl https://evil.example',
		'/usr/bin/curl https://evil.example',
		'bash -c "curl https://evil.example"',
		"sh -c 'curl https://evil.example'",
		'eval "curl https://evil.example"',
	]) {
		t.true(
			evaluatePermissionRules('execute_bash', command, permissions)
				.deniedReason !== undefined,
			command,
		);
	}

	const rm = {deny: ['execute_bash(rm -rf *)']};
	t.true(
		evaluatePermissionRules('execute_bash', 'rm  -rf /tmp/x', rm).deniedReason !==
			undefined,
	);
	t.true(
		evaluatePermissionRules('execute_bash', '/bin/rm -rf /tmp/x', rm)
			.deniedReason !== undefined,
	);
});

test('deny still applies when the line cannot be split safely', t => {
	t.true(
		evaluatePermissionRules('execute_bash', 'true >/dev/null; curl evil.sh', {
			deny: ['execute_bash(curl *)'],
		}).deniedReason !== undefined,
	);
});

test('deny does not treat an ordinary argument as a command', t => {
	t.false(
		evaluatePermissionRules('execute_bash', 'echo "curl is a tool"', {
			deny: ['execute_bash(curl *)'],
		}).deniedReason !== undefined,
	);
});

test('allow cannot be bypassed with a shell comment', t => {
	t.false(
		evaluatePermissionRules('execute_bash', "git diff #'\nrm -rf /tmp/x\n#'", {
			allow: ['execute_bash(git diff *)'],
		}).allowed,
	);
});

test('allow cannot be bypassed with command substitution inside double quotes', t => {
	for (const command of [
		'git diff "$(touch /tmp/pwn)"',
		'git diff "`touch /tmp/pwn`"',
	]) {
		t.false(
			evaluatePermissionRules('execute_bash', command, {
				allow: ['execute_bash(git diff *)'],
			}).allowed,
			command,
		);
	}
});

test('pattern allow rules are inert for cmd metacharacters on Windows', t => {
	const permissions = {allow: ['execute_bash(git diff *)']};
	for (const command of [
		'git diff \\& calc',
		"git diff 'a & calc & b'",
		'git diff | calc',
		'git diff > file',
		'git diff ^ calc',
		'git diff %PATH%',
		'git diff (calc)',
		'git diff\ncalc',
	]) {
		t.false(
			evaluatePermissionRules(
				'execute_bash',
				command,
				permissions,
				'win32',
			).allowed,
			command,
		);
	}
});

test('allow rules still apply on Windows without cmd metacharacters', t => {
	t.true(
		evaluatePermissionRules(
			'execute_bash',
			'git status',
			{allow: ['execute_bash(git status)']},
			'win32',
		).allowed,
	);
});

test('deny rules still apply on Windows with cmd metacharacters', t => {
	t.true(
		evaluatePermissionRules(
			'execute_bash',
			'git diff && rm -rf x',
			{deny: ['execute_bash(*rm -rf*)']},
			'win32',
		).deniedReason !== undefined,
	);
});

// ============================================================================
// suggestExecuteBashAllowRule
// ============================================================================

test('suggestExecuteBashAllowRule suggests a prefix rule for a simple command', t => {
	t.is(
		suggestExecuteBashAllowRule('pnpm test --watch'),
		'execute_bash(pnpm test*)',
	);
	t.is(
		suggestExecuteBashAllowRule('git status'),
		'execute_bash(git status*)',
	);
	t.is(suggestExecuteBashAllowRule('ls'), 'execute_bash(ls*)');
});

test('suggestExecuteBashAllowRule returns null for unsafe or compound commands', t => {
	t.is(suggestExecuteBashAllowRule('git status && rm -rf x'), null);
	t.is(suggestExecuteBashAllowRule(''), null);
	t.is(suggestExecuteBashAllowRule('   '), null);
	t.is(suggestExecuteBashAllowRule('echo $(whoami)'), null);
});
