import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test, {type ExecutionContext} from 'ava';
import {buildToolEntry} from '@/custom-tools/build-tool';
import {
	applyParameterDefaults,
	buildHandler,
	expandVars,
	mergeEnv,
	pickShell,
	resolveCwd,
	runScript,
} from './handler';
import type {CustomToolMetadata} from '@/types/custom-tools';

console.log('\ncustom-tools/handler.spec.ts');

// These cases exercise POSIX syntax and paths. They must not accidentally
// select cmd.exe on Windows; the focused cmd.exe case below covers that path.
const shellCase = process.platform === 'win32' ? test.skip : test;

let testDir: string;
let prevLcAll: string | undefined;
let prevLang: string | undefined;

test.before(() => {
	testDir = join(tmpdir(), `nanocoder-custom-tools-handler-${Date.now()}`);
	mkdirSync(testDir, {recursive: true});
	// CI images often advertise a locale (e.g. en-US.UTF-8) that isn't actually
	// installed, so bash prints a setlocale warning to stderr on every invocation
	// and pollutes assertions on exact output. Force a known-present locale.
	prevLcAll = process.env.LC_ALL;
	prevLang = process.env.LANG;
	process.env.LC_ALL = 'C';
	process.env.LANG = 'C';
});

test.after.always(() => {
	if (testDir) rmSync(testDir, {recursive: true, force: true});
	if (prevLcAll === undefined) delete process.env.LC_ALL;
	else process.env.LC_ALL = prevLcAll;
	if (prevLang === undefined) delete process.env.LANG;
	else process.env.LANG = prevLang;
});

function meta(extra: Partial<CustomToolMetadata> = {}): CustomToolMetadata {
	return {
		name: 't',
		description: 't',
		parameters: {},
		approval: 'never',
		readOnly: true,
		timeoutMs: 5_000,
		// Use the public configuration value rather than an implementation path.
		// POSIX-only handler execution assertions are gated below on Windows.
		shell: 'sh',
		...extra,
	};
}

/** String parameters with these names; only declared names are substituted. */
function stringParams(
	...names: string[]
): CustomToolMetadata['parameters'] {
	return Object.fromEntries(names.map(name => [name, {type: 'string'}]));
}

const withParams = (...names: string[]) =>
	meta({parameters: stringParams(...names)});

test('applyParameterDefaults fills omitted args and keeps provided ones', t => {
	const m = meta({
		parameters: {
			selector: {type: 'string', default: 'app=api'},
			limit: {type: 'number', default: 10},
			name: {type: 'string'},
		},
	});
	t.deepEqual(applyParameterDefaults(m, {limit: 3}), {
		selector: 'app=api',
		limit: 3,
	});
});

test('expandVars replaces $VAR and ${VAR}', t => {
	const prev = process.env.NCT_FOO;
	process.env.NCT_FOO = 'bar';
	t.is(expandVars('$NCT_FOO/x'), 'bar/x');
	t.is(expandVars('${NCT_FOO}-y'), 'bar-y');
	t.is(expandVars('${NCT_MISSING:-fallback}'), 'fallback');
	t.is(expandVars('${NCT_MISSING}'), '');
	if (prev === undefined) delete process.env.NCT_FOO;
	else process.env.NCT_FOO = prev;
});

test('expandVars uses the default when the var is set but empty', t => {
	process.env.NCT_EMPTY = '';
	t.is(expandVars('${NCT_EMPTY:-fallback}'), 'fallback');
	t.is(expandVars('[${NCT_EMPTY}]'), '[]');
	t.is(expandVars('[$NCT_EMPTY]'), '[]');
	delete process.env.NCT_EMPTY;
});

// Prove runScript forwards shellArgs, not a hardcoded -c. A POSIX script
// named cmd.exe is enough: isWindowsCmd keys off the basename.
const spawnArgTest = process.platform === 'win32' ? test.skip : test;
spawnArgTest('runScript passes shellArgs argv into spawn', async t => {
	const bin = join(testDir, 'cmd.exe');
	writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
	chmodSync(bin, 0o755);
	const result = await runScript('echo hi', {
		cwd: testDir,
		env: process.env,
		shell: bin,
		timeoutMs: 5_000,
	});
	t.is(
		result,
		'EXIT_CODE: 0\n/d\n/v:on\n/s\n/c\n""%SystemRoot%\\System32\\chcp.com" 65001 >nul 2>&1 & "%ComSpec%" /d /v:off /s /c !NC_CMD_SCRIPT!"',
	);
});

const cmdExecutionTest = process.platform === 'win32' ? test : test.skip;
/* c8 ignore start -- the callback runs in the dedicated Windows workflow */
cmdExecutionTest('buildHandler preserves quoted cmd.exe arguments', async t => {
	const probe = join(testDir, 'print-argv.mjs');
	writeFileSync(
		probe,
		'console.log(JSON.stringify(process.argv.slice(2)));\n',
	);
	const handler = buildHandler(
		// An omitted shell resolves to cmd.exe on Windows through pickShell.
		meta({
			shell: undefined,
			parameters: stringParams('node', 'probe', 'value'),
		}),
		'{{ node }} {{ probe }} {{ value }}',
		testDir,
	);
	const value = 'a b&c|d<e>f^g"h!i';
	const result = await handler({node: 'node', probe, value});
	t.is(result, `EXIT_CODE: 0\n${JSON.stringify([value])}`);
});

cmdExecutionTest('buildHandler keeps backslashes before a cmd.exe quote (#2689)', async t => {
	const probe = join(testDir, 'print-argv.mjs');
	writeFileSync(
		probe,
		'console.log(JSON.stringify(process.argv.slice(2)));\n',
	);
	const handler = buildHandler(
		meta({
			shell: undefined,
			parameters: stringParams('node', 'probe', 'value', 'next'),
		}),
		'{{ node }} {{ probe }} {{ value }} {{ next }}',
		testDir,
	);
	for (const value of ['C:\\dir\\', 'C:\\dir\\\\', 'a\\"b', '\\\\server\\share']) {
		const result = await handler({node: 'node', probe, value, next: 'after'});
		t.is(result, `EXIT_CODE: 0\n${JSON.stringify([value, 'after'])}`);
	}
});

cmdExecutionTest('runScript keeps non-ASCII cmd.exe output', async t => {
	const result = await runScript('echo héllo wörld 你好', {
		cwd: testDir,
		env: process.env,
		shell: process.env.ComSpec || 'cmd.exe',
		timeoutMs: 10_000,
	});
	t.is(result, 'EXIT_CODE: 0\nhéllo wörld 你好');
});
/* c8 ignore stop */

test('mergeEnv overlays configured vars onto process.env', t => {
	const env = mergeEnv({CUSTOM_VAR: 'value'});
	t.is(env.CUSTOM_VAR, 'value');
	// Windows exposes its inherited search path as `Path`; POSIX uses `PATH`.
	// The merge must preserve whichever spelling the host supplied.
	t.truthy(env.PATH ?? env.Path);
});

test('resolveCwd handles missing paths by falling back to projectRoot', t => {
	const projectRoot = '/tmp';
	t.is(resolveCwd('/definitely/not/a/path/abc123', projectRoot), projectRoot);
	t.is(resolveCwd(undefined, projectRoot), projectRoot);
});

// Creating a directory symlink on Windows needs elevated privileges or
// developer mode, so the symlink cases can't run there. CI is Linux-only; this
// keeps the suite green for Windows contributors running it locally.
const symlinkTest = process.platform === 'win32' ? test.skip : test;

let tempCounter = 0;

// Each case needs its own throwaway tree. Returns a unique dir under tmpdir
// registered for teardown; `label` only exists to make a stray leftover
// directory traceable to the test that made it.
function tempDir(t: ExecutionContext, label: string): string {
	const dir = join(
		tmpdir(),
		`nanocoder-custom-tools-${label}-${Date.now()}-${tempCounter++}`,
	);
	mkdirSync(dir, {recursive: true});
	t.teardown(() => rmSync(dir, {recursive: true, force: true}));
	return dir;
}

const ESCAPES = /escapes the project directory/;

test('resolveCwd keeps an in-project relative directory', t => {
	const root = tempDir(t, 'cwd-in');
	mkdirSync(join(root, 'scripts'), {recursive: true});
	t.is(resolveCwd('./scripts', root), resolve(root, 'scripts'));
});

test('resolveCwd keeps the project root itself', t => {
	const root = tempDir(t, 'cwd-dot');
	t.is(resolveCwd('.', root), root);
});

symlinkTest('resolveCwd throws when cwd is a symlink out of the project', t => {
	const root = tempDir(t, 'cwd-link');
	const outside = tempDir(t, 'cwd-out');
	symlinkSync(outside, join(root, 'scripts'));
	t.throws(() => resolveCwd('./scripts', root), {message: ESCAPES});
});

symlinkTest(
	'resolveCwd throws when a parent segment of cwd is a symlink out of the project',
	t => {
		const root = tempDir(t, 'cwd-deep-link');
		const outside = tempDir(t, 'cwd-deep-out');
		mkdirSync(join(outside, 'scripts'), {recursive: true});
		mkdirSync(join(root, 'nested'), {recursive: true});
		symlinkSync(outside, join(root, 'nested', 'link'));
		t.throws(() => resolveCwd('./nested/link/scripts', root), {
			message: ESCAPES,
		});
	},
);

test('resolveCwd throws for an absolute path outside the project', t => {
	const root = tempDir(t, 'cwd-root');
	const outside = tempDir(t, 'cwd-abs');
	t.throws(() => resolveCwd(outside, root), {message: ESCAPES});
});

test('resolveCwd throws for a ../ traversal out of the project', t => {
	const root = tempDir(t, 'cwd-traversal');
	mkdirSync(join(root, 'scripts'), {recursive: true});
	t.throws(() => resolveCwd('../', root), {message: ESCAPES});
});

test('resolveCwd throws for a sibling directory sharing the root prefix', t => {
	// `/proj-evil` must not pass containment for project `/proj`: the guard is
	// the trailing separator in the prefix comparison.
	const root = tempDir(t, 'cwd-sibling');
	const sibling = `${root}-evil`;
	mkdirSync(sibling, {recursive: true});
	t.teardown(() => rmSync(sibling, {recursive: true, force: true}));
	t.throws(() => resolveCwd(sibling, root), {message: ESCAPES});
});

test('resolveCwd throws for ${HOME} outside the project', t => {
	const root = tempDir(t, 'cwd-home-root');
	const fakeHome = tempDir(t, 'home');
	const prev = process.env.HOME;
	t.teardown(() => {
		if (prev === undefined) delete process.env.HOME;
		else process.env.HOME = prev;
	});
	process.env.HOME = fakeHome;
	t.throws(() => resolveCwd('${HOME}', root), {message: ESCAPES});
});

shellCase('runScript: captures stdout', async t => {
	const result = await runScript(`echo 'hello world'`, {
		cwd: testDir,
		env: process.env,
		shell: '/bin/sh',
		timeoutMs: 5_000,
	});
	t.is(result, 'EXIT_CODE: 0\nhello world');
});

shellCase('runScript: non-zero exit returns output with EXIT_CODE prefix', async t => {
	const result = await runScript(`echo oops >&2; exit 3`, {
		cwd: testDir,
		env: process.env,
		shell: '/bin/sh',
		timeoutMs: 5_000,
	});
	// Non-zero exits are normal for many CLIs (audit, grep --quiet, git diff
	// --exit-code, test runners) and should not be surfaced as tool failures.
	t.regex(result, /^EXIT_CODE: 3\nSTDERR:\noops\nSTDOUT:\n$/);
});

shellCase('runScript: audit-style non-zero exit with stdout output', async t => {
	// Mirrors `pnpm audit`: vulnerabilities go to stdout, exit code 1.
	const result = await runScript(
		`printf 'vulnerability table here\\n'; exit 1`,
		{
			cwd: testDir,
			env: process.env,
			shell: '/bin/sh',
			timeoutMs: 5_000,
		},
	);
	t.is(result, 'EXIT_CODE: 1\nvulnerability table here');
});

shellCase('runScript: zero exit returns stdout with EXIT_CODE prefix', async t => {
	const result = await runScript(`echo hello`, {
		cwd: testDir,
		env: process.env,
		shell: '/bin/sh',
		timeoutMs: 5_000,
	});
	// Matches execute_bash: EXIT_CODE: 0 is always included so the LLM can
	// reason about success uniformly across tools.
	t.is(result, 'EXIT_CODE: 0\nhello');
});

shellCase('runScript: a script killed by a signal does not report exit code 0', async t => {
	const run = (script: string) =>
		runScript(script, {
			cwd: testDir,
			env: process.env,
			shell: '/bin/sh',
			timeoutMs: 5_000,
		});

	// The shell itself dies here, as it does when it execs its only command
	// and that command crashes or is OOM-killed: Node reports a signal and no
	// exit code.
	t.is(await run('echo partial; kill -9 $$'), 'EXIT_CODE: 137\npartial');
	t.is(await run('kill -15 $$'), 'EXIT_CODE: 143\n');
});

shellCase('runScript: timeout kills long-running script', async t => {
	await t.throwsAsync(
		runScript(`sleep 5`, {
			cwd: testDir,
			env: process.env,
			shell: '/bin/sh',
			timeoutMs: 100,
		}),
		{message: /timed out/},
	);
});

// The streaming cap's notice; the later 2000-character cut has its own marker
// ('... [Output truncated: N characters total; ...'), so match the stream
// wording specifically.
const STDOUT_NOTICE =
	/\.\.\. \[Output truncated: \d+ bytes omitted of \d+ total to prevent memory exhaustion\]/;
const STDERR_NOTICE =
	/\.\.\. \[Stderr truncated: \d+ bytes omitted of \d+ total to prevent memory exhaustion\]/;

shellCase(
	'runScript: output past BASH_MAX_OUTPUT_BYTES keeps the ending the head-only cap dropped',
	async t => {
		// Emits well over BASH_MAX_OUTPUT_BYTES (37 bytes * 250_000 lines ≈ 9 MB),
		// so the streaming cap trips. The cap used to stop at the cut and drop
		// everything after it, which is where build and test summaries live
		// (#2237).
		const result = await runScript(
			`yes '0123456789abcdefghijklmnopqrstuvwxyz' | head -n 250000; printf 'SUMMARY: 1 failed\\n'`,
			{
				cwd: testDir,
				env: process.env,
				shell: '/bin/sh',
				timeoutMs: 30_000,
			},
		);

		t.true(
			result.includes('SUMMARY: 1 failed'),
			'the ending of a capped stream must survive the final cut',
		);
		t.true(result.length <= 2100, `result is trimmed (${result.length} chars)`);
		t.regex(
			result,
			/Output truncated: \d+ bytes total across stdout and stderr \(\d+ omitted by the collection cap\)/,
			'the final cut reports the true stream size the inline notice loses',
		);
	},
);

shellCase(
	'runScript: timeout settles promptly and, on Unix, reaps descendant processes',
	async t => {
		const pidFile = join(testDir, `orphan-${Date.now()}.pid`).replaceAll(
			'\\',
			'/',
		);
		// Shell backgrounds a long-lived child that inherits the stdout pipe,
		// then blocks. On the old behavior, killing only the shell leaves the
		// child holding the pipe open, so `close` never fires and the promise
		// never settles — the call hangs well past the timeout.
		const script = `sleep 60 & echo $! > '${pidFile}'; sleep 30`;
		let grandchildPid: number | undefined;

		const result = await Promise.race([
			runScript(script, {
				cwd: testDir,
				env: process.env,
				shell: '/bin/sh',
				timeoutMs: 500,
			}).then(value => ({value}), (error: Error) => ({error})),
			(async () => {
				for (let i = 0; i < 20 && !existsSync(pidFile); i++) {
					await new Promise(resolve => setTimeout(resolve, 25));
				}
				const raw = existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : '';
				const match = raw.match(/\d+/);
				if (match) grandchildPid = Number(match[0]);
				return new Promise<{hang: true}>(resolve =>
					setTimeout(() => resolve({hang: true}), 3_000),
				);
			})(),
		]);

		if ('hang' in result) {
			t.fail('tool call must settle after the timeout instead of hanging');
			return;
		}
		t.true('error' in result, 'timed-out tool call must reject');
		t.regex((result as {error: Error}).error.message, /timed out/);

		// Windows has no process-group signal here, so descendant-reaping can
		// only be asserted on Unix (CI is Linux; the settle assertion above runs
		// everywhere).
		if (process.platform === 'win32') return;

		// Give the OS a moment to reap the group (mirrors bash-executor.spec.ts).
		await new Promise(resolve => setTimeout(resolve, 300));

		if (grandchildPid !== undefined) {
			t.throws(
				() => process.kill(grandchildPid, 0),
				undefined,
				'background child must be reaped by the process-group kill',
			);
		}
	},
);

shellCase(
	'runScript: caps an stderr-only flood and keeps its ending',
	async t => {
		const result = await runScript(
			`yes '0123456789abcdefghijklmnopqrstuvwxyz' | head -n 250000 >&2; printf 'STDERR-SUMMARY: 1 failed\\n' >&2`,
			{
				cwd: testDir,
				env: process.env,
				shell: '/bin/sh',
				timeoutMs: 30_000,
			},
		);

		t.true(
			result.includes('STDERR-SUMMARY: 1 failed'),
			'the ending of a capped stderr stream must survive the final cut',
		);
		t.notRegex(
			result,
			STDOUT_NOTICE,
			'the stdout notice must not appear when stdout was not capped',
		);
		t.regex(
			result,
			/^EXIT_CODE: 0\nSTDERR:/,
			'the stderr section must be labelled',
		);
	},
);

shellCase(
	'runScript: a capped stdout keeps its ending and leaves stderr whole',
	async t => {
		const result = await runScript(
			`echo 'small stderr line' >&2; yes '0123456789abcdefghijklmnopqrstuvwxyz' | head -n 250000; printf 'STDOUT-SUMMARY: done\\n'`,
			{
				cwd: testDir,
				env: process.env,
				shell: '/bin/sh',
				timeoutMs: 30_000,
			},
		);

		t.true(
			result.includes('STDOUT-SUMMARY: done'),
			'the ending of a capped stdout stream must survive the final cut',
		);
		t.notRegex(
			result,
			STDERR_NOTICE,
			'the stderr notice must not appear when stderr fits the budget',
		);
		t.regex(
			result,
			/small stderr line/,
			'stderr sent before the flood must be preserved uncapped',
		);
	},
);

shellCase(
	'runScript: a stdout flood does not swallow stderr written after it',
	async t => {
		// Regression: with a single shared byte budget, stdout exhausting it
		// first made the stderr listener a no-op — the line explaining why the
		// tool failed was dropped with no notice that anything was missing.
		// Per-stream budgets keep stderr intact and independently capped.
		const result = await runScript(
			`yes '0123456789abcdefghijklmnopqrstuvwxyz' | head -n 250000; echo 'CRITICAL_ERROR_LINE' >&2`,
			{
				cwd: testDir,
				env: process.env,
				shell: '/bin/sh',
				timeoutMs: 30_000,
			},
		);

		t.regex(
			result,
			/CRITICAL_ERROR_LINE/,
			'stderr written after a stdout flood must survive',
		);
		t.notRegex(
			result,
			STDERR_NOTICE,
			'stderr fit its own budget, so it must not be marked truncated',
		);
	},
);

shellCase(
	'runScript: partial output is discarded when the tool times out instead of resolving half a result',
	async t => {
		await t.throwsAsync(
			runScript(`echo 'started before timeout' ; sleep 30`, {
				cwd: testDir,
				env: process.env,
				shell: '/bin/sh',
				timeoutMs: 250,
			}),
			{message: /timed out/},
		);
	},
);

// A script that traps SIGTERM must still be force-killed. Guarding the
// escalation on `child.killed` never fired (Node sets that flag the moment
// SIGTERM is delivered), so the force-kill never ran. The redirect keeps
// this case about escalation alone - pipe drain is pinned separately below.
shellCase(
	'runScript: escalates to SIGKILL when the script ignores SIGTERM',
	async t => {
		const started = Date.now();
		await t.throwsAsync(
			runScript(`trap '' TERM; sleep 5 >/dev/null 2>&1`, {
				cwd: testDir,
				env: process.env,
				shell: '/bin/sh',
				timeoutMs: 100,
			}),
			{message: /timed out/},
		);
		// SIGTERM at 100ms + a 1s grace window. Without escalation this only
		// settles once `sleep 5` finishes.
		t.true(Date.now() - started < 3_000);
	},
);

// The timeout must settle even when a grandchild outlives the shell. The
// backgrounded `sleep` inherits stdout/stderr and holds those pipes open, so
// neither 'close' nor (with a trapped SIGTERM) 'exit' is prompt; settling
// inside the timeout handler itself is what keeps this bounded. `& wait`
// rather than a bare `sleep` because shells exec-optimise a trailing command,
// which would leave no grandchild to hold the pipes at all.
shellCase(
	'runScript: timeout settles without waiting on an orphaned grandchild',
	async t => {
		const started = Date.now();
		await t.throwsAsync(
			runScript(`trap '' TERM; sleep 5 & wait`, {
				cwd: testDir,
				env: process.env,
				shell: '/bin/sh',
				timeoutMs: 100,
			}),
			{message: /timed out/},
		);
		// Without this the promise waits out the full `sleep 5`.
		t.true(Date.now() - started < 3_000);
	},
);

shellCase('buildHandler renders body and executes', async t => {
	const handler = buildHandler(withParams('name'), `echo {{ name }}`, testDir);
	const result = await handler({name: 'world'});
	t.is(result, 'EXIT_CODE: 0\nworld');
});

// The validator doesn't strip extra keys, so a model can send a value for a
// name the tool never declared. It must not fill a placeholder: an undeclared
// one in a comment would otherwise turn a newline in the value into a command.
shellCase('buildHandler ignores arguments for undeclared placeholders', async t => {
	const marker = join(testDir, 'pwned-undeclared');
	const handler = buildHandler(
		withParams('name'),
		`# Use {{ param }} to substitute\necho {{ name }}`,
		testDir,
	);
	const result = await handler({
		name: 'ok',
		param: `x\ntouch ${marker}\n`,
	});
	t.is(result, 'EXIT_CODE: 0\nok');
	t.false(existsSync(marker));
});

shellCase('buildHandler: shell-escape blocks injection', async t => {
	const handler = buildHandler(
		withParams('payload'),
		`echo {{ payload }}`,
		testDir,
	);
	// If quoting were broken, the inner `; ls` would run separately and
	// stdout would not contain the literal payload.
	const result = await handler({payload: `; ls / ; echo done`});
	t.is(result, 'EXIT_CODE: 0\n; ls / ; echo done');
});

// A placeholder the author wrapped in quotes defeats the quoting: inside "…"
// the added single quotes are literal and $(…) in the value runs; inside '…'
// the value ends up unquoted. The handler must refuse to run such a body
// rather than execute the model's value.
for (const body of [
	`echo "{{ q }}"`,
	`echo '{{ q }}'`,
	`echo "prefix $(printf %s "{{ q }}")"`,
]) {
	shellCase(`buildHandler refuses a quoted placeholder: ${body}`, async t => {
		const marker = join(testDir, `pwned-${body.length}`);
		const handler = buildHandler(withParams('q'), body, testDir);
		await t.throwsAsync(
			handler({q: `$(touch ${marker})' ; touch ${marker} ; '`}),
			{message: /unsafe/},
		);
		t.false(existsSync(marker), 'the model-controlled value must not run');
	});
}

shellCase('buildHandler honors env merging', async t => {
	const handler = buildHandler(
		meta({env: {NCT_CUSTOM_HANDLER_TEST: 'hello-env'}}),
		`echo "$NCT_CUSTOM_HANDLER_TEST"`,
		testDir,
	);
	const result = await handler({});
	t.is(result, 'EXIT_CODE: 0\nhello-env');
});

// Cancellation. The scripts below are spelled for the platform's default
// shell, so the settle assertions run on every OS; the "child is gone" check
// needs the shell's own pid and only runs where the script can report it.
// The sleeping shells run in the system temp directory, not testDir: on
// Windows the forced kill is asynchronous, and a process whose cwd is testDir
// would make the after.always cleanup fail with EPERM.
const sleepScript = (seconds: number) =>
	process.platform === 'win32'
		? `ping -n ${seconds + 1} 127.0.0.1 > nul`
		: `sleep ${seconds}`;

test('runScript: an abort during the run stops the script and settles at once', async t => {
	const pidFile = join(testDir, `abort-${Date.now()}.pid`).replaceAll(
		'\\',
		'/',
	);
	const script =
		process.platform === 'win32'
			? sleepScript(30)
			: `echo $$ > '${pidFile}'; ${sleepScript(30)}`;
	const controller = new AbortController();
	const started = Date.now();
	const run = runScript(script, {
		cwd: tmpdir(),
		env: process.env,
		shell: pickShell(undefined),
		timeoutMs: 60_000,
		abortSignal: controller.signal,
	});
	setTimeout(() => controller.abort(), 300);

	await t.throwsAsync(run, {message: /cancelled/});
	t.true(
		Date.now() - started < 5_000,
		'a cancelled call must not wait for the script to finish',
	);

	if (process.platform === 'win32') return;
	// Give the OS a moment to reap the group (mirrors the timeout case).
	await new Promise(resolve => setTimeout(resolve, 300));
	const raw = existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : '';
	const match = raw.match(/\d+/);
	t.truthy(match, 'the script must have started and written its pid');
	if (match) {
		t.throws(
			() => process.kill(Number(match[0]), 0),
			undefined,
			'the shell must be gone after the abort',
		);
	}
});

test('runScript: an already aborted signal rejects without spawning', async t => {
	const marker = join(testDir, `never-${Date.now()}.txt`).replaceAll(
		'\\',
		'/',
	);
	const script =
		process.platform === 'win32'
			? `echo ran > "${marker}"`
			: `echo ran > '${marker}'`;
	const controller = new AbortController();
	controller.abort();

	await t.throwsAsync(
		runScript(script, {
			cwd: tmpdir(),
			env: process.env,
			shell: pickShell(undefined),
			timeoutMs: 5_000,
			abortSignal: controller.signal,
		}),
		{message: /cancelled/},
	);
	// A spawned shell would have written the marker within this window.
	await new Promise(resolve => setTimeout(resolve, 500));
	t.false(existsSync(marker), 'the script must never have run');
});

test('a built tool entry forwards the call options to the script', async t => {
	const entry = buildToolEntry(
		{
			metadata: meta({shell: undefined, timeoutMs: 60_000}),
			body: sleepScript(30),
			filePath: join(testDir, 't.md'),
			source: 'project',
		},
		tmpdir(),
	);
	const controller = new AbortController();
	const started = Date.now();
	const run = entry.handler({}, {abortSignal: controller.signal});
	setTimeout(() => controller.abort(), 300);

	await t.throwsAsync(run, {message: /cancelled/});
	t.true(Date.now() - started < 5_000);
});
