import {type ChildProcess, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {platform} from 'node:process';

import {getAppConfig} from '@/config/index';
import {
	BASH_BACKGROUND_MAX_RETAINED_JOBS,
	BASH_JOB_PEEK_OUTPUT_LIMIT,
	BASH_OUTPUT_PREVIEW_LENGTH,
	INTERVAL_BASH_PROGRESS_MS,
	TIMEOUT_BASH_DEFAULT_MS,
} from '@/constants';
import {
	findWindowsOrphans,
	killWindowsTree,
	signalProcessTree,
} from '@/utils/process-tree';
import {isWindowsCmd, shellArgs, shellEnv} from '@/utils/shell-args';
import {getShutdownManager} from '@/utils/shutdown';
import {
	makeStreamCollector,
	STDERR_TRUNCATION_NOTICE,
	STDOUT_TRUNCATION_NOTICE,
	stderrTruncationNotice,
	stdoutTruncationNotice,
} from '@/utils/stream-collector';
import {bashChildEnv} from './bash-env.js';
import {
	acquireProtectedMounts,
	planBashSpawn,
	resolveJailRoot,
	sandboxedCommandGroup,
	spawnPlanned,
} from './bash-sandbox.js';
import {
	getProjectRoot,
	getSafeSessionCwd,
	setSessionCwd,
} from './session-cwd.js';

const isWindows = platform === 'win32';

/**
 * Windows only: processes a finished command's cmd.exe started and left
 * running (`start /b ...`). Once cmd.exe exits, `taskkill /T` on it no longer
 * reaches them, so they are tracked and stopped by their own pids.
 */
const windowsOrphans = new WeakMap<ChildProcess, number[]>();

/**
 * Slack around a command's spawn and exit times when matching the creation
 * times of the processes it left behind: Windows stamps process creation with
 * a coarser clock than Date.now().
 */
const ORPHAN_CLOCK_SLACK_MS = 100;

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function isShellAlive(proc: ChildProcess): boolean {
	return proc.exitCode === null && proc.signalCode === null;
}

/**
 * The leftovers of `proc` that are still running. A pid that has exited is
 * dropped from the list here, on every check: Windows reuses pids, so a dead
 * one kept around could later name an unrelated process, and signalGroups
 * would taskkill that process's tree. Every liveness check and signal goes
 * through this, so a dead pid is gone by the next stop poll or the one-second
 * leftover prune, as dead groups are on POSIX.
 */
function liveWindowsOrphans(proc: ChildProcess): number[] {
	const pids = windowsOrphans.get(proc);
	if (!pids) return [];
	const live = pids.filter(pid => orphanOps.isAlive(pid));
	if (live.length !== pids.length) windowsOrphans.set(proc, live);
	return live;
}

/**
 * How a leftover is probed and stopped. Production code never changes it.
 * @internal
 */
type OrphanOps = {
	isAlive: (pid: number) => boolean;
	killTree: (pid: number) => void;
};

const defaultOrphanOps: OrphanOps = {
	isAlive: isPidAlive,
	killTree: pid => killWindowsTree(pid),
};
let orphanOps = defaultOrphanOps;

/**
 * Test seam: replace how leftovers are probed and stopped, so a test can
 * drive pid liveness (including a reused pid) and see what is signalled.
 * Call with no arguments to restore the defaults.
 * @internal
 */
export function setOrphanOpsForTests(ops?: Partial<OrphanOps>): void {
	orphanOps = {...defaultOrphanOps, ...ops};
}

/**
 * Test seam: record the leftovers a finished command left behind, as the
 * Windows lookup does. Production code never calls this.
 * @internal
 */
export function setWindowsOrphansForTests(
	proc: ChildProcess,
	pids: number[],
): void {
	windowsOrphans.set(proc, pids);
}

/**
 * The applied timeout as the model was told to ask for it: in seconds. A
 * sub-second limit keeps its precision (`0.5 seconds`) rather than rounding
 * to a whole second that was never applied.
 */
function formatTimeoutSeconds(ms: number): number {
	return Number((ms / 1000).toFixed(3));
}

/** Best-effort removal of a scratch file created for one execution. */
function removeIfExists(file: string | undefined): void {
	if (!file) return;
	try {
		if (existsSync(file)) unlinkSync(file);
	} catch {
		// best-effort cleanup
	}
}

/** Only a real, existing directory is safe to pin as the session cwd. */
function isDirectory(dir: string): boolean {
	try {
		return existsSync(dir) && statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

/**
 * cmd.exe stops at a newline and expands `%VAR%` once for the whole command
 * line, so the POSIX `pwd && exit $?` epilogue cannot be appended inline. A
 * fixed batch file invoked with `call` runs in the same shell: it sees the
 * command's real ERRORLEVEL, records the final directory, and returns that
 * same exit code. The user's command itself stays byte-for-byte intact.
 *
 * `cd` runs through `cmd /u` so the redirect is UTF-16LE. A plain `cd > file`
 * writes in the console's OEM code page, which mangles non-ASCII directories
 * (e.g. C:\Users\José) before Node reads the capture file.
 */
function writeWindowsCwdEpilogue(executionId: string): string {
	const file = join(tmpdir(), `nanocoder-cwd-epilogue-${executionId}.cmd`);
	writeFileSync(
		file,
		'@echo off\r\nset __nc_ec=%ERRORLEVEL%\r\ncmd /d /u /c cd > "%NC_CWD_FILE%"\r\nexit /b %__nc_ec%\r\n',
	);
	return file;
}

/**
 * On Unix, probe the process group rather than the leader. Every command runs
 * under a wrapping `sh`, which can exit (on SIGTERM, or on its own after
 * backgrounding a job) while descendants live on in the group. The PGID
 * cannot be recycled while any member is alive, so a successful probe means
 * a signal reaches our own processes. With the Linux jail on, the command
 * runs in a second group that bwrap started, which counts too.
 *
 * On Windows there are no groups: the command is alive while cmd.exe runs,
 * and after that while any process it left behind runs.
 */
function isGroupAlive(proc: ChildProcess): boolean {
	if (proc.pid === undefined) return false;
	if (isWindows) {
		return isShellAlive(proc) || liveWindowsOrphans(proc).length > 0;
	}
	const command = sandboxedCommandGroup(proc);
	return probeGroup(proc.pid) || (command !== undefined && probeGroup(command));
}

function probeGroup(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Linux only: whether the group still has a member that is not a zombie. A
 * process that has exited stays in its group until it is reaped, and an
 * orphan is reaped by pid 1, which in a container (`node`, `sleep infinity`)
 * may never do it, so the probe above can say "alive" for good. Reads /proc,
 * so callers run it far less often than the probe.
 */
function hasRunningMember(proc: ChildProcess): boolean {
	if (platform !== 'linux' || proc.pid === undefined) return true;
	const groups = new Set([proc.pid, sandboxedCommandGroup(proc)]);
	let pids: string[];
	try {
		pids = readdirSync('/proc');
	} catch {
		return true;
	}
	for (const pid of pids) {
		if (!/^\d+$/.test(pid)) continue;
		try {
			const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
			// After "(comm) ": state, ppid, pgrp, ...
			const [state, , pgrp] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
			if (state !== 'Z' && groups.has(Number(pgrp))) return true;
		} catch {
			// Exited while we looked.
		}
	}
	return false;
}

function isGroupRunning(proc: ChildProcess): boolean {
	return isGroupAlive(proc) && hasRunningMember(proc);
}

/**
 * How long to keep reading a command's output after its shell exits, when
 * something (a background job) still holds the pipes open. Output the shell
 * wrote is already in the pipe by then and drains in milliseconds, so stop
 * once the pipes have been quiet for OUTPUT_QUIET_MS, and in any case after
 * OUTPUT_DRAIN_MAX_MS so a chatty job cannot hold the result back.
 */
const OUTPUT_QUIET_MS = 150;
const OUTPUT_DRAIN_MAX_MS = 1000;

/**
 * Stop collecting from a finished command's pipes without closing them: a
 * background job still writing to a closed pipe would die of SIGPIPE. The
 * data is read and dropped, and the pipes no longer keep Node alive.
 */
function detachStreams(proc: ChildProcess): void {
	for (const stream of [proc.stdout, proc.stderr]) {
		if (!stream || stream.destroyed) continue;
		stream.removeAllListeners('data');
		stream.on('data', () => {});
		(stream as {unref?: () => void}).unref?.();
	}
}

function signalGroups(proc: ChildProcess, signal: NodeJS.Signals): void {
	if (isWindows) {
		// Never taskkill a dead cmd.exe's pid: it may belong to another
		// process by now. Its leftovers are reached by their own pids.
		if (isShellAlive(proc)) signalProcessTree(proc, signal);
		for (const pid of liveWindowsOrphans(proc)) orphanOps.killTree(pid);
		return;
	}
	const command = sandboxedCommandGroup(proc);
	if (command !== undefined) {
		try {
			process.kill(-command, signal);
		} catch {
			// Already gone.
		}
	}
	signalProcessTree(proc, signal);
}

export interface BashExecutionState {
	executionId: string;
	command: string;
	outputPreview: string; // Last 150 chars for display
	fullOutput: string; // Complete output
	stderr: string; // Complete stderr
	isComplete: boolean;
	exitCode: number | null;
	error: string | null;
	/**
	 * Bytes written to stdout and stderr before the per-stream caps trimmed
	 * anything. Set on flush so the final tool-result cut can report the real
	 * size instead of the size of the retained head-and-tail window.
	 */
	totalBytes?: number;
	/** Bytes dropped by those caps. */
	omittedBytes?: number;
}

/**
 * One read from a background job. `output` and `stderr` are only the text
 * produced since the previous read, so a long-running server does not resend
 * its whole log on every `bash_output` call.
 */
export interface BashJobOutput {
	jobId: string;
	command: string;
	output: string;
	stderr: string;
	isComplete: boolean;
	exitCode: number | null;
	error: string | null;
}

/**
 * A bounded tail of a job's retained log for TUI inspection. Unlike
 * `BashJobOutput`, this is not tied to the `bash_output` cursor: text the model
 * already read is still available, and the status is always current.
 */
export interface BashJobRecentOutput extends BashJobOutput {
	/** True when stdout was longer than the returned tail. */
	outputTruncated: boolean;
	/** True when stderr was longer than the returned tail. */
	stderrTruncated: boolean;
}

/** One row of `/jobs` — enough to identify a job without a model turn. */
export interface BashJobInfo {
	jobId: string;
	command: string;
	isComplete: boolean;
	exitCode: number | null;
	error: string | null;
	startedAt: number;
	/** Set when the job completes, so its runtime stops growing. */
	endedAt: number | null;
	/** Milliseconds the job ran; frozen once it completes. */
	runtimeMs: number;
}

interface BackgroundJob {
	state: BashExecutionState;
	/** Absent when the spawn was refused before a process existed. */
	process?: ChildProcess;
	promise: Promise<BashExecutionState>;
	/** Character offsets already returned by readJobOutput(). */
	readStdout: number;
	readStderr: number;
	sessionId?: string;
	/** Wall-clock start, used for the `/jobs` runtime column. */
	startedAt: number;
	/** Set when the job completes so its runtime stops growing. */
	endedAt?: number;
}

interface ExecutionEntry {
	state: BashExecutionState;
	process: ChildProcess;
	intervalId: NodeJS.Timeout;
	resolve: (state: BashExecutionState) => void;
	/** Releases the stream collectors before a cancel resolves the result. */
	flushStreams: () => void;
	timeoutId?: NodeJS.Timeout;
	signal?: AbortSignal;
	abortListener?: () => void;
	cwdCaptureFile?: string;
	windowsCwdEpilogue?: string;
	jailTmp?: string;
	cleanupJailTmp?: () => void;
	releaseProtected?: () => void;
}

export class BashExecutor extends EventEmitter {
	private executions = new Map<string, ExecutionEntry>();
	// Background jobs. A running job is also in `executions`, so stopAll() and
	// killAll() reach it; completed jobs stay here until their output is read
	// or the retained-job cap drops them.
	private jobs = new Map<string, BackgroundJob>();
	// Process groups that outlive their execution entry: a cancelled command
	// still being stopped, and jobs a finished command left behind (`cmd &`).
	// stopAll() and killAll() reach these too.
	private stopping = new Map<ChildProcess, Promise<void>>();
	private leftovers = new Set<ChildProcess>();
	private leftoverPrune?: NodeJS.Timeout;
	// Run once a leftover group is gone: the jail's placeholder mounts must
	// outlive every process that could still write through them.
	private leftoverCleanups = new Map<ChildProcess, () => void>();
	// Windows: finished commands whose leftovers are still being looked up.
	// stopAll() waits for these; killAll() marks them to be killed on arrival.
	private orphanLookups = new Map<
		ChildProcess,
		{done: Promise<void>; killOnArrival: boolean}
	>();

	execute(
		command: string,
		options?: {
			timeoutMs?: number;
			signal?: AbortSignal;
			/**
			 * Keep the command running after the tool returns. No timeout is
			 * applied, the turn's AbortSignal is ignored, and the job is tracked
			 * until it exits or is killed so `bash_output`/`kill_bash` can reach it.
			 */
			background?: boolean;
			/** Session that owns the job, so closing the session can stop it. */
			sessionId?: string;
		},
	): {
		executionId: string;
		promise: Promise<BashExecutionState>;
	} {
		const executionId = randomUUID();
		const background = options?.background === true;

		const state: BashExecutionState = {
			executionId,
			command,
			outputPreview: '',
			fullOutput: '',
			stderr: '',
			isComplete: false,
			exitCode: null,
			error: null,
		};

		// Share the session cwd so bash and the file tools agree on relative paths.
		const cwd = getSafeSessionCwd();
		const sandbox = getAppConfig().sandbox === true;
		const mxc = isWindows && sandbox && getAppConfig().mxcSandbox === true;
		const projectRoot = sandbox
			? resolveJailRoot(getProjectRoot())
			: getProjectRoot();

		// Per-execution temp dir the jail can write to (compilers, mktemp, npm).
		// Cwd capture lives here too so it is not interpolated into `sh -c` and
		// does not land in the user's repo.
		let jailTmp: string | undefined;
		if (sandbox && (!isWindows || mxc)) {
			jailTmp = resolveJailRoot(mkdtempSync(join(tmpdir(), 'nc-sbx-')));
		}

		// The Windows shell is cmd.exe unless a non-standard ComSpec is set.
		// Only cmd can run the batch epilogue; other shells keep the old
		// behaviour (no capture) rather than breaking their command syntax.
		const windowsShell = isWindows
			? process.env.ComSpec || 'cmd.exe'
			: undefined;
		const captureCwd = windowsShell === undefined || isWindowsCmd(windowsShell);
		let windowsCwdEpilogue = '';
		if (windowsShell && captureCwd) {
			try {
				windowsCwdEpilogue = writeWindowsCwdEpilogue(executionId);
			} catch {
				// Best-effort: without the wrapper the cwd stays where it was.
			}
		}
		const cwdCaptureFile =
			captureCwd && (!isWindows || windowsCwdEpilogue)
				? join(jailTmp ?? tmpdir(), `nanocoder-cwd-${executionId}`)
				: undefined;
		// On Windows the epilogue is appended with `& call`, which leaves the
		// user's command byte-for-byte intact. A command with an unbalanced
		// quote (e.g. `echo "abc`) swallows that tail and echoes the temp path;
		// rare and harmless, so we don't parse the command to prevent it.
		const spawnCommand =
			cwdCaptureFile === undefined
				? command
				: isWindows
					? `${command} & call "${windowsCwdEpilogue}"`
					: // Blank line before the epilogue: a command ending in a trailing
						// backslash would otherwise line-continue into `__nc_ec=$?`.
						// Capture path is $NC_CWD_FILE so positional args stay empty.
						`${command}\n\n__nc_ec=$?\ncommand pwd -P > "$NC_CWD_FILE" 2>/dev/null\nexit $__nc_ec`;
		const childEnv = {
			...bashChildEnv(process.env, getAppConfig(), sandbox),
			...(cwdCaptureFile ? {NC_CWD_FILE: cwdCaptureFile} : {}),
			...(jailTmp ? {TMPDIR: jailTmp, TMP: jailTmp, TEMP: jailTmp} : {}),
		};

		let jailTmpCleaned = false;
		const cleanupJailTmp = () => {
			if (!jailTmp || jailTmpCleaned) return;
			jailTmpCleaned = true;
			try {
				if (existsSync(jailTmp)) {
					rmSync(jailTmp, {recursive: true, force: true});
				}
			} catch {
				// best-effort cleanup
			}
		};

		// bwrap only; seatbelt protects these paths by name.
		const guard =
			sandbox && platform === 'linux'
				? acquireProtectedMounts(projectRoot)
				: undefined;
		const releaseProtected = guard?.release;

		// Bounds the creation time of anything cmd.exe leaves behind (Windows).
		const spawnedAt = Date.now();
		let proc: ChildProcess;
		if (sandbox) {
			const planned = planBashSpawn({
				platform,
				sandbox: true,
				command,
				spawnCommand,
				cwd,
				projectRoot,
				tmpDir: jailTmp,
				hostTmp: resolveJailRoot(tmpdir()),
				protectedMounts: guard?.mounts,
				mxc:
					mxc && windowsShell
						? {
								shell: windowsShell,
								env: {...childEnv, ...shellEnv(windowsShell, spawnCommand)},
							}
						: undefined,
			});
			if ('error' in planned) {
				cleanupJailTmp();
				removeIfExists(windowsCwdEpilogue);
				releaseProtected?.();
				state.isComplete = true;
				state.error = planned.error;
				if (background) {
					this.jobs.set(executionId, {
						state,
						promise: Promise.resolve({...state}),
						readStdout: 0,
						readStderr: 0,
						sessionId: options?.sessionId,
						startedAt: Date.now(),
					});
					this.markJobFinished(executionId);
					this.pruneJobs();
				}
				this.emit('start', {...state});
				this.emit('complete', {...state});
				return {executionId, promise: Promise.resolve({...state})};
			}
			proc = spawnPlanned(planned, {cwd, env: childEnv});
		} else if (isWindows) {
			// cmd.exe parses the command line itself; without verbatim arguments
			// Node escapes each inner `"` as `\"`, which cmd does not understand.
			const shell = windowsShell ?? 'cmd.exe';
			proc = spawn(shell, shellArgs(shell, spawnCommand), {
				cwd,
				env: {...childEnv, ...shellEnv(shell, spawnCommand)},
				windowsVerbatimArguments: true,
				// Own console, so the UTF-8 code page set for the command does not
				// carry over to the user's terminal.
				windowsHide: true,
				// Close stdin so commands that wait for input get EOF.
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		} else {
			// codeql[js/shell-command-built-from-environment] -c script uses $NC_CWD_FILE; path is env, not argv
			// codeql[js/shell-command-constructed-from-input]
			proc = spawn('sh', ['-c', spawnCommand], {
				cwd,
				detached: true,
				env: childEnv,
				// Close stdin so commands that wait for input get EOF and fail fast
				// instead of hanging until the timeout.
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		}

		// Best-effort: a missed capture just leaves the cwd where it was.
		const applyCapturedCwd = () => {
			if (!cwdCaptureFile) return;
			try {
				if (existsSync(cwdCaptureFile)) {
					const captured = readFileSync(
						cwdCaptureFile,
						isWindows ? 'utf16le' : 'utf8',
					)
						.trim()
						.replace(/^\uFEFF/, '');
					// A garbled or since-deleted path must never move the session
					// cwd: file tools resolve relative paths against it as-is.
					// A background job finishes at an arbitrary later point, so
					// applying its cwd then would move the session under whatever
					// ran after the job started.
					if (captured && isDirectory(captured) && !background) {
						// Concurrent bash runs race here; last close wins, which is
						// fine since the session cwd is one shared value either way.
						setSessionCwd(captured);
					}
				}
			} catch {
				// Non-fatal: leave the session cwd where it was.
			} finally {
				removeIfExists(cwdCaptureFile);
				removeIfExists(windowsCwdEpilogue);
			}
		};

		// Background jobs keep a rolling latest window so `bash_output` can read
		// increments from a long-running server; foreground commands keep the
		// head plus the tail so the summary printed last survives the cap.
		const backgroundKeepLatest = background
			? {
					keepLatest: true,
					onTrim: (droppedChars: number) => {
						state.fullOutput = state.fullOutput.slice(droppedChars);
						const job = this.jobs.get(executionId);
						if (job) job.readStdout -= droppedChars;
					},
				}
			: undefined;
		const backgroundKeepLatestStderr = background
			? {
					keepLatest: true,
					onTrim: (droppedChars: number) => {
						state.stderr = state.stderr.slice(droppedChars);
						const job = this.jobs.get(executionId);
						if (job) job.readStderr -= droppedChars;
					},
				}
			: undefined;
		const stdoutCollector = makeStreamCollector(
			text => {
				state.fullOutput += text;
			},
			background ? STDOUT_TRUNCATION_NOTICE : stdoutTruncationNotice,
			backgroundKeepLatest,
		);
		const stderrCollector = makeStreamCollector(
			text => {
				state.stderr += text;
			},
			background ? STDERR_TRUNCATION_NOTICE : stderrTruncationNotice,
			backgroundKeepLatestStderr,
		);

		// Both streams are finished (or past their drain grace period) when the
		// command completes, so release whatever the collectors were holding
		// back: a dangling multi-byte character, or the omitted-byte notice and
		// rolling tail of a stream that passed the cap. `cancel()` flushes too,
		// so a timed-out or cancelled flood still reports where it ended rather
		// than returning a bare head with no notice.
		const flushStreams = () => {
			stdoutCollector.flush();
			stderrCollector.flush();
			state.totalBytes =
				stdoutCollector.totalBytes + stderrCollector.totalBytes;
			state.omittedBytes =
				stdoutCollector.omittedBytes + stderrCollector.omittedBytes;
			state.outputPreview = state.fullOutput.slice(-BASH_OUTPUT_PREVIEW_LENGTH);
		};

		// Collect output
		let lastOutputAt = 0;
		proc.stdout?.on('data', (data: Buffer) => {
			lastOutputAt = Date.now();
			stdoutCollector.collect(data);
			state.outputPreview = state.fullOutput.slice(-BASH_OUTPUT_PREVIEW_LENGTH);
			// Emit progress immediately when output is received
			// This ensures fast commands still show streaming output
			this.emit('progress', {...state});
		});

		proc.stderr?.on('data', (data: Buffer) => {
			lastOutputAt = Date.now();
			stderrCollector.collect(data);
			// Emit progress immediately when stderr is received
			this.emit('progress', {...state});
		});

		// Progress interval - emit updates every 500ms
		// Using unref() so this interval doesn't prevent Node.js from exiting
		// (important for tests and clean shutdown)
		const intervalId = setInterval(() => {
			this.emit('progress', {...state});
		}, INTERVAL_BASH_PROGRESS_MS);
		intervalId.unref();

		const promise = new Promise<BashExecutionState>((resolve, _reject) => {
			const entry: ExecutionEntry = {
				state,
				process: proc,
				intervalId,
				resolve,
				flushStreams,
				// A background job is meant to outlive the turn that started it,
				// so the turn's AbortSignal must not tear it down.
				signal: background ? undefined : options?.signal,
				cwdCaptureFile,
				windowsCwdEpilogue,
				jailTmp,
				cleanupJailTmp,
				releaseProtected,
			};

			const ms = options?.timeoutMs ?? TIMEOUT_BASH_DEFAULT_MS;
			// Background jobs have no timeout: a dev server or watcher is
			// supposed to keep running until kill_bash or shutdown.
			if (!background && ms > 0) {
				entry.timeoutId = setTimeout(() => {
					this.cancel(
						executionId,
						`Command timed out after ${formatTimeoutSeconds(ms)} seconds`,
					);
				}, ms);
				entry.timeoutId.unref();
			}

			if (entry.signal) {
				entry.abortListener = () => {
					this.cancel(executionId, 'Cancelled via AbortSignal');
				};

				entry.signal.addEventListener('abort', entry.abortListener, {
					once: true,
				});
				if (entry.signal.aborted) {
					process.nextTick(entry.abortListener);
				}
			}

			this.executions.set(executionId, entry);

			// Finish when the shell exits, not when every pipe holder does. A job
			// it backgrounded (`npm run dev &`) inherits stdout and keeps the
			// pipes open for its whole life, so waiting for `close` would block
			// until that job exits. Give the pipes a short grace period to drain
			// what the shell itself wrote, then stop collecting and leave the job
			// running; trackLeftovers() keeps it reachable for shutdown cleanup.
			let exitCode: number | null = null;
			let exitedAt: number | undefined;
			// Whether every pipe holder has let go. If not when the command
			// finishes, the shell left something running that inherited them.
			let pipesClosed = false;
			let graceTimer: NodeJS.Timeout | undefined;

			const finish = (code: number | null) => {
				if (graceTimer) clearTimeout(graceTimer);
				if (entry.timeoutId) clearTimeout(entry.timeoutId);
				if (entry.signal && entry.abortListener) {
					entry.signal.removeEventListener('abort', entry.abortListener);
				}

				// Only process if not already handled by cancel()
				if (!this.executions.has(executionId)) return;

				flushStreams();
				detachStreams(proc);

				// Persist `cd` only on a real completion, not a cancel/timeout.
				applyCapturedCwd();
				cleanupJailTmp();
				clearInterval(intervalId);
				this.trackLeftovers(
					proc,
					releaseProtected,
					pipesClosed
						? undefined
						: {spawnedAt, exitedAt: exitedAt ?? Date.now()},
				);
				state.isComplete = true;
				state.exitCode = code;
				this.markJobFinished(executionId);
				this.emit('complete', {...state});
				this.executions.delete(executionId);
				this.pruneJobs();
				resolve({...state});
			};

			proc.on('exit', (code: number | null) => {
				exitCode = code;
				const shellExitedAt = Date.now();
				exitedAt = shellExitedAt;
				const drain = () => {
					const now = Date.now();
					if (
						now - lastOutputAt < OUTPUT_QUIET_MS &&
						now - shellExitedAt < OUTPUT_DRAIN_MAX_MS
					) {
						graceTimer = setTimeout(drain, OUTPUT_QUIET_MS);
						return;
					}
					// Timers run before the I/O poll, so after a busy event loop
					// output can be waiting unread. setImmediate runs after the
					// poll, once it has been collected.
					setImmediate(() => finish(exitCode));
				};
				graceTimer = setTimeout(drain, OUTPUT_QUIET_MS);
			});

			proc.on('close', (code: number | null) => {
				pipesClosed = true;
				finish(exitCode ?? code);
			});

			proc.on('error', (error: Error) => {
				if (graceTimer) clearTimeout(graceTimer);
				if (entry.timeoutId) clearTimeout(entry.timeoutId);
				if (entry.signal && entry.abortListener) {
					entry.signal.removeEventListener('abort', entry.abortListener);
				}

				// Only process if not already handled by cancel()
				if (!this.executions.has(executionId)) return;

				flushStreams();

				applyCapturedCwd();
				cleanupJailTmp();
				clearInterval(intervalId);
				this.trackLeftovers(proc, releaseProtected);
				state.isComplete = true;
				state.error = error.message;
				this.markJobFinished(executionId);
				this.emit('complete', {...state});
				this.executions.delete(executionId);
				this.pruneJobs();
				resolve({...state}); // Resolve with error state instead of rejecting
			});
		});

		if (background) {
			this.jobs.set(executionId, {
				state,
				process: proc,
				promise,
				readStdout: 0,
				readStderr: 0,
				sessionId: options?.sessionId,
				startedAt: Date.now(),
			});
			this.pruneJobs();
		}

		// Emit initial state
		this.emit('start', {...state});

		return {executionId, promise};
	}

	cancel(executionId: string, reason = 'Cancelled by user'): boolean {
		const execution = this.executions.get(executionId);
		if (!execution) return false;

		clearInterval(execution.intervalId);
		if (execution.timeoutId) clearTimeout(execution.timeoutId);
		if (execution.signal && execution.abortListener) {
			execution.signal.removeEventListener('abort', execution.abortListener);
		}

		// A flood is exactly the kind of command that times out. Release the
		// collectors first so the result still carries the omitted-byte notice
		// and the command's ending, not just the first 5 MB of output.
		execution.flushStreams();

		// Destroy stdio streams to prevent them from keeping the event loop alive
		execution.process.stdout?.destroy();
		execution.process.stderr?.destroy();
		execution.process.stdin?.destroy();

		// No longer active, so a second cancel is a no-op. The result waits
		// until the process group is gone, though: a command that ignores
		// SIGTERM keeps running until the SIGKILL fallback, and reporting it
		// as stopped before then lets nanocoder move on, or exit, around it.
		this.executions.delete(executionId);
		void this.stop(execution.process).then(() => {
			// Drop the cwd temp files; a killed command must not move the session cwd.
			removeIfExists(execution.cwdCaptureFile);
			removeIfExists(execution.windowsCwdEpilogue);
			execution.cleanupJailTmp?.();
			execution.releaseProtected?.();
			execution.state.isComplete = true;
			execution.state.error = reason;
			this.markJobFinished(executionId);
			this.emit('complete', {...execution.state});

			// Resolve the promise with the cancelled state
			execution.resolve({...execution.state});
			this.pruneJobs();
		});
		return true;
	}

	/** Freeze a job's runtime at the moment it completes. */
	private markJobFinished(executionId: string): void {
		const job = this.jobs.get(executionId);
		if (job && job.endedAt === undefined) job.endedAt = Date.now();
	}

	/**
	 * Read the output a background job has produced since the previous read.
	 * The cursor advances, so a second call only returns new text. Returns
	 * undefined for an unknown or already-pruned job.
	 */
	readJobOutput(jobId: string): BashJobOutput | undefined {
		const job = this.jobs.get(jobId);
		if (!job) return undefined;
		const {state} = job;
		const output = state.fullOutput.slice(job.readStdout);
		const stderr = state.stderr.slice(job.readStderr);
		job.readStdout = state.fullOutput.length;
		job.readStderr = state.stderr.length;
		return {
			jobId,
			command: state.command,
			output,
			stderr,
			isComplete: state.isComplete,
			exitCode: state.exitCode,
			error: state.error,
		};
	}

	/**
	 * A bounded tail of the job's retained log plus its live status. This is
	 * independent of `readJobOutput()`'s cursor: startup output already handed
	 * to the model is still visible in `/jobs <id>`, new output appears as the
	 * job writes it, and peeking never consumes what the model has not read.
	 */
	peekJobOutput(jobId: string): BashJobRecentOutput | undefined {
		const job = this.jobs.get(jobId);
		if (!job) return undefined;
		const {state} = job;
		return {
			jobId,
			command: state.command,
			output: state.fullOutput.slice(-BASH_JOB_PEEK_OUTPUT_LIMIT),
			stderr: state.stderr.slice(-BASH_JOB_PEEK_OUTPUT_LIMIT),
			outputTruncated: state.fullOutput.length > BASH_JOB_PEEK_OUTPUT_LIMIT,
			stderrTruncated: state.stderr.length > BASH_JOB_PEEK_OUTPUT_LIMIT,
			isComplete: state.isComplete,
			exitCode: state.exitCode,
			error: state.error,
		};
	}

	/** Snapshot of every retained background job, running ones first. */
	listJobs(): BashJobInfo[] {
		return [...this.jobs.entries()]
			.map(([jobId, job]) => ({
				jobId,
				command: job.state.command,
				isComplete: job.state.isComplete,
				exitCode: job.state.exitCode,
				error: job.state.error,
				startedAt: job.startedAt,
				endedAt: job.endedAt ?? null,
				runtimeMs: (job.endedAt ?? Date.now()) - job.startedAt,
			}))
			.sort(
				(a, b) =>
					Number(a.isComplete) - Number(b.isComplete) ||
					a.startedAt - b.startedAt,
			);
	}

	/** How many background jobs are still running (for the status bar). */
	getRunningJobCount(): number {
		let count = 0;
		for (const job of this.jobs.values()) {
			if (!job.state.isComplete) count++;
		}
		return count;
	}

	/**
	 * Stop a background job and wait until its process group is gone. The job
	 * record is kept so a final `bash_output` still returns what it printed.
	 */
	async killJob(jobId: string): Promise<BashJobOutput | undefined> {
		const job = this.jobs.get(jobId);
		if (!job) return undefined;

		if (!job.state.isComplete) {
			const cancelled = this.cancel(jobId, 'Killed by user');
			if (cancelled) await job.promise;
		}

		return {
			jobId,
			command: job.state.command,
			output: '',
			stderr: '',
			isComplete: job.state.isComplete,
			exitCode: job.state.exitCode,
			error: job.state.error,
		};
	}

	/** Stop every background job owned by a session, e.g. when it closes. */
	async stopSessionJobs(sessionId: string): Promise<void> {
		const owned = [...this.jobs.entries()]
			.filter(([, job]) => job.sessionId === sessionId)
			.map(([id]) => id);
		await Promise.all(owned.map(id => this.killJob(id)));
	}

	/**
	 * Drop the oldest completed jobs once the retained-job cap is exceeded.
	 * Running jobs are never dropped; they are still in `executions`.
	 */
	private pruneJobs(): void {
		if (this.jobs.size <= BASH_BACKGROUND_MAX_RETAINED_JOBS) return;
		for (const [id, job] of this.jobs) {
			if (this.jobs.size <= BASH_BACKGROUND_MAX_RETAINED_JOBS) break;
			if (job.state.isComplete) this.jobs.delete(id);
		}
	}

	/**
	 * Stop everything this executor started that may still be running:
	 * active commands, cancelled ones still being stopped, and jobs a finished
	 * command left in its process group. Resolves once they are all gone.
	 */
	async stopAll(): Promise<void> {
		for (const id of this.getActiveExecutionIds()) {
			this.cancel(id);
		}
		// A command that just finished may not have its leftovers listed yet.
		await Promise.all(
			Array.from(this.orphanLookups.values(), lookup => lookup.done),
		);
		for (const proc of this.leftovers) {
			const cleanup = this.leftoverCleanups.get(proc);
			this.leftoverCleanups.delete(proc);
			void this.stop(proc).then(cleanup);
		}
		this.leftovers.clear();
		await Promise.all(this.stopping.values());
	}

	/**
	 * SIGKILL everything stopAll() would stop, synchronously. For process
	 * exit, where nothing can be awaited: a forced quit, or a shutdown that
	 * ran out of time before stopAll() finished.
	 */
	killAll(): void {
		const procs = [
			...Array.from(this.executions.values(), entry => entry.process),
			...this.stopping.keys(),
			...this.leftovers,
		];
		for (const proc of procs) {
			if (isGroupAlive(proc)) signalGroups(proc, 'SIGKILL');
		}
		// Nothing can wait for a lookup here. If the process lives on (killAll
		// outside an exit), kill what it finds as soon as it arrives.
		for (const lookup of this.orphanLookups.values()) {
			lookup.killOnArrival = true;
		}
		for (const entry of this.executions.values()) {
			entry.releaseProtected?.();
			removeIfExists(entry.cwdCaptureFile);
			removeIfExists(entry.windowsCwdEpilogue);
		}
		for (const cleanup of this.leftoverCleanups.values()) cleanup();
		this.leftoverCleanups.clear();
	}

	private stop(proc: ChildProcess): Promise<void> {
		const pending = this.stopping.get(proc);
		if (pending) return pending;
		const done = this.killProcessTree(proc).then(() => {
			this.stopping.delete(proc);
		});
		this.stopping.set(proc, done);
		return done;
	}

	/**
	 * Remember a finished command's process group if something in it is still
	 * running, such as a job it started with `cmd &`, so shutdown can stop it.
	 * Dead groups are pruned every second: once its last member exits, the
	 * group id can be reused by an unrelated process.
	 *
	 * On Windows, `heldPipes` says the command finished while something still
	 * held its output pipes: a process cmd.exe started inherits them, however
	 * the command redirects its output. Only then are cmd.exe's leftovers
	 * looked up, as the lookup takes a few hundred ms.
	 */
	private trackLeftovers(
		proc: ChildProcess,
		onGone?: () => void,
		heldPipes?: {spawnedAt: number; exitedAt: number},
	): void {
		if (isWindows && heldPipes && proc.pid !== undefined) {
			const lookup = {done: Promise.resolve(), killOnArrival: false};
			lookup.done = findWindowsOrphans(
				proc.pid,
				heldPipes.spawnedAt - ORPHAN_CLOCK_SLACK_MS,
				heldPipes.exitedAt + ORPHAN_CLOCK_SLACK_MS,
			).then(pids => {
				this.orphanLookups.delete(proc);
				windowsOrphans.set(proc, pids);
				if (lookup.killOnArrival) {
					if (isGroupAlive(proc)) signalGroups(proc, 'SIGKILL');
					onGone?.();
					return;
				}
				this.trackLeftovers(proc, onGone);
			});
			this.orphanLookups.set(proc, lookup);
			return;
		}
		if (!isGroupRunning(proc)) {
			onGone?.();
			return;
		}
		this.leftovers.add(proc);
		if (onGone) this.leftoverCleanups.set(proc, onGone);
		if (this.leftoverPrune) return;
		this.leftoverPrune = setInterval(() => {
			for (const leftover of this.leftovers) {
				if (isGroupRunning(leftover)) continue;
				this.leftovers.delete(leftover);
				this.leftoverCleanups.get(leftover)?.();
				this.leftoverCleanups.delete(leftover);
			}
			if (this.leftovers.size === 0) {
				clearInterval(this.leftoverPrune);
				this.leftoverPrune = undefined;
			}
		}, 1000);
		this.leftoverPrune.unref();
	}

	/**
	 * Terminate a spawned command and its descendants.
	 *
	 * On Unix the child is spawned `detached`, so it leads its own process
	 * group; signalling the negative PID reaches the whole group (the command
	 * plus anything it spawned). With the Linux jail on, the group bwrap
	 * started the command in is signalled too. On Windows the child is
	 * `cmd.exe`, so `taskkill /T` stops the program it started too.
	 *
	 * Sends SIGTERM first. If the process has not exited after a grace period
	 * (2 seconds), sends SIGKILL to guarantee termination even if SIGTERM is
	 * trapped or ignored. Resolves once the group is gone.
	 *
	 * The timers are not unref()ed: callers wait on this before reporting the
	 * command as stopped, so Node must not exit, or drop the SIGKILL, first.
	 */
	private killProcessTree(proc: ChildProcess): Promise<void> {
		if (!isGroupAlive(proc)) return Promise.resolve();

		// Initial SIGTERM
		signalGroups(proc, 'SIGTERM');

		return new Promise(resolve => {
			// Poll liveness every 50ms so cleanup triggers as soon as all
			// processes in the process group have exited. Every 4th poll
			// also looks past zombies nothing will reap.
			let polls = 0;
			const pollInterval = setInterval(() => {
				polls++;
				if (
					!isGroupAlive(proc) ||
					(polls % 4 === 0 && !hasRunningMember(proc))
				) {
					finish();
				}
			}, 50);

			// SIGKILL fallback after 2 seconds for anything that trapped or
			// ignored SIGTERM. Gate on liveness only, not proc.killed: Node sets
			// proc.killed on any successful proc.kill() call, including the
			// SIGTERM above.
			const sigkillTimer = setTimeout(() => {
				if (isGroupAlive(proc)) {
					signalGroups(proc, 'SIGKILL');
				} else {
					finish();
				}
			}, 2000);

			// Safety backstop: ensure cleanup runs even if a stubborn process
			// or zombie remains alive/unreaped after SIGKILL.
			const safetyTimer = setTimeout(finish, 10000);

			function finish() {
				clearInterval(pollInterval);
				clearTimeout(sigkillTimer);
				clearTimeout(safetyTimer);
				resolve();
			}
		});
	}

	/**
	 * Get the temporary jail directory path for an active execution, if sandboxed.
	 */
	getJailTmp(executionId: string): string | undefined {
		return this.executions.get(executionId)?.jailTmp;
	}

	getState(executionId: string): BashExecutionState | undefined {
		const execution = this.executions.get(executionId);
		if (execution) return {...execution.state};
		// A completed background job is no longer an active execution, but its
		// final state is still worth showing.
		const job = this.jobs.get(executionId);
		return job ? {...job.state} : undefined;
	}

	hasActiveExecutions(): boolean {
		return this.executions.size > 0;
	}

	/**
	 * Whether the execution is a background job. Background jobs stay in the
	 * active-execution map while running (so the shutdown machinery can reach
	 * them), but the TUI's Escape handler must not cancel them: they are meant
	 * to outlive the turn that started them.
	 */
	isBackgroundJob(executionId: string): boolean {
		return this.jobs.has(executionId);
	}

	getActiveExecutionIds(): string[] {
		return Array.from(this.executions.keys());
	}
}

// Singleton instance for app-wide use
export const bashExecutor = new BashExecutor();

// Each command leads its own process group (or, on Windows, its own tree), so
// it outlives nanocoder unless stopped on the way out. Priority 12: after the
// plain-run and daemon handlers (10) abort their runs, which stops those
// commands through their AbortSignals.
getShutdownManager().register({
	name: 'bash-executor',
	priority: 12,
	handler: () => bashExecutor.stopAll(),
});
process.on('exit', () => {
	bashExecutor.killAll();
});
