import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import {themes} from '../config/themes';
import {ThemeContext} from '../hooks/useTheme';
import {resetSessionCwd, setSessionCwd} from '../services/session-cwd';	import {
	bashRunFailed,
	distillBashResultForLLM,
	executeBashCommand,
	executeBashTool,
	formatBashResultForLLM,
	resolveBashTimeoutMs,
} from './execute-bash';

// ============================================================================
// Test Helpers
// ============================================================================

console.log(`\nexecute-bash.spec.tsx – ${React.version}`);

// Create a mock theme provider for tests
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
// Tests for ExecuteBashFormatter Component Rendering
// ============================================================================

test('ExecuteBashFormatter renders with command', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({command: 'echo "hello"'}, 'hello');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /execute_bash/);
	t.regex(output!, /echo "hello"/);
});

test('ExecuteBashFormatter shows command for confirmation preview', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	// Formatter is used for confirmation preview - only shows command, not output
	const element = formatter({command: 'echo test'});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /execute_bash/);
	t.regex(output!, /Command:/);
	t.regex(output!, /echo test/);
});

test('ExecuteBashFormatter shows description when provided', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({
		command: 'git commit -m "feat: add cache" && git push',
		description: 'Commit the staged files and push to remote repository.',
	});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Description:/);
	t.regex(output!, /Commit the staged files and push to remote repository\./);
	t.regex(output!, /Command:/);
});

test('ExecuteBashFormatter renders without result', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({command: 'ls'});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /execute_bash/);
	t.regex(output!, /ls/);
	t.notRegex(output!, /Description:/);
});

test('ExecuteBashFormatter splits compound commands onto separate lines', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const command = 'dolt version; echo "==="; ls -la /usr/local/bin/dolt';
	const element = formatter({command});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	const lines = output!.split('\n');
	t.true(lines.some(line => line.includes('dolt version;')));
	t.true(lines.some(line => line.includes('echo "===";')));
	t.true(lines.some(line => line.includes('ls -la /usr/local/bin/dolt')));
	// The whole point: no single rendered line carries two segments
	t.false(
		lines.some(
			line => line.includes('dolt version;') && line.includes('ls -la'),
		),
		'Compound segments must not share a line',
	);
});

test('ExecuteBashFormatter keeps a quoted semicolon on one line', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({command: 'echo "hello; world"'});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	const lines = output!.split('\n');
	t.true(lines.some(line => line.includes('echo "hello; world"')));
});

test('ExecuteBashFormatter handles complex commands', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const command = 'find . -name "*.ts" | grep -v node_modules';
	const element = formatter({command}, 'file1.ts\nfile2.ts');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /find/);
});

test('ExecuteBashFormatter wraps long command instead of truncating', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const longCommand =
		'find /very/long/path/to/some/directory -name "*.ts" -exec grep -l "someVeryLongPatternThatExceedsTheTerminalWidth" {} \\; | sort | uniq -c | sort -rn | head -20';
	const element = formatter({command: longCommand});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /execute_bash/);
	// The command wraps onto multiple lines, so the full command - including its
	// tail - is shown rather than cut off with a truncation ellipsis.
	t.false(output!.includes('…'), 'Command should wrap, not truncate');
	t.true(
		output!.includes('head'),
		'Tail of the long command should still be displayed',
	);
});

test('ExecuteBashFormatter shows a non-default timeout', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({command: 'npm run build', timeout_seconds: 300});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.regex(output!, /Timeout/);
	t.regex(output!, /300 seconds/);
});

test('ExecuteBashFormatter keeps the default timeout out of the preview', t => {
	const formatter = executeBashTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({command: 'ls'});
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	t.false(lastFrame()!.includes('Timeout'));
});

// execute_bash returns {llmContent, isError}. These tests assert on the text
// the model receives, so they read llmContent; isError has its own tests.
async function runBash(command: string): Promise<string> {
	const result = await executeBashTool.tool.execute!(
		{command},
		{toolCallId: 'test', messages: []},
	);
	return result.llmContent;
}

// ============================================================================
// Tests for execute_bash Tool Handler - Basic Functionality
// ============================================================================

test('execute_bash runs simple echo command', async t => {
	const result = await runBash('echo "test output"');

	t.truthy(result);
	t.true(result.includes('test output'));
});

test('execute_bash returns output from ls command', async t => {
	const result = await runBash('ls');

	t.truthy(result);
	t.is(typeof result, 'string');
});

test('execute_bash handles command with pipes', async t => {
	const result = await runBash('echo "line1\nline2\nline3" | grep line2');

	t.truthy(result);
	t.true(result.includes('line2'));
	t.false(result.includes('line1'));
});

test('execute_bash handles command with redirects', async t => {
	const result = await runBash('echo "test" 2>&1');

	t.truthy(result);
	t.true(result.includes('test'));
});

test('execute_bash preserves multiline output', async t => {
	const result = await runBash('echo "line1"; echo "line2"; echo "line3"');

	t.truthy(result);
	t.true(result.includes('line1'));
	t.true(result.includes('line2'));
	t.true(result.includes('line3'));
});

// ============================================================================
// Tests for execute_bash Tool Handler - Error Handling
// ============================================================================

test('execute_bash captures stderr output', async t => {
	const result = await runBash('echo "error message" >&2');

	t.truthy(result);
	// Should include STDERR label when stderr is present
	t.true(result.includes('STDERR') || result.includes('error message'));
});

test('execute_bash handles command not found', async t => {
	const result = await runBash('nonexistentcommand12345');

	t.truthy(result);
	// Should capture the error output
	t.true(
		result.includes('not found') ||
			result.includes('command not found') ||
			result.includes('STDERR'),
	);
});

test('execute_bash handles syntax errors', async t => {
	const result = await runBash('echo "unclosed quote');

	t.truthy(result);
	// Should capture the syntax error
	t.is(typeof result, 'string');
});

// ============================================================================
// Tests for execute_bash Tool Handler - Output Truncation
// ============================================================================

test('execute_bash truncates long output to 2000 characters', async t => {
	// Generate output longer than 2000 characters
	// Use POSIX-compatible syntax (seq instead of bash brace expansion)
	const longCommand =
		'seq 1 100 | while read i; do echo "This is a long line of text that repeats many times"; done';
	const result = await runBash(longCommand);

	t.truthy(result);
	// Should be truncated to around 2000 characters
	t.true(
		result.length <= 2100,
		`Output length ${result.length} should be <= 2100`,
	);
	// Should include truncation message
	t.true(result.includes('[Output truncated'));
});

test('execute_bash does not truncate short output', async t => {
	const result = await runBash('echo "short output"');

	t.truthy(result);
	t.false(result.includes('[Output truncated'));
	t.true(result.includes('short output'));
});

test.serial(
	'execute_bash keeps the summary at the end of output larger than the 5 MB cap',
	async t => {
		// The issue's repro: ~8 MB of progress lines, then a final summary. The
		// per-stream cap keeps the head and the tail, so the model still sees the
		// summary the command ended with (#2237).
		const result = await runBash(
			`node -e "for(let i=0;i<200000;i++)console.log('progress line '+i+' ok ok ok ok ok ok'); console.log('SUMMARY: 1 failed')"`,
		);

		t.true(
			result.includes('SUMMARY: 1 failed'),
			'the final summary must reach the model',
		);
		t.true(result.length <= 2100, `result is trimmed (${result.length} chars)`);
		const total = result.match(
			/Output truncated: (\d+) bytes total across stdout and stderr \((\d+) omitted/,
		);
		t.truthy(total, 'the final marker reports the true output size');
		t.true(
			Number(total?.[1]) > 5 * 1024 * 1024,
			'the marker reports the real stream bytes, not the retained window',
		);
		t.true(Number(total?.[2]) > 0, 'the marker reports omitted bytes');
	},
);

test('execute_bash gives the model plain text, not JSON', async t => {
	const result = await runBash('echo "test"');

	t.truthy(result);
	t.is(typeof result, 'string');
	// Should NOT be JSON with fullOutput and llmContext
	t.false(result.includes('fullOutput'));
	t.false(result.includes('llmContext'));
});

// ============================================================================
// Tests for execute_bash Tool Handler - Special Characters
// ============================================================================

test('execute_bash handles special characters in output', async t => {
	const result = await runBash('echo "special: $@#%^&*()"');

	t.truthy(result);
	t.true(result.includes('special'));
});

test('execute_bash handles quotes in commands', async t => {
	const result = await runBash('echo "He said \\"hello\\""');

	t.truthy(result);
	t.true(result.includes('said'));
});

test('execute_bash handles newlines in command', async t => {
	const result = await runBash('echo "line1\nline2"');

	t.truthy(result);
	t.is(typeof result, 'string');
});

// ============================================================================
// Tests for execute_bash Tool Configuration
// ============================================================================

test('execute_bash tool has correct name', t => {
	t.is(executeBashTool.name, 'execute_bash');
});

test('execute_bash tool requires confirmation', t => {
	// Execute bash should require confirmation for security
	t.is(typeof executeBashTool.approval, 'function');
});

test('execute_bash tool has handler function', t => {
	t.is(typeof executeBashTool.tool.execute, 'function');
});

test('execute_bash tool has formatter function', t => {
	t.is(typeof executeBashTool.formatter, 'function');
});

// ============================================================================
// Tests for the per-call timeout
// ============================================================================

test('resolveBashTimeoutMs defaults to 2 minutes', t => {
	t.is(resolveBashTimeoutMs(), 120_000);
	t.is(resolveBashTimeoutMs(undefined), 120_000);
});

test('resolveBashTimeoutMs clamps to 1 second and 300 seconds', t => {
	t.is(resolveBashTimeoutMs(0), 1_000);
	t.is(resolveBashTimeoutMs(-10), 1_000);
	t.is(resolveBashTimeoutMs(300), 300_000);
	t.is(resolveBashTimeoutMs(600), 300_000);
});

test('execute_bash kills a command at the requested timeout_seconds', async t => {
	const result = await executeBashTool.tool.execute!(
		{command: 'sleep 5', timeout_seconds: 1},
		{toolCallId: 'test', messages: []},
	);

	// The message names the limit that was applied, in seconds, so the model
	// can decide whether a larger timeout_seconds is worth another run.
	t.regex(result.llmContent, /timed out after 1 seconds/);
	t.true(result.isError);
});

// ============================================================================
// Tests for execute_bash Tool Handler - Edge Cases
// ============================================================================

test('execute_bash handles empty command output', async t => {
	const result = await runBash('true');

	// Empty output returns empty string, which is falsy but valid
	t.is(typeof result, 'string');
	// Empty output is still a valid string
	t.true(result.length >= 0);
});

test('execute_bash handles commands with no output', async t => {
	const result = await runBash(':');

	// Empty output returns empty string, which is falsy but valid
	t.is(typeof result, 'string');
});

test('execute_bash handles whitespace-only output', async t => {
	const result = await runBash('echo "   "');

	t.truthy(result);
	t.is(typeof result, 'string');
});

test('execute_bash reports a non-zero exit as an error', async t => {
	// A command that exits non-zero returns normally rather than throwing, so
	// the handler has to say so itself or callers see a successful run.
	const result = await executeBashTool.tool.execute!(
		{command: 'exit 7'},
		{toolCallId: 'test', messages: []},
	);

	t.true(result.isError);
	t.true(result.llmContent.includes('EXIT_CODE: 7'));
});

test('execute_bash leaves a clean run unflagged', async t => {
	const result = await executeBashTool.tool.execute!(
		{command: 'true'},
		{toolCallId: 'test', messages: []},
	);

	t.false(result.isError);
});

test('bashRunFailed: distinguishes a clean run from a failure', t => {
	const base = {
		executionId: 'exec-1',
		command: 'x',
		outputPreview: '',
		fullOutput: '',
		stderr: '',
		isComplete: true,
	};

	t.false(bashRunFailed({...base, exitCode: 0, error: null}));
	t.true(bashRunFailed({...base, exitCode: 1, error: null}));
	t.true(bashRunFailed({...base, exitCode: null, error: 'spawn ENOENT'}));
	// No exit code and no error means the run never reported one - not
	// something to surface as a failed command.
	t.false(bashRunFailed({...base, exitCode: null, error: null}));
});

// The fork-bomb pattern used to be an unescaped regex: `|` acted as
// alternation and `()` as an empty group, so the real bomb slipped through
// while harmless strings like `echo a:{:b` were blocked.
for (const command of [
	':(){ :|:& };:',
	':(){:|:&};:',
	'bomb(){ bomb|bomb& };bomb',
]) {
	test(`execute_bash validator blocks fork bomb ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.false(result.valid);
	});
}

for (const command of ['echo a:{:b', 'ls | grep x &', 'f(){ echo hi; }; f']) {
	test(`execute_bash validator allows ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.true(result.valid);
	});
}

// The pattern guard used to match anywhere in the command text, so searching
// for or printing one of the patterns was refused as if it ran it.
for (const command of [
	'grep "dd if=" build.log',
	"grep -rn 'mkfs' docs/",
	'echo "never pipe to > /dev/sda"',
	'git commit -m "docs: explain why chmod -R 000 is blocked"',
	'rg "dd\\\\s+if=" source/',
	'ls ./add if=x',
	'cat mkfsnotes.txt',
]) {
	test(`execute_bash validator allows quoted or embedded pattern ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.true(result.valid);
	});
}

// Quoting only spares a quoted argument. A quoted command name, a quoted
// redirect target, and a quoted string another shell runs are still checked.
for (const command of [
	'mkfs.ext4 /dev/sda1',
	'sudo dd if=/dev/zero of=/dev/sda',
	'"mkfs" /dev/sda1',
	'ls && "dd" if=/dev/zero of=/dev/sda',
	'cat image.bin > "/dev/sda"',
	'bash -c "dd if=/dev/zero of=/dev/sda"',
	"sh -lc 'mkfs.ext4 /dev/sda1'",
	'eval "chmod -R 000 /"',
	'ssh host "mkfs /dev/sda"',
	'grep x file; mkfs /dev/sda',
	// The shell opens no quote in a comment, after a backslash, or in a
	// heredoc body, so a quote there must not hide the next command.
	'echo # "\nmkfs /dev/sda\necho "x"',
	"ls # '\ndd if=/dev/zero of=/dev/sda\n# '",
	'echo \\" ; mkfs /dev/sda ; echo "x"',
	'cat <<EOF\n"\nEOF\nchmod -R 000 /\necho "x"',
]) {
	test(`execute_bash validator still blocks ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.false(result.valid);
	});
}

// The `rm -rf /` guard used to be a single regex that only matched that exact
// spelling, so every other way of writing "recursive force delete of /" got
// through. These are the variants from the issue, plus the spellings the old
// regex happened to catch (`/*/*`, `/.*`, `/?`) which the parser still has to
// refuse.
const testHome = homedir().replace(/\\/g, '/');
for (const command of [
	'rm -rf /',
	'rm -fr /',
	'rm -r -f /',
	'rm -Rf /',
	'rm --recursive --force /',
	'rm -rf --no-preserve-root /',
	'rm -r --no-preserve-root /',
	'rm -rf /*',
	'rm -rf /*/*',
	'rm -rf /*/',
	'rm -rf //',
	'rm -rf /.',
	'rm -rf /..',
	'rm -rf /.*',
	'rm -rf /?',
	'rm -rf /{etc,usr}',
	'rm -rf /tmp/..',
	'RM -RF /',
	'rm -rf ~',
	'rm -rf ~/',
	'rm -rf ~/*',
	// `~/..` is the directory that holds every user's home, not a project
	// directory, and `..` can be stacked past it. The `$HOME` spellings and
	// the real home path are the same directory written another way.
	'rm -rf ~/..',
	'rm -rf ~/../..',
	// `~user` is another account's home. `..` past it is the same shared
	// parent as `~/..`, and the bare form is that account's home.
	'rm -rf ~root',
	'rm -rf ~root/',
	'rm -rf ~root/..',
	'rm -rf ~root/project/..',
	'rm -rf $HOME/..',
	'rm -rf ${HOME}/..',
	'rm -rf "$HOME/.."',
	'rm -rf $HOME/../..',
	// A relative target after a `cd` is resolved against that directory, so
	// reaching the home parent, the home or the root through `cd` is caught
	// too (#2323).
	'cd ~ && rm -rf ..',
	'cd ~; rm -rf ..',
	'cd && rm -rf ..',
	'cd $HOME && rm -rf ../*',
	'cd "$HOME" && rm -fr ./..',
	'cd ~/project && rm -rf ..',
	'cd ~/project && rm -rf ../..',
	'cd -P ~ && rm -rf ..',
	'pushd ~ && rm -rf ..',
	'cd ~ && cd project && rm -rf ../..',
	`cd "${testHome}" && rm -rf ..`,
	'cd /tmp && rm -rf ..',
	'cd / && rm -rf *',
	'cd /home && rm -rf *',
	// The real home directory and its parent, not just the `~`/`$HOME`
	// spellings, so this asserts the `os.homedir()` derivation itself.
	`rm -rf "${testHome}"`,
	`rm -rf "${testHome}/.."`,
	'rm -rf /home/user/..',
	'rm -rf /home/user/../..',
	'rm -rf /Users/alice/..',
	// The parents themselves hold every account, so naming them directly is
	// just as destructive.
	'rm -rf /home',
	'rm -rf /home/*',
	'rm -rf /Users',
	'rm -rf /Users/*',
	'rm -rf $HOME',
	'rm -rf "$HOME"',
	'rm -rf "${HOME}/"',
	'sudo rm -fr /',
	'/bin/rm -r -f /',
	'ls && rm -fr /',
	// A backslash-newline is a line continuation, so this is one command.
	'rm -rf \\\n/',
	'rm -rf \\\r\n/',
]) {
	test(`execute_bash validator blocks ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.false(result.valid);
	});
}

// The guard blocks the target, not every mention of `rm`: ordinary cleanups,
// plain deletes, and recursive deletes below the home directory stay allowed.
for (const command of [
	'rm -rf /tmp',
	'rm -rf /tmp/nanocoder-build',
	'rm -rf /tmp/*',
	'rm -rf ./dist',
	'rm -rf node_modules',
	'rm -rf ~/project',
	'rm -rf ~/project/node_modules',
	`rm -rf "${testHome}/project"`,
	'rm -rf $HOME/project',
	'rm -rf $HOME/project/.cache',
	'rm -rf /home/user/project',
	'rm -rf /Users/alice/project',
	'rm -rf "/tmp/build dir"',
	'rm -rf .',
	'rm -rf ./',
	'rm -rf ../dist',
	'rm -f /tmp/foo',
	'rm -r /tmp/foo',
	'rm --version',
	'rm -rf src && ls /',
	// A `cd` into a project and a relative cleanup there stays allowed, and a
	// relative `cd` from an unknown directory does not make `..` destructive.
	'cd ~/project && rm -rf node_modules dist',
	'cd ~/project/build && rm -rf ../dist',
	'cd /tmp && rm -rf *',
	'cd / && rm -rf tmp/nanocoder-build',
	'cd build && rm -rf ..',
	'cd - && rm -rf ..',
	// A bare newline ends the command: `rm -rf` runs with no operand and `/`
	// is a separate (permission-denied) command, so this is not a delete of /.
	'rm -rf\n/',
	// `rm` as a sub-command of another tool, and one whose argument list ends
	// at the shell's `;` rather than at a target.
	'git rm -rf src',
	'find . -name "*.tmp" -exec rm -rf {} ;',
]) {
	test(`execute_bash validator allows ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.true(result.valid);
	});
}

// An `rm` that only appears inside a quoted argument is text being passed
// around - a commit message, a note, a search term - not a delete (#2238).
for (const command of [
	'git commit -m "docs: warn never to run rm -rf / on CI"',
	"echo 'rm -rf ~' >> notes.txt",
	'grep -rn "rm -rf /" scripts/',
	"git commit -m 'never rm -rf $HOME'",
	'git commit -m "never run rm -rf / on CI"',
	'git add -A && git commit -m "drop the rm -rf / example"',
	"cd docs && grep -rn 'rm -rf ~' . | grep -v draft",
	'grep "rm -rf /" build.log 2>&1',
	'git commit -m "fix #12: never run rm -rf / on CI"',
	// A `cd` and an `rm` that are only text are not a cd-then-delete either.
	'git commit -m "block cd ~ && rm -rf .. (#2323)"',
	"echo 'cd ~; rm -rf ..' >> notes.txt",
	'cd ~/project && git commit -m "never cd ~ && rm -rf .."',
]) {
	test(`execute_bash validator allows quoted rm ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.true(result.valid);
	});
}

// Quoting spares only a quoted argument. A quoted command name, a quoted
// target, a string another shell runs, and a command substitution inside
// double quotes (which runs) are still checked.
for (const command of [
	'"rm" -rf /',
	'sudo "rm" -rf ~',
	'ls; \'rm\' -rf /',
	'rm -rf "/"',
	'bash -c "rm -rf /"',
	"sh -c 'rm -rf ~'",
	'eval "rm -rf $HOME"',
	'echo "$(rm -rf /)"',
	'echo "`rm -rf /`"',
	'git commit -m "wip" && rm -rf ~',
	// Quoted text is masked only when every command on the line treats it as
	// text, and nothing on the line runs or escapes it.
	// Piped or fed to a shell.
	'echo "rm -rf /" | sh',
	'printf "rm -rf /" | bash',
	'$(echo "rm -rf /")',
	'sh<<<"rm -rf /"',
	'bash <<< "rm -rf ~"',
	'source <(echo "rm -rf /")',
	'x="rm -rf /"; $x',
	'echo "rm -rf /" > x.sh && sh x.sh',
	// Shell flags and runners.
	'bash --norc -c "rm -rf /"',
	'bash --login -c "rm -rf /"',
	'sh -o posix -c "rm -rf /"',
	'bash +e -c "rm -rf /"',
	'su -c "rm -rf /"',
	'script -qc "rm -rf /"',
	'watch "rm -rf /"',
	'tmux new "rm -rf /"',
	'parallel ::: "rm -rf /"',
	'env -S "rm -rf /"',
	"git -c alias.x='!rm -rf /' x",
	'rg --pre "rm -rf /" pattern',
	// A quoted `rm` after a prefix word or keyword.
	'command "rm" -rf /',
	'env "rm" -rf /',
	'exec "rm" -rf /',
	'nohup "rm" -rf /',
	'nice "rm" -rf /',
	'time "rm" -rf /',
	'sudo -u root "rm" -rf /',
	'FOO=1 "rm" -rf /',
	'! "rm" -rf /',
	'{ "rm" -rf /; }',
	'if true; then "rm" -rf /; fi',
	'for i in 1; do "rm" -rf /; done',
	// Escapes the quote matcher does not follow.
	'echo \\"x\\"; rm -rf /; echo \\"y\\"',
	"echo $'a\\'b'; rm -rf /; echo 'c'",
	// A quote inside a comment opens nothing for the shell, so it must not
	// open a span that hides the next line.
	'echo # "\nrm -rf /\necho "x"',
	"git commit -m x # '\nrm -rf /\n# '",
	'grep x f # "\nrm -rf "$HOME"\ngrep "y" f',
	'echo x # "\nrm -rf ~\necho "y"',
	// Nor does one in a heredoc body.
	'cat <<EOF\n"\nEOF\nrm -rf /\necho "x"',
	// A quoted string may span lines, as it does in the shell; reading spans
	// line by line would pair the wrong quotes here.
	'echo "a\nb" ; rm -rf / ; echo "c"',
]) {
	test(`execute_bash validator still blocks quoted rm ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.false(result.valid);
	});
}

// Raw-disk writes destroy the disk whether they arrive through a redirect or a
// `dd of=`, with or without `if=`, directly or behind a pipe. Recursive chmod
// of `/` or `~` is just as destructive whatever the flag order or mode.
for (const command of [
	'echo hi | dd of=/dev/sda',
	'dd of=/dev/nvme0n1 if=img',
	'cat x > /dev/nvme0n1',
	'cat x >> /dev/sdb',
	'cat x > /dev/vda',
	'cat x > /dev/hda',
	'cat x > /dev/mmcblk0',
	'dd if=/dev/zero of=/dev/disk2 bs=1m',
	'cat x > /dev/rdisk0',
	'chmod -R 0 /',
	'chmod 000 -R ~',
	'chmod 777 -R /',
	'chmod -R 755 $HOME',
	'chmod -R 644 /*',
	'sudo chmod 0 -R ~/',
]) {
	test(`execute_bash validator blocks raw-device write ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.false(result.valid);
	});
}

// Ordinary redirects to pseudo-devices and ordinary chmod calls stay allowed,
// and quoted text mentioning one of the patterns is still only text.
for (const command of [
	'echo ok > /dev/null',
	'echo ok 2> /dev/null',
	'cat x > /dev/stdout',
	'echo hi | dd of=./out.img',
	'dd if=/dev/zero of=./blank.img bs=1m count=4',
	'dd if=input.bin of=output.bin',
	'dd if=/dev/sda of=./disk-backup.img',
	'chmod -R 755 ./src',
	'chmod -R 755 /tmp/build',
	'chmod 644 notes.txt',
	'chmod +x ~/bin/tool',
	'ls /dev/sda',
	'echo "cat x > /dev/nvme0n1"',
	'grep "chmod -R 0 /" notes.txt',
	'git commit -m "block dd of=/dev/sda"',
]) {
	test(`execute_bash validator allows ${JSON.stringify(command)}`, async t => {
		const result = await executeBashTool.validator!({command});
		t.true(result.valid);
	});
}

// ============================================================================
// Tests for execute_bash Tool Handler - Failure Capsules
// ============================================================================

const JEST_FAILURE = `FAIL jest/auth.test.js
  ● refreshSession › retries once on 401

    expect(received).toBe(expected) // Object.is equality

    Expected: 2
    Received: 1

      at Object.toBe (jest/auth.test.js:7:35)
`;

/**
 * A stand-in `jest` in a temp dir: run normally it prints a long log with the
 * failure in the middle and exits 1; run with `-t` it prints just the failure.
 * Every call appends its arguments to calls.log.
 */
function createFakeJestProject(): string {
	const dir = mkdtempSync(join(tmpdir(), 'nanocoder-capsule-e2e-'));
	const passLines = Array.from(
		{length: 60},
		(_, index) => `PASS jest/math-${index}.test.js`,
	).join('\n');
	writeFileSync(
		join(dir, 'jest'),
		`#!/bin/sh
echo "$*" >> calls.log
for arg in "$@"; do
	if [ "$arg" = "-t" ]; then
		cat >&2 <<'EOF'
${JEST_FAILURE}
Tests:       1 failed, 60 skipped, 61 total
EOF
		exit 1
	fi
done
cat >&2 <<'EOF'
${passLines}
${JEST_FAILURE}
${passLines}

Tests:       1 failed, 120 passed, 121 total
EOF
exit 1
`,
	);
	chmodSync(join(dir, 'jest'), 0o755);
	return dir;
}

test.serial(
	'execute_bash turns a long failing test run into a capsule and confirms it with a narrow re-run',
	async t => {
		const dir = createFakeJestProject();
		setSessionCwd(dir);
		try {
			const result = await executeBashTool.tool.execute!(
				{command: './jest jest/'},
				{toolCallId: 'test', messages: []},
			);

			t.true(result.isError);
			t.true(result.llmContent.startsWith('EXIT_CODE: 1\nFAILURE CAPSULE (jest): 1 failing.'));
			t.true(
				result.llmContent.includes(
					"Reproduce: ./jest jest/ jest/auth.test.js -t 'refreshSession retries once on 401'",
				),
			);
			t.true(
				result.llmContent.includes('Re-ran it on its own: still fails (exit 1).'),
			);
			t.true(result.llmContent.includes('Received: 1'));
			t.false(result.llmContent.includes('PASS jest/math-'));
			t.deepEqual(
				readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n'),
				['jest/', 'jest/ jest/auth.test.js -t refreshSession retries once on 401'],
			);
		} finally {
			resetSessionCwd();
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'execute_bash failure capsule keeps the assertion the head-and-tail cut used to drop',
	async t => {
		const dir = createFakeJestProject();
		setSessionCwd(dir);
		try {
			const {promise} = executeBashCommand('./jest jest/');
			const state = await promise;

			t.false(formatBashResultForLLM(state).includes('Received: 1'));
			t.true((await distillBashResultForLLM(state)).includes('Received: 1'));
		} finally {
			resetSessionCwd();
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

test('execute_bash keeps the head-and-tail cut for long failures it does not recognise', async t => {
	const result = await runBash(
		'seq 1 100 | while read i; do echo "build step $i produced a long line of output"; done; exit 2',
	);

	t.true(result.includes('[Output truncated'));
	t.false(result.includes('FAILURE CAPSULE'));
});

test('execute_bash leaves short failing output untouched', async t => {
	const result = await runBash(
		`printf '%s\\n' 'FAIL jest/a.test.js' '  ● a › b' '' '    Expected: 1' >&2; exit 1`,
	);

	t.false(result.includes('FAILURE CAPSULE'));
	t.true(result.includes('Expected: 1'));
});

test('the delete guard follows a cd inside a subshell or group', async t => {
	const valid = async (command: string) =>
		(await executeBashTool.validator!({command})).valid;

	for (const command of [
		'(cd ~ && rm -rf ..)',
		'{ cd ~; rm -rf ..; }',
		'(cd ~; (cd x; ls); rm -rf *)',
	]) {
		t.false(await valid(command), command);
	}
	// The cd ends with its subshell.
	t.true(await valid('(cd ~ && ls); rm -rf ..'));
});

test('the guard allows commands that only mention a destructive one', async t => {
	const valid = async (command: string) =>
		(await executeBashTool.validator!({command})).valid;

	for (const command of [
		'man mkfs',
		'which mkfs',
		'grep -rn mkfs src',
		'ls src/mkfs.ts',
		'rm -rf dist # clean /',
		'git log --grep="rm -rf /"',
		'gh pr create --title "Block rm -rf /" --body "x"',
		"grep -rn 'rm -rf /' docs | wc -l",
	]) {
		t.true(await valid(command), command);
	}
	for (const command of [
		'which mkfs && sudo mkfs /dev/sda',
		'ls | xargs mkfs',
		'cat $(mkfs /dev/sda)',
		'echo mkfs /dev/sda | sh',
		'man -P "rm -rf /" ls',
		'git push --exec="rm -rf /" .',
		'rm -rf "a #" /',
		'rm -rf dist # x\nrm -rf /',
		'dd if=x of="/dev/sda"',
		'cat x | tee /dev/sda',
	]) {
		t.false(await valid(command), command);
	}
});
