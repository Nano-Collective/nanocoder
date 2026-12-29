import test, {type ExecutionContext} from 'ava';
import {type ChildProcess, execFileSync, spawn} from 'node:child_process';
import {mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {
	BASH_BACKGROUND_MAX_RETAINED_JOBS,
	BASH_JOB_PEEK_OUTPUT_LIMIT,
} from '@/constants';
import {
	BashExecutor,
	setOrphanOpsForTests,
	setWindowsOrphansForTests,
} from './bash-executor';
import {resetSessionCwd, setSessionCwd} from './session-cwd';

console.log(`\nbash-executor.spec.ts`);

// Track executors for cleanup
const executorsToCleanup: BashExecutor[] = [];

// Helper to create a fresh executor for each test
function createExecutor(): BashExecutor {
	const executor = new BashExecutor();
	executorsToCleanup.push(executor);
	return executor;
}

function isLiveProcess(pid: number): boolean {
	try {
		process.kill(pid, 0);
		if (process.platform === 'linux') {
			const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
			const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
			return state !== 'Z';
		}
		return true;
	} catch {
		return false;
	}
}

// Clean up after each test to prevent event listeners from keeping Node alive
test.afterEach(() => {
	for (const executor of executorsToCleanup) {
		// Cancel any active executions
		for (const id of executor.getActiveExecutionIds()) {
			executor.cancel(id);
		}
		// Remove all event listeners to allow Node to exit
		executor.removeAllListeners();
	}
	executorsToCleanup.length = 0;
});

// Basic execution tests
test('execute - returns executionId and promise', async t => {
	const executor = createExecutor();
	const { executionId, promise } = executor.execute('echo hello');

	t.is(typeof executionId, 'string');
	t.true(executionId.length > 0);
	t.true(promise instanceof Promise);

	// Clean up - wait for process to terminate
	executor.cancel(executionId);
	await promise;
});

test('execute - generates unique execution IDs', async t => {
	const executor = createExecutor();
	const result1 = executor.execute('echo 1');
	const result2 = executor.execute('echo 2');

	t.not(result1.executionId, result2.executionId);

	// Clean up - wait for processes to terminate
	executor.cancel(result1.executionId);
	executor.cancel(result2.executionId);
	await Promise.all([result1.promise, result2.promise]);
});

test('execute - captures stdout output', async t => {
	const executor = createExecutor();
	const { promise } = executor.execute('echo "test output"');
	const result = await promise;

	t.true(result.fullOutput.includes('test output'));
	t.is(result.exitCode, 0);
	t.true(result.isComplete);
	t.is(result.error, null);
});

test('execute - captures stderr output', async t => {
	const executor = createExecutor();
	const { promise } = executor.execute('echo "error message" >&2');
	const result = await promise;

	t.true(result.stderr.includes('error message'));
	t.is(result.exitCode, 0);
	t.true(result.isComplete);
});

test('execute - captures exit code for successful command', async t => {
	const executor = createExecutor();
	const { promise } = executor.execute('exit 0');
	const result = await promise;

	t.is(result.exitCode, 0);
	t.true(result.isComplete);
});

test('execute - captures exit code for failed command', async t => {
	const executor = createExecutor();
	const { promise } = executor.execute('exit 42');
	const result = await promise;

	t.is(result.exitCode, 42);
	t.true(result.isComplete);
});

test('execute - stores command in result state', async t => {
	const executor = createExecutor();
	const command = 'echo "my command"';
	const { promise } = executor.execute(command);
	const result = await promise;

	t.is(result.command, command);
});

test('execute - creates output preview from last 150 chars', async t => {
	const executor = createExecutor();
	// Generate output longer than 150 chars using a portable command
	const { promise } = executor.execute('seq 200 | xargs -I {} printf "-"');
	const result = await promise;

	t.true(result.fullOutput.length >= 150);
	t.is(result.outputPreview.length, 150);
	t.is(result.outputPreview, result.fullOutput.slice(-150));
});

// Event emission tests
test('execute - emits start event', async t => {
	const executor = createExecutor();
	let startEventReceived = false;
	let startState: unknown = null;

	executor.on('start', state => {
		startEventReceived = true;
		startState = state;
	});

	const { executionId, promise } = executor.execute('echo test');

	// Start event should be emitted synchronously
	t.true(startEventReceived);
	t.truthy(startState);
	t.is((startState as { executionId: string }).executionId, executionId);

	await promise;
});

test('execute - emits complete event when done', async t => {
	const executor = createExecutor();
	let completeEventReceived = false;
	let completeState: unknown = null;

	executor.on('complete', state => {
		completeEventReceived = true;
		completeState = state;
	});

	const { executionId, promise } = executor.execute('echo test');
	await promise;

	t.true(completeEventReceived);
	t.truthy(completeState);
	t.is((completeState as { executionId: string }).executionId, executionId);
	t.true((completeState as { isComplete: boolean }).isComplete);
});

// Cancel tests
test('cancel - returns true for active execution', async t => {
	const executor = createExecutor();
	const { executionId, promise } = executor.execute('sleep 10');

	const cancelled = executor.cancel(executionId);

	t.true(cancelled);

	// Wait for the process to fully terminate
	await promise;
});

test('cancel - returns false for unknown execution ID', t => {
	const executor = createExecutor();

	const cancelled = executor.cancel('non-existent-id');

	t.false(cancelled);
});

test('cancel - resolves the promise with cancelled state', async t => {
	const executor = createExecutor();
	const { executionId, promise } = executor.execute('sleep 10');

	executor.cancel(executionId);
	const result = await promise;

	t.true(result.isComplete);
	t.is(result.error, 'Cancelled by user');
});

test('cancel - emits complete event with error', async t => {
	const executor = createExecutor();
	let completeState: unknown = null;

	executor.on('complete', state => {
		completeState = state;
	});

	const { executionId, promise } = executor.execute('sleep 10');
	executor.cancel(executionId);
	await promise;

	t.truthy(completeState);
	t.is((completeState as { error: string }).error, 'Cancelled by user');
});

test('cancel - removes execution from active list', async t => {
	const executor = createExecutor();
	const { executionId, promise } = executor.execute('sleep 10');

	t.true(executor.hasActiveExecutions());
	executor.cancel(executionId);
	t.false(executor.hasActiveExecutions());

	// Wait for the process to fully terminate
	await promise;
});

// getState tests
test('getState - returns state for active execution', async t => {
	const executor = createExecutor();
	const { executionId, promise } = executor.execute('sleep 10');

	const state = executor.getState(executionId);

	t.truthy(state);
	t.is(state?.executionId, executionId);
	t.false(state?.isComplete);

	// Clean up - wait for process to terminate
	executor.cancel(executionId);
	await promise;
});

test('getState - returns undefined for unknown execution ID', t => {
	const executor = createExecutor();

	const state = executor.getState('non-existent-id');

	t.is(state, undefined);
});

test('getState - returns copy of state (immutable)', async t => {
	const executor = createExecutor();
	const { executionId, promise } = executor.execute('sleep 10');

	const state1 = executor.getState(executionId);
	const state2 = executor.getState(executionId);

	t.not(state1, state2); // Different object references
	t.deepEqual(state1, state2); // Same content

	// Clean up - wait for process to terminate
	executor.cancel(executionId);
	await promise;
});

// hasActiveExecutions tests
test('hasActiveExecutions - returns false when no executions', t => {
	const executor = createExecutor();

	t.false(executor.hasActiveExecutions());
});

test('hasActiveExecutions - returns true when executions active', async t => {
	const executor = createExecutor();
	const { executionId, promise } = executor.execute('sleep 10');

	t.true(executor.hasActiveExecutions());

	// Clean up - wait for process to terminate
	executor.cancel(executionId);
	await promise;
});

test('hasActiveExecutions - returns false after execution completes', async t => {
	const executor = createExecutor();
	const { promise } = executor.execute('echo fast');

	await promise;

	t.false(executor.hasActiveExecutions());
});

// getActiveExecutionIds tests
test('getActiveExecutionIds - returns empty array when no executions', t => {
	const executor = createExecutor();

	const ids = executor.getActiveExecutionIds();

	t.deepEqual(ids, []);
});

test('getActiveExecutionIds - returns all active execution IDs', async t => {
	const executor = createExecutor();
	const exec1 = executor.execute('sleep 10');
	const exec2 = executor.execute('sleep 10');

	const ids = executor.getActiveExecutionIds();

	t.is(ids.length, 2);
	t.true(ids.includes(exec1.executionId));
	t.true(ids.includes(exec2.executionId));

	// Clean up - wait for processes to terminate
	executor.cancel(exec1.executionId);
	executor.cancel(exec2.executionId);
	await Promise.all([exec1.promise, exec2.promise]);
});

test('getActiveExecutionIds - excludes completed executions', async t => {
	const executor = createExecutor();
	const exec1 = executor.execute('echo fast');
	const exec2 = executor.execute('sleep 10');

	await exec1.promise;

	const ids = executor.getActiveExecutionIds();

	t.is(ids.length, 1);
	t.false(ids.includes(exec1.executionId));
	t.true(ids.includes(exec2.executionId));

	// Clean up - wait for process to terminate
	executor.cancel(exec2.executionId);
	await exec2.promise;
});

// Multiple executions
test('execute - supports multiple concurrent executions', async t => {
	const executor = createExecutor();

	const exec1 = executor.execute('echo first');
	const exec2 = executor.execute('echo second');
	const exec3 = executor.execute('echo third');

	const [result1, result2, result3] = await Promise.all([
		exec1.promise,
		exec2.promise,
		exec3.promise,
	]);

	t.true(result1.fullOutput.includes('first'));
	t.true(result2.fullOutput.includes('second'));
	t.true(result3.fullOutput.includes('third'));
});

// Edge cases
test('execute - handles empty command output', async t => {
	const executor = createExecutor();
	const { promise } = executor.execute('true');
	const result = await promise;

	t.is(result.fullOutput, '');
	t.is(result.exitCode, 0);
});

test('execute - handles command with special characters', async t => {
	const executor = createExecutor();
	const { promise } = executor.execute('echo "hello $USER"');
	const result = await promise;

	t.true(result.fullOutput.length > 0);
	t.is(result.exitCode, 0);
});

test('execute - handles multiline output', async t => {
	const executor = createExecutor();
	const { promise } = executor.execute('echo "line1"; echo "line2"; echo "line3"');
	const result = await promise;

	t.true(result.fullOutput.includes('line1'));
	t.true(result.fullOutput.includes('line2'));
	t.true(result.fullOutput.includes('line3'));
});

// State immutability from complete event
test('complete event - provides immutable state copy', async t => {
	const executor = createExecutor();
	let eventState: unknown = null;

	executor.on('complete', state => {
		eventState = state;
	});

	const { promise } = executor.execute('echo test');
	const promiseResult = await promise;

	// Both should have same content
	t.deepEqual(eventState, promiseResult);

	// But be different objects
	t.not(eventState, promiseResult);
});

test('timeout resolves with the timeout error after timeoutMs', async t => {
	const executor = createExecutor();
	const start = Date.now();

	// Pass a very short timeout
	const { promise } = executor.execute('sleep 10', { timeoutMs: 100 });
	const result = await promise;

	const elapsed = Date.now() - start;

	t.true(result.isComplete, 'Command should be marked complete');
	t.is(
		result.error,
		'Command timed out after 0.1 seconds',
		'Should have the specific timeout error, in the unit timeout_seconds uses',
	);
	t.true(elapsed < 1000, `Command ran ${elapsed}ms — it was successfully killed early by the timeout`);
});

test('signal abort resolves with the cancel error', async t => {
	const executor = createExecutor();
	const controller = new AbortController();
	controller.abort(); // signal already aborted before execute() is called

	const start = Date.now();
	const { promise } = executor.execute('sleep 10', { signal: controller.signal });
	const result = await promise;
	const elapsed = Date.now() - start;

	t.true(
		elapsed < 500,
		`Command aborted immediately (${elapsed}ms) instead of hanging`,
	);
	t.is(result.error, 'Cancelled via AbortSignal', 'Has correct abort error');
	t.true(result.isComplete, 'Command should be marked complete');
});

test('a flood past the cap and the tail window appends the notice exactly once', async t => {
	// Dynamically import the limit so we test against the actual cap
	const { BASH_MAX_OUTPUT_BYTES, BASH_MAX_OUTPUT_TAIL_BYTES } = await import('../constants.js');
	const executor = createExecutor();

	// Past the head cap and the tail window, so the middle really is dropped.
	// `python` keeps the write off the shell's own command line.
	const total = BASH_MAX_OUTPUT_BYTES + BASH_MAX_OUTPUT_TAIL_BYTES + 1000;
	const { promise } = executor.execute(`python3 -c "print('A' * ${total})"`);
	const result = await promise;

	const truncationMarker = '... [Output truncated: ';

	t.true(
		result.fullOutput.includes(truncationMarker),
		'The output should have the truncation message appended',
	);

	// Ensure it only appears exactly once
	const matches = result.fullOutput.split(truncationMarker).length - 1;
	t.is(matches, 1, 'The truncation marker should be appended exactly once');

	t.true(
		result.fullOutput.length < BASH_MAX_OUTPUT_BYTES + BASH_MAX_OUTPUT_TAIL_BYTES + 10000,
		`fullOutput length ${result.fullOutput.length} is capped properly`,
	);
	t.true(
		result.fullOutput.trimEnd().endsWith('A'.repeat(1000)),
		'the bytes after the cap are kept as the tail',
	);
});

test('output past the cap keeps its ending, where the summary is', async t => {
	const { BASH_MAX_OUTPUT_BYTES, BASH_MAX_OUTPUT_TAIL_BYTES } = await import('../constants.js');
	const executor = createExecutor();

	// Past the cap and the tail window so the middle is dropped, then the line a
	// build or test run ends with.
	const lines = Math.ceil(
		(BASH_MAX_OUTPUT_BYTES + BASH_MAX_OUTPUT_TAIL_BYTES) / 9,
	) + 100;
	const { promise } = executor.execute(
		`python3 -c "import sys; sys.stdout.write('progress\\n' * ${lines}); print('SUMMARY: 1 failed')"`,
	);
	const result = await promise;

	t.true(
		result.fullOutput.includes('SUMMARY: 1 failed'),
		'the summary at the end of the output must survive the cap (#2237)',
	);
	t.true(result.fullOutput.trimEnd().endsWith('SUMMARY: 1 failed'));
	t.regex(result.fullOutput, /bytes omitted of \d+ total to prevent memory exhaustion/);
});

const STDOUT_TRUNCATION_MARKER = '... [Output truncated: ';
const STDERR_TRUNCATION_MARKER = '... [Stderr truncated: ';

test('flooding stderr past the cap does not truncate stdout - each stream has its own independent budget', async t => {
	const { BASH_MAX_OUTPUT_BYTES, BASH_MAX_OUTPUT_TAIL_BYTES } = await import('../constants.js');
	const executor = createExecutor();

	const flood = BASH_MAX_OUTPUT_BYTES + BASH_MAX_OUTPUT_TAIL_BYTES + 1000;
	const { promise } = executor.execute(
		`python3 -c "import sys; sys.stderr.write('E' * ${flood}); sys.stderr.flush(); sys.stdout.write('important stdout data')"`,
	);
	const result = await promise;

	t.true(
		result.stderr.includes(STDERR_TRUNCATION_MARKER),
		'stderr should be marked truncated - it exceeded its own budget',
	);
	t.true(
		result.fullOutput.includes('important stdout data'),
		'stdout should be fully intact - stderr flooding its own budget must not affect stdout at all',
	);
	t.false(
		result.fullOutput.includes(STDOUT_TRUNCATION_MARKER),
		'stdout should not be marked truncated - it never exceeded its own independent budget',
	);
});

test('flooding stdout past the cap does not truncate stderr - each stream has its own independent budget', async t => {
	const { BASH_MAX_OUTPUT_BYTES, BASH_MAX_OUTPUT_TAIL_BYTES } = await import('../constants.js');
	const executor = createExecutor();

	const flood = BASH_MAX_OUTPUT_BYTES + BASH_MAX_OUTPUT_TAIL_BYTES + 1000;
	const { promise } = executor.execute(
		`python3 -c "import sys; sys.stdout.write('O' * ${flood}); sys.stdout.flush(); sys.stderr.write('important stderr data')"`,
	);
	const result = await promise;

	t.true(
		result.fullOutput.includes(STDOUT_TRUNCATION_MARKER),
		'stdout should be marked truncated - it exceeded its own budget',
	);
	t.true(
		result.stderr.includes('important stderr data'),
		'stderr should be fully intact - stdout flooding its own budget must not affect stderr at all',
	);
	t.false(
		result.stderr.includes(STDERR_TRUNCATION_MARKER),
		'stderr should not be marked truncated - it never exceeded its own independent budget',
	);
});

test('stdout chunk split across two writes does not corrupt a multi-byte UTF-8 character', async t => {
	const executor = createExecutor();

	// em dash is 3 bytes; splitting the write forces two separate chunks
	const { promise } = executor.execute(
		`python3 -c "import sys, time; b = '\\u2014'.encode('utf-8'); o = sys.stdout.buffer; o.write(b[:1]); o.flush(); time.sleep(0.05); o.write(b[1:]); o.flush()"`,
	);
	const result = await promise;

	t.is(
		result.fullOutput,
		'—',
		'the split character should decode correctly instead of as replacement characters',
	);
});

test('a trailing incomplete multi-byte sequence is flushed at stream end, not dropped', async t => {
	const executor = createExecutor();

	// 'a', 'b', then only the first byte of a 2-byte UTF-8 char
	const { promise } = executor.execute(
		`node -e "process.stdout.write(Buffer.from([0x61, 0x62, 0xc3]))"`,
	);
	const result = await promise;

	t.is(result.fullOutput.length, 3, 'the dangling byte should be flushed, not silently dropped');
	t.true(result.fullOutput.startsWith('ab'));
});

test('a cap landing inside a character keeps the whole character', async t => {
	const { BASH_MAX_OUTPUT_BYTES } = await import('../constants.js');
	const executor = createExecutor();
	const padLen = BASH_MAX_OUTPUT_BYTES - 1;

	// pads to one byte short of the cap, so the character that follows cannot fit
	const { promise } = executor.execute(
		`python3 -c "import sys; o = sys.stdout.buffer; o.write(b'A' * ${padLen}); o.write('\\u2014'.encode('utf-8')); o.flush()"`,
	);
	const result = await promise;

	t.true(
		result.fullOutput.endsWith('—'),
		'the character is kept whole past the cap instead of being cut',
	);
	t.false(
		result.fullOutput.includes('�'),
		'no replacement character should leak into the output',
	);
});

test('cancel while a decoder is holding a partial character does not throw and leaves stable output', async t => {
	const executor = createExecutor();

	const { executionId, promise } = executor.execute(
		`python3 -c "import sys, time; sys.stdout.buffer.write(b'\\xc3'); sys.stdout.buffer.flush(); time.sleep(10)"`,
	);
	await new Promise(resolve => setTimeout(resolve, 200));
	executor.cancel(executionId);
	const result = await promise;

	t.is(result.error, 'Cancelled by user');
	t.is(typeof result.fullOutput, 'string');
	t.is(typeof result.stderr, 'string');
});

test('a timeout past the cap still reports the omitted bytes and the ending', async t => {
	const { BASH_MAX_OUTPUT_BYTES, BASH_MAX_OUTPUT_TAIL_BYTES } = await import('../constants.js');
	const executor = createExecutor();

	// A runaway flood is the command most likely to time out. It used to return
	// exactly the first 5 MB: no notice, no tail, no ending (#2257 review).
	const total = BASH_MAX_OUTPUT_BYTES + BASH_MAX_OUTPUT_TAIL_BYTES + 1000;
	const { promise } = executor.execute(
		`node -e "process.stdout.write('A'.repeat(${total}));process.stdout.write('THE_END');setInterval(()=>{},1000)"`,
		{timeoutMs: 1000},
	);
	const result = await promise;

	t.regex(result.error ?? '', /timed out/, 'the run was stopped by the timeout');
	t.true(result.fullOutput.includes('THE_END'), 'the ending survives a timed-out flood');
	t.true(
		(result.totalBytes ?? 0) > BASH_MAX_OUTPUT_BYTES,
		'the state still knows the true output size after cancellation',
	);
	t.true((result.omittedBytes ?? 0) > 0, 'the flood really dropped bytes');
	t.regex(result.fullOutput, /Output truncated: \d+ bytes omitted of \d+ total/);
	t.true(
		result.fullOutput.indexOf('THE_END') > result.fullOutput.indexOf('bytes omitted'),
		'the notice sits before the retained tail',
	);
});

test('cancel() on a detached process kills a spawned child (process-group assertion)', async t => {
	const executor = createExecutor();
	const { promise, executionId } = executor.execute(
		'node -e "setInterval(() => {}, 1000)" & echo $!; wait',
	);

	// Wait briefly for the output to appear
	await new Promise(resolve => setTimeout(resolve, 300));

	const state = executor.getState(executionId);
	t.truthy(state, 'Execution should be active');

	const match = state?.fullOutput.match(/(\d+)/);
	t.truthy(match, 'Should have captured the background child PID');
	const childPid = parseInt(match![1]!, 10);

	// Verify child is alive
	t.true(isLiveProcess(childPid), 'Child should be alive before cancel');

	// Cancel the execution tree
	executor.cancel(executionId);
	await promise;

	// Allow the terminated group to be reaped before probing the PID. A killed
	// background child can remain a zombie briefly after its shell leader exits.
	await new Promise(resolve => setTimeout(resolve, 2300));

	// Verify child is dead
	t.false(
		isLiveProcess(childPid),
		'process group cancellation should leave no live child process',
	);
});

test('stopAll kills a background child after the shell leader has exited', async t => {
	if (process.platform === 'win32') {
		t.pass('Skipped on Windows - no process groups');
		return;
	}

	const executor = createExecutor();
	// No `wait`: the wrapping shell exits straight away while the backgrounded
	// child keeps the output pipe open. The command completes when the shell
	// exits and the child is left running in the leader-less group.
	const result = await executor.execute('sleep 30 & echo PID:$!').promise;
	const childPid = Number(result.fullOutput.match(/PID:(\d+)/)?.[1]);
	t.truthy(childPid, 'Should have captured the background child PID');
	t.true(isLiveProcess(childPid), 'Child should be alive after the result');

	await executor.stopAll();
	await new Promise(resolve => setTimeout(resolve, 300));

	t.false(
		isLiveProcess(childPid),
		'shutdown must reach the process group even when its leader is gone',
	);
});

test('cancel - SIGKILL fallback terminates processes that ignore SIGTERM', async t => {
	const executor = createExecutor();

	// Spawn a node process that traps/ignores SIGTERM and outputs its PID
	const { executionId, promise } = executor.execute(
		`node -e "process.on('SIGTERM', () => {}); console.log('PID:' + process.pid); setInterval(() => {}, 1000)"`,
	);

	// Wait for process to spawn and capture its output
	const childPid = await childPidOf(executor, executionId);
	t.truthy(childPid, 'Should have captured the child PID');

	const start = Date.now();
	const cancelled = executor.cancel(executionId);
	t.true(cancelled, 'cancel() should return true for active execution');

	const result = await promise;
	t.true(result.isComplete, 'Execution should be marked complete');
	t.is(result.error, 'Cancelled by user');

	if (childPid && process.platform !== 'win32') {
		// The result waits for the SIGKILL fallback, so by the time it arrives
		// the process that ignored SIGTERM is already gone.
		t.true(Date.now() - start >= 1900, 'Result should wait for the SIGKILL fallback');
		t.false(isLiveProcess(childPid), 'Process must be gone once the cancel is reported');
	}
});

test('cancel - SIGKILL fires even when proc.killed is true from SIGTERM fallback (group-kill throws)', async t => {
	if (process.platform === 'win32') {
		t.pass('Skipped on Windows — no process groups');
		return;
	}

	const executor = createExecutor();

	// Spawn a process that traps SIGTERM and prints its PID on a single line.
	const cmd = "node -e \"process.on('SIGTERM',()=>{});console.log('PID:'+process.pid);setInterval(()=>{},1000)\"";
	const { executionId, promise } = executor.execute(cmd);

	// Wait for process to spawn and capture PID from output
	let childPid: number | undefined;
	for (let tick = 0; tick < 30 && !childPid; tick++) {
		await new Promise(resolve => setTimeout(resolve, 100));
		const state = executor.getState(executionId);
		const match = state?.fullOutput.match(/PID:(\d+)/);
		if (match) childPid = Number(match[1]);
	}
	t.truthy(childPid, 'Should have captured child PID');

	// Kill the process group BEFORE calling cancel(), so that when
	// killProcessTree tries process.kill(-pid, 'SIGTERM') it throws ESRCH,
	// forcing the fallback to proc.kill('SIGTERM') — which sets proc.killed = true.
	try {
		process.kill(-childPid!, 'SIGTERM');
	} catch {
		// Group may already be gone — fine
	}
	await new Promise(resolve => setTimeout(resolve, 50));

	// Now cancel. killProcessTree will:
	// 1. Try process.kill(-pid, 'SIGTERM') — throws (group already signalled)
	// 2. Fall back to proc.kill('SIGTERM') — sets proc.killed = true
	// 3. Timer fires after 2s: gate must be exitCode-only, NOT !proc.killed
	const cancelled = executor.cancel(executionId);
	t.true(cancelled, 'cancel() should return true');

	// Wait past the 2000ms SIGKILL timeout
	await new Promise(resolve => setTimeout(resolve, 2500));

	// Process MUST be dead — SIGKILL cannot be trapped
	let isAliveAfter = false;
	try {
		process.kill(childPid!, 0);
		isAliveAfter = true;
	} catch {
		isAliveAfter = false;
	}
	t.false(isAliveAfter, 'Process must be killed by SIGKILL even when proc.killed was set by SIGTERM fallback');

	await promise;
});

// cmd.exe parses its command line itself, so Node's default argv quoting turns
// every inner `"` into `\"` and mangles the command (#1663). These need a real
// cmd.exe, so they only run on Windows.
const cmdQuotingTest = process.platform === 'win32' ? test : test.skip;

/* c8 ignore start -- the callbacks run in the Windows CI job */
async function runInCwd(command: string, cwd?: string) {
	if (cwd) setSessionCwd(cwd);
	try {
		return await createExecutor().execute(command).promise;
	} finally {
		resetSessionCwd();
	}
}

function makeRepo(t: ExecutionContext): string {
	const repo = mkdtempSync(join(tmpdir(), 'nc-quote-'));
	t.teardown(() => rmSync(repo, {recursive: true, force: true}));
	for (const args of [
		['init', '-q'],
		['config', 'user.name', 'Test'],
		['config', 'user.email', 'test@example.com'],
	]) {
		execFileSync('git', args, {cwd: repo});
	}
	return repo;
}

cmdQuotingTest('cmd.exe quoting - echo keeps its quotes', async t => {
	const result = await runInCwd('echo "hello world"');
	t.is(result.fullOutput.trim(), '"hello world"');
});

// Previously exited 0 with no output at all.
cmdQuotingTest('cmd.exe quoting - node -e runs its script', async t => {
	const result = await runInCwd('node -e "console.log(1+1)"');
	t.is(result.fullOutput.trim(), '2');
});

cmdQuotingTest('cmd.exe quoting - git commit takes a multi-word message', async t => {
	const repo = makeRepo(t);
	const result = await runInCwd('git commit --allow-empty -m "fix the bug"', repo);
	t.is(result.exitCode, 0, result.stderr);
	const subject = execFileSync('git', ['log', '-1', '--format=%s'], {
		cwd: repo,
		encoding: 'utf8',
	});
	t.is(subject.trim(), 'fix the bug');
});

cmdQuotingTest('cmd.exe quoting - git log keeps its quoted format', async t => {
	const repo = makeRepo(t);
	execFileSync('git', ['commit', '--allow-empty', '-m', 'fix the bug'], {cwd: repo});
	const result = await runInCwd('git log -1 --format="%h %s"', repo);
	t.is(result.exitCode, 0, result.stderr);
	t.regex(result.fullOutput.trim(), /^[0-9a-f]+ fix the bug$/);
});

cmdQuotingTest('cmd.exe quoting - & still chains commands', async t => {
	const result = await runInCwd('echo a & echo b');
	t.deepEqual(result.fullOutput.trim().split(/\s*\r?\n/), ['a', 'b']);
});

// cmd.exe writes in the console's OEM code page unless it is switched to UTF-8,
// and the output is decoded as UTF-8 (#2344).
cmdQuotingTest('cmd.exe output - keeps non-ASCII text', async t => {
	const result = await runInCwd('echo héllo wörld 你好');
	t.is(result.exitCode, 0, result.stderr);
	t.is(result.fullOutput.trim(), 'héllo wörld 你好');
});

cmdQuotingTest('cmd.exe output - keeps non-ASCII file names', async t => {
	const dir = mkdtempSync(join(tmpdir(), 'nc-utf8-'));
	t.teardown(() => rmSync(dir, {recursive: true, force: true}));
	writeFileSync(join(dir, 'résumé-文档.txt'), '');
	const result = await runInCwd('dir /b', dir);
	t.is(result.exitCode, 0, result.stderr);
	t.is(result.fullOutput.trim(), 'résumé-文档.txt');
});

cmdQuotingTest('cmd.exe output - keeps the command exit code', async t => {
	const result = await runInCwd('exit /b 3');
	t.is(result.exitCode, 3);
});
/* c8 ignore stop */

// Also run on Windows CI, where the shell is `cmd /c` and only taskkill /T
// reaches the program it started. A script file, because cmd.exe mangles the
// quotes of an inline `node -e "..."`.
const SLEEPER = join(mkdtempSync(join(tmpdir(), 'nc-sleeper-')), 'sleeper.js');
writeFileSync(
	SLEEPER,
	"console.log('PID:' + process.pid); setInterval(() => {}, 1000);\n",
);
const LONG_RUNNING_NODE = `node ${SLEEPER}`;

// Prints once immediately, then keeps printing so a test can tell one read
// from the next.
const CHATTY = join(mkdtempSync(join(tmpdir(), 'nc-chatty-')), 'chatty.js');
writeFileSync(
	CHATTY,
	"let i = 0; console.log('PID:' + process.pid + ' tick ' + i); setInterval(() => console.log('tick ' + (++i)), 100);\n",
);
const CHATTY_NODE = `node ${CHATTY}`;

async function childPidOf(
	executor: BashExecutor,
	executionId: string,
): Promise<number | undefined> {
	for (let tick = 0; tick < 50; tick++) {
		const match = executor.getState(executionId)?.fullOutput.match(/PID:(\d+)/);
		if (match) return Number(match[1]);
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	return undefined;
}

async function isGoneWithin(pid: number, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (!isLiveProcess(pid)) return true;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	return !isLiveProcess(pid);
}

test('tree kill: aborting stops the program the shell started', async t => {
	const executor = createExecutor();
	const controller = new AbortController();
	const {executionId, promise} = executor.execute(LONG_RUNNING_NODE, {
		signal: controller.signal,
	});

	const childPid = await childPidOf(executor, executionId);
	t.truthy(childPid, 'Should have captured the child PID');

	controller.abort();
	const result = await promise;

	t.is(result.error, 'Cancelled via AbortSignal');
	t.true(await isGoneWithin(childPid!, 5000), 'child node process must not survive the abort');
});

test('tree kill: a timeout stops the program the shell started', async t => {
	const executor = createExecutor();
	const {executionId, promise} = executor.execute(LONG_RUNNING_NODE, {
		timeoutMs: 1500,
	});

	const childPid = await childPidOf(executor, executionId);
	t.truthy(childPid, 'Should have captured the child PID');

	const result = await promise;

	t.is(result.error, 'Command timed out after 1.5 seconds');
	t.true(await isGoneWithin(childPid!, 5000), 'child node process must not survive the timeout');
});

// #1833: nothing a command started may outlive the report that it timed out
// or was cancelled, or nanocoder's own exit. These need process groups.
const IGNORES_SIGTERM = `trap '' TERM; echo PID:$$; while :; do sleep 0.2; done`;
// Exits at once and leaves `sleep` running in its process group.
const LEAVES_A_JOB = 'sleep 60 > /dev/null 2>&1 & echo PID:$$';

// On Linux, zombies don't count: they can stay unreaped for good when pid 1
// doesn't reap orphans, as in some containers.
function isGroupAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
	} catch {
		return false;
	}
	if (process.platform !== 'linux') return true;
	return readdirSync('/proc').some(pid => {
		if (!/^\d+$/.test(pid)) return false;
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
			const [state, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
			return state !== 'Z' && Number(pgrp) === pgid;
		} catch {
			return false;
		}
	});
}

// If an assertion fails first, don't leave a loop that ignores SIGTERM behind.
function killGroupsOnTeardown(t: ExecutionContext, pgids: number[]): void {
	t.teardown(() => {
		for (const pgid of pgids) {
			if (isGroupAlive(pgid)) process.kill(-pgid, 'SIGKILL');
		}
	});
}

const posixOnly = process.platform === 'win32' ? test.skip : test;

posixOnly('timeout is reported only once a group that ignores SIGTERM is gone', async t => {
	const executor = createExecutor();
	const {executionId, promise} = executor.execute(IGNORES_SIGTERM, {timeoutMs: 500});
	const pgid = await childPidOf(executor, executionId);
	t.truthy(pgid, 'Should have captured the shell PID');
	killGroupsOnTeardown(t, [pgid!]);

	const result = await promise;

	t.is(result.error, 'Command timed out after 0.5 seconds');
	t.false(isGroupAlive(pgid!), 'no process of the command may outlive the timeout result');
});

posixOnly('cancel is reported only once a group that ignores SIGTERM is gone', async t => {
	const executor = createExecutor();
	const {executionId, promise} = executor.execute(IGNORES_SIGTERM);
	const pgid = await childPidOf(executor, executionId);
	t.truthy(pgid, 'Should have captured the shell PID');
	killGroupsOnTeardown(t, [pgid!]);

	t.true(executor.cancel(executionId));
	const result = await promise;

	t.is(result.error, 'Cancelled by user');
	t.false(isGroupAlive(pgid!), 'no process of the command may outlive the cancel result');
});

posixOnly('stopAll stops running commands and jobs a finished command left behind', async t => {
	const executor = createExecutor();
	const running = executor.execute(IGNORES_SIGTERM);
	const runningPgid = await childPidOf(executor, running.executionId);
	t.truthy(runningPgid, 'Should have captured the shell PID');
	const finished = await executor.execute(LEAVES_A_JOB).promise;
	const leftoverPgid = Number(finished.fullOutput.match(/PID:(\d+)/)?.[1]);
	killGroupsOnTeardown(t, [runningPgid!, leftoverPgid]);
	t.is(finished.exitCode, 0);
	t.true(isGroupAlive(leftoverPgid), 'the background job should still be running');

	await executor.stopAll();

	t.false(isGroupAlive(runningPgid!), 'the running command must be gone');
	t.false(isGroupAlive(leftoverPgid), 'the background job must be gone');
	t.is((await running.promise).error, 'Cancelled by user');
});

posixOnly('killAll SIGKILLs running commands and leftover jobs without waiting', async t => {
	const executor = createExecutor();
	const running = executor.execute(IGNORES_SIGTERM);
	const runningPgid = await childPidOf(executor, running.executionId);
	t.truthy(runningPgid, 'Should have captured the shell PID');
	const finished = await executor.execute(LEAVES_A_JOB).promise;
	const leftoverPgid = Number(finished.fullOutput.match(/PID:(\d+)/)?.[1]);
	killGroupsOnTeardown(t, [runningPgid!, leftoverPgid]);

	executor.killAll();
	await running.promise;

	t.true(await isGoneWithin(runningPgid!, 1000), 'the running command must be gone');
	t.true(await isGoneWithin(leftoverPgid, 1000), 'the background job must be gone');
});

// #2342: on Windows, `start /b` returns at once and cmd.exe exits, so the job
// it started is left running with no live parent. Shutdown must still reach it.
const windowsOnly = process.platform === 'win32' ? test : test.skip;

/* c8 ignore start -- the callbacks run in the Windows CI job */
// Writes its pid to the file named by its first argument, then idles. A file
// rather than stdout, so the pid does not depend on the output drain window.
const PID_WRITER = join(mkdtempSync(join(tmpdir(), 'nc-pid-writer-')), 'pid-writer.cjs');
writeFileSync(
	PID_WRITER,
	"require('fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);\n",
);

async function startDetachedJob(
	t: ExecutionContext,
	executor: BashExecutor,
): Promise<number> {
	const dir = mkdtempSync(join(tmpdir(), 'nc-start-b-'));
	const pidFile = join(dir, 'pid');
	let pid: number | undefined;
	t.teardown(() => {
		if (pid !== undefined && isLiveProcess(pid)) {
			execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {stdio: 'ignore'});
		}
		rmSync(dir, {recursive: true, force: true});
	});

	const result = await executor.execute(
		`start /b node "${PID_WRITER}" "${pidFile}"`,
	).promise;
	t.is(result.exitCode, 0);

	for (let tick = 0; tick < 50 && pid === undefined; tick++) {
		try {
			pid = Number(readFileSync(pidFile, 'utf8')) || undefined;
		} catch {
			await new Promise(resolve => setTimeout(resolve, 100));
		}
	}
	if (pid === undefined) throw new Error('the start /b job never wrote its pid');
	return pid;
}

windowsOnly('tree kill: stopAll stops a job started with start /b after cmd.exe has exited', async t => {
	const executor = createExecutor();
	const pid = await startDetachedJob(t, executor);
	t.true(isLiveProcess(pid), 'the start /b job should still be running');

	await executor.stopAll();

	t.true(await isGoneWithin(pid, 3000), 'the start /b job must be gone');
});

windowsOnly('tree kill: killAll kills a job started with start /b after cmd.exe has exited', async t => {
	const executor = createExecutor();
	const pid = await startDetachedJob(t, executor);
	t.true(isLiveProcess(pid), 'the start /b job should still be running');

	executor.killAll();

	t.true(await isGoneWithin(pid, 3000), 'the start /b job must be gone');
});

// Windows reuses pids: once a leftover has exited, its pid may name an
// unrelated process, so it must be dropped, not signalled at shutdown.
windowsOnly('tree kill: a leftover that exited is never signalled, even after its pid is reused', async t => {
	const executor = createExecutor();
	// A finished cmd.exe that left two jobs behind. Liveness is faked so the
	// test can reuse a pid, which a real run cannot arrange.
	const shell = {pid: 4242, exitCode: 0, signalCode: null} as unknown as ChildProcess;
	const running = new Set([1001, 1002]);
	const signalled: number[] = [];
	setOrphanOpsForTests({
		isAlive: pid => running.has(pid),
		killTree: pid => signalled.push(pid),
	});
	t.teardown(() => setOrphanOpsForTests());
	setWindowsOrphansForTests(shell, [1001, 1002]);
	(executor as unknown as {trackLeftovers(proc: ChildProcess): void}).trackLeftovers(
		shell,
	);

	running.delete(1001); // the first job exits...
	await new Promise(resolve => setTimeout(resolve, 1300)); // ...the prune runs...
	running.add(1001); // ...and an unrelated process gets its pid.

	executor.killAll();

	t.deepEqual(signalled, [1002], 'only the job that is still ours may be signalled');
});
/* c8 ignore stop */

// ============================================================================
// Background jobs
// ============================================================================

test('background execute keeps running and readJobOutput reports it', async t => {
	const executor = createExecutor();
	const {executionId} = executor.execute(LONG_RUNNING_NODE, {background: true});
	const childPid = await childPidOf(executor, executionId);
	t.truthy(childPid, 'Should have captured the child PID');

	const first = executor.readJobOutput(executionId);
	t.truthy(first);
	t.false(first!.isComplete);
	t.is(first!.exitCode, null);
	t.true(first!.output.includes(`PID:${childPid}`));

	await executor.killJob(executionId);

	const final = executor.readJobOutput(executionId);
	t.truthy(final);
	t.true(final!.isComplete);
	t.is(final!.error, 'Killed by user');
	t.true(await isGoneWithin(childPid!, 5000), 'the job must be gone after killJob');
});

test('readJobOutput only returns output produced since the previous read', async t => {
	const executor = createExecutor();
	const {executionId} = executor.execute(CHATTY_NODE, {background: true});
	t.truthy(await childPidOf(executor, executionId));

	const first = executor.readJobOutput(executionId)!;
	t.true(first.output.includes('tick 0'));

	await new Promise(resolve => setTimeout(resolve, 300));
	const second = executor.readJobOutput(executionId)!;
	t.false(second.output.includes('tick 0'));
	t.true(second.output.includes('tick'));

	await executor.killJob(executionId);
});

test('bash_output keeps returning new output from a background job past the cap', async t => {
	const executor = createExecutor();
	const dir = mkdtempSync(join(tmpdir(), 'nc-bg-keeplatest-'));
	const script = join(dir, 'flood.js');
	writeFileSync(
		script,
		"console.log('PID:' + process.pid); console.log('A'.repeat(6 * 1024 * 1024)); setInterval(() => console.log('tick'), 100);\n",
	);
	const {executionId} = executor.execute(`node ${script}`, {background: true});

	// Let the flood cross the cap and a few ticks land.
	await new Promise(resolve => setTimeout(resolve, 3000));
	const first = executor.readJobOutput(executionId)!;
	t.truthy(first.output, 'the flood itself must be readable');

	await new Promise(resolve => setTimeout(resolve, 1000));
	const second = executor.readJobOutput(executionId)!;
	t.true(
		second.output.includes('tick'),
		'bash_output must keep returning output after the cap was trimmed',
	);

	await executor.killJob(executionId);
});

test('readJobOutput returns all retained output when a trim drops unread text', async t => {
	const { BASH_MAX_OUTPUT_BYTES } = await import('../constants.js');
	const executor = createExecutor();
	const dir = mkdtempSync(join(tmpdir(), 'nc-bg-unread-'));
	const script = join(dir, 'flood.js');
	// Pass the cap by a little on both streams, with nothing read before.
	writeFileSync(
		script,
		`const flood = 'A'.repeat(${BASH_MAX_OUTPUT_BYTES});
for (const stream of [process.stdout, process.stderr]) stream.write(flood + '\\nLAST_LINE\\n');
`,
	);
	const {executionId, promise} = executor.execute(`node ${script}`, {
		background: true,
	});
	await promise;

	const {fullOutput, stderr} = executor.getState(executionId)!;
	const first = executor.readJobOutput(executionId)!;
	// Compare lengths first, so a failure does not print 5 MB of text.
	t.is(first.output.length, fullOutput.length);
	t.is(first.stderr.length, stderr.length);
	t.true(first.output.includes('LAST_LINE'));
	t.true(first.stderr.includes('LAST_LINE'));

	const second = executor.readJobOutput(executionId)!;
	t.is(second.output, '');
	t.is(second.stderr, '');

	rmSync(dir, {recursive: true, force: true});
});

test('background execute ignores the turn AbortSignal', async t => {
	const executor = createExecutor();
	const controller = new AbortController();
	const {executionId} = executor.execute(LONG_RUNNING_NODE, {
		background: true,
		signal: controller.signal,
	});
	const childPid = await childPidOf(executor, executionId);
	t.truthy(childPid);

	controller.abort();
	await new Promise(resolve => setTimeout(resolve, 300));

	t.true(isLiveProcess(childPid!), 'aborting the turn must not stop the job');
	t.false(executor.getState(executionId)!.isComplete);

	await executor.killJob(executionId);
});

test('isBackgroundJob reports whether an execution is a background job', async t => {
	const executor = createExecutor();
	const {executionId} = executor.execute(LONG_RUNNING_NODE, {background: true});
	t.true(executor.isBackgroundJob(executionId));
	t.false(executor.isBackgroundJob('missing-id'));
	await executor.killJob(executionId);
});

test('listJobs reports running and stopped jobs with their timing', async t => {
	const executor = createExecutor();
	const startedBefore = Date.now();
	const {executionId} = executor.execute(LONG_RUNNING_NODE, {background: true});

	const running = executor.listJobs();
	t.is(running.length, 1);
	t.is(running[0].jobId, executionId);
	t.is(running[0].command, LONG_RUNNING_NODE);
	t.false(running[0].isComplete);
	t.true(running[0].startedAt >= startedBefore);
	t.is(running[0].endedAt, null);

	await executor.killJob(executionId);
	const stopped = executor.listJobs();
	t.true(stopped[0].isComplete);
	t.truthy(stopped[0].endedAt);
	t.true(stopped[0].endedAt! >= running[0].startedAt);
});

test('peekJobOutput shows retained output without moving the bash_output cursor', async t => {
	const executor = createExecutor();
	const {executionId} = executor.execute(CHATTY_NODE, {background: true});

	// The process writes its first tick asynchronously, so wait for it before
	// checking which of two readers gets that text.
	const deadline = Date.now() + 2000;
	while (
		!executor.getState(executionId)?.fullOutput.includes('tick 0') &&
		Date.now() < deadline
	) {
		await new Promise(resolve => setTimeout(resolve, 25));
	}
	t.true(executor.getState(executionId)?.fullOutput.includes('tick 0'));

	const peeked = executor.peekJobOutput(executionId)!;
	t.true(peeked.output.includes('tick 0'), 'peeking shows retained output');

	const next = executor.readJobOutput(executionId)!;
	t.true(next.output.includes('tick 0'), 'bash_output still receives that text');

	const following = executor.readJobOutput(executionId)!;
	t.false(following.output.includes('tick 0'), 'peeking must not advance the cursor');

	await executor.killJob(executionId);
	const afterKill = executor.peekJobOutput(executionId)!;
	t.true(afterKill.isComplete, 'peeking reports the live job status');
	t.true(
		afterKill.output.includes('tick 0'),
		'output already read by bash_output remains available to /jobs',
	);
	t.false(
		executor.readJobOutput(executionId)!.output.includes('tick 0'),
		'peeking must not put consumed text back into the bash_output cursor',
	);
});

test('peekJobOutput bounds the retained tail without consuming bash_output', async t => {
	const executor = createExecutor();
	const dir = mkdtempSync(join(tmpdir(), 'nc-bg-peek-'));
	const script = join(dir, 'flood.js');
	writeFileSync(
		script,
		"console.log('OLD'.repeat(1000)); console.log('NEW_MARKER');\n",
	);
	const {executionId, promise} = executor.execute(`node ${script}`, {
		background: true,
	});
	await promise;

	const peeked = executor.peekJobOutput(executionId)!;
	t.is(peeked.output.length, BASH_JOB_PEEK_OUTPUT_LIMIT);
	t.true(peeked.outputTruncated, 'the tail must say the log was longer');
	t.true(
		peeked.output.trimEnd().endsWith('NEW_MARKER'),
		'the tail must be the latest text',
	);
	t.false(peeked.output.includes('OLD'.repeat(1000)));

	const read = executor.readJobOutput(executionId)!;
	t.true(read.output.includes('OLD'.repeat(1000)), 'bash_output still sees it all');
	t.true(read.output.includes('NEW_MARKER'));

	rmSync(dir, {recursive: true, force: true});
});

test('stopSessionJobs kills only the jobs owned by that session', async t => {
	const executor = createExecutor();
	const owned = executor.execute(LONG_RUNNING_NODE, {
		background: true,
		sessionId: 'session-a',
	});
	const other = executor.execute(LONG_RUNNING_NODE, {
		background: true,
		sessionId: 'session-b',
	});
	const ownedPid = await childPidOf(executor, owned.executionId);
	const otherPid = await childPidOf(executor, other.executionId);
	t.truthy(ownedPid);
	t.truthy(otherPid);

	await executor.stopSessionJobs('session-a');

	t.true(await isGoneWithin(ownedPid!, 5000), 'the session job must be gone');
	t.true(isLiveProcess(otherPid!), 'another session job must keep running');

	await executor.killJob(other.executionId);
});

test('completed background jobs are pruned past the retained cap', async t => {
	const executor = createExecutor();
	const ids: string[] = [];

	for (let i = 0; i < BASH_BACKGROUND_MAX_RETAINED_JOBS + 2; i++) {
		const {executionId, promise} = executor.execute('echo done', {
			background: true,
		});
		ids.push(executionId);
		await promise;
	}

	t.is(
		executor.readJobOutput(ids[0]),
		undefined,
		'the oldest completed job must be dropped',
	);
	t.truthy(
		executor.readJobOutput(ids[ids.length - 1]),
		'the newest completed job must still be readable',
	);
});


// Runs the real singleton in its own process, then stops that process the way
// a closed terminal, `kill`, or a forced quit would.
const SHUTDOWN_WORKER = `
const [executorUrl, mode] = process.argv.slice(2);
const {bashExecutor} = await import(executorUrl);
const running = bashExecutor.execute(${JSON.stringify(IGNORES_SIGTERM)});
const finished = await bashExecutor.execute(${JSON.stringify(LEAVES_A_JOB)}).promise;
let runningPgid;
while (!runningPgid) {
	await new Promise(resolve => setTimeout(resolve, 50));
	runningPgid = bashExecutor.getState(running.executionId)?.fullOutput.match(/PID:(\\d+)/)?.[1];
}
const leftoverPgid = finished.fullOutput.match(/PID:(\\d+)/)[1];
console.log('READY ' + runningPgid + ' ' + leftoverPgid);
// Exit only when told to, so the test can see both groups running first.
if (mode === 'exit') process.stdin.once('data', () => process.exit(0));
else setInterval(() => {}, 1000);
`;

async function stopWorker(
	t: ExecutionContext,
	how: 'SIGTERM' | 'SIGHUP' | 'exit',
): Promise<{code: number | null; pgids: number[]}> {
	const dir = mkdtempSync(join(tmpdir(), 'nc-bash-shutdown-'));
	t.teardown(() => rmSync(dir, {recursive: true, force: true}));
	const workerPath = join(dir, 'worker.mjs');
	writeFileSync(workerPath, SHUTDOWN_WORKER);

	const child = spawn(
		process.execPath,
		[
			'--import',
			import.meta.resolve('tsx'),
			workerPath,
			new URL('./bash-executor.ts', import.meta.url).href,
			how,
		],
		{
			cwd: dir,
			env: {
				...process.env,
				NANOCODER_CONFIG_DIR: dir,
				NANOCODER_LOG_DISABLE_FILE: 'true',
				TSX_TSCONFIG_PATH: fileURLToPath(
					new URL('../../tsconfig.json', import.meta.url),
				),
			},
			stdio: ['pipe', 'pipe', 'pipe'],
		},
	);
	let stdout = '';
	let stderr = '';
	child.stderr.on('data', chunk => {
		stderr += String(chunk);
	});
	const exited = new Promise<number | null>(resolve => {
		child.on('exit', code => resolve(code));
	});
	const pgids = await new Promise<number[]>((resolve, reject) => {
		child.stdout.on('data', chunk => {
			stdout += String(chunk);
			const ready = stdout.match(/READY (\d+) (\d+)/);
			if (ready) resolve([Number(ready[1]), Number(ready[2])]);
		});
		void exited.then(code =>
			reject(new Error(`worker exited (${code}) before READY: ${stderr}`)),
		);
	});
	killGroupsOnTeardown(t, pgids);
	t.true(pgids.every(isGroupAlive), 'both groups should be running before the worker stops');

	if (how === 'exit') child.stdin.write('go\n');
	else child.kill(how);
	return {code: await exited, pgids};
}

for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
	posixOnly(`${signal} to nanocoder stops its commands and leftover jobs before it exits`, async t => {
		t.timeout(30_000);
		const {code, pgids} = await stopWorker(t, signal);

		t.is(code, 0, 'a graceful shutdown exits 0');
		for (const pgid of pgids) {
			t.false(isGroupAlive(pgid), `group ${pgid} must be gone by the time nanocoder has exited`);
		}
	});
}

posixOnly('a forced exit SIGKILLs commands and leftover jobs that are still running', async t => {
	t.timeout(30_000);
	const {code, pgids} = await stopWorker(t, 'exit');

	t.is(code, 0);
	for (const pgid of pgids) {
		t.true(await isGoneWithin(pgid, 1000), `group ${pgid} must not outlive nanocoder`);
	}
});

// A job backgrounded without redirection inherits the command's stdout and
// holds the pipe open for its whole life. The result must not wait for it.
posixOnly('a background job holding stdout open does not block the result', async t => {
	const executor = createExecutor();
	const started = Date.now();
	const result = await executor.execute('sleep 20 & echo PID:$$; echo done').promise;
	const elapsed = Date.now() - started;
	const pgid = Number(result.fullOutput.match(/PID:(\d+)/)?.[1]);
	killGroupsOnTeardown(t, [pgid]);

	t.true(elapsed < 3000, `expected the result within 3s, took ${elapsed}ms`);
	t.is(result.exitCode, 0);
	t.regex(result.fullOutput, /done/);
	t.true(isGroupAlive(pgid), 'the background job must keep running');

	// Still tracked, so shutdown cleanup reaches it.
	await executor.stopAll();
	t.false(isGroupAlive(pgid), 'stopAll must stop the background job');
});

posixOnly('a background job still writing after the result is not killed by a closed pipe', async t => {
	const executor = createExecutor();
	const result = await executor.execute(
		'(sleep 0.5; while :; do echo tick; sleep 0.1; done) & echo PID:$$',
	).promise;
	const pgid = Number(result.fullOutput.match(/PID:(\d+)/)?.[1]);
	killGroupsOnTeardown(t, [pgid]);
	t.is(result.exitCode, 0);

	await new Promise(resolve => setTimeout(resolve, 1200));
	t.true(isGroupAlive(pgid), 'the job must survive writing to its stdout');
	t.false(result.fullOutput.includes('tick'), 'output after the result is not collected');
	await executor.stopAll();
});

test('large output from a fast command is captured in full', async t => {
	const executor = createExecutor();
	const result = await executor.execute('seq 1 200000').promise;
	const lines = result.fullOutput.trimEnd().split('\n');
	t.is(lines.length, 200000);
	t.is(lines[0], '1');
	t.is(lines.at(-1), '200000');
	t.is(result.exitCode, 0);
});

test('exit code is reported when the shell exits without a close', async t => {
	const executor = createExecutor();
	const result = await executor.execute('sleep 5 & exit 3').promise;
	t.is(result.exitCode, 3);
	await executor.stopAll();
});

// ============================================================================
// /jobs support: count for the status badge and frozen runtime
// ============================================================================

test('getRunningJobCount ignores foreground commands and completed jobs', async t => {
	const executor = createExecutor();
	await executor.execute('echo foreground').promise;
	t.is(executor.getRunningJobCount(), 0);

	const {executionId} = executor.execute(LONG_RUNNING_NODE, {background: true});
	t.truthy(await childPidOf(executor, executionId));
	t.is(executor.getRunningJobCount(), 1);

	await executor.killJob(executionId);
	t.is(executor.getRunningJobCount(), 0);
});

test('a completed job keeps the runtime it had when it stopped', async t => {
	const executor = createExecutor();
	const {executionId} = executor.execute(LONG_RUNNING_NODE, {background: true});
	t.truthy(await childPidOf(executor, executionId));

	await executor.killJob(executionId);
	const frozen = executor.listJobs()[0]!.runtimeMs;
	await new Promise(resolve => setTimeout(resolve, 50));
	t.is(executor.listJobs()[0]!.runtimeMs, frozen);
});
