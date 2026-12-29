/**
 * Daemon lockfile. Stores the PID, IPC socket path, and start time so the
 * TUI can find the daemon and `nanocoder daemon status` can tell whether
 * one is running.
 *
 * Atomicity: writes go to a sibling `*.tmp` file and rename in place, so a
 * partially-written lockfile is never observable.
 *
 * Stale detection: a lockfile pointing at a dead PID, or at an IPC endpoint
 * nothing listens on (the PID may have been reused), is reaped on first
 * read by any caller that cares (start, status).
 *
 * See `agents/2026-05-20-skills-unification-plan.md` step 19.
 */

import {createHash, randomBytes} from 'node:crypto';
import {existsSync, mkdirSync} from 'node:fs';
import {
	open as openFile,
	readFile,
	rename,
	stat,
	unlink,
	writeFile,
} from 'node:fs/promises';
import {createConnection} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join, posix} from 'node:path';
import {ensureNanocoderGitignore} from '@/utils/fs/ensure-nanocoder-gitignore';

const UNREADABLE_LOCKFILE_GRACE_MS = 2000;

/**
 * How long a claim may go without a socket path. Far longer than a boot takes,
 * so one this old belongs to a start that died, whoever has its PID now.
 */
const STARTUP_CLAIM_MAX_AGE_MS = 5 * 60 * 1000;

export interface DaemonLock {
	pid: number;
	socketPath: string;
	startedAt: number;
	projectRoot: string;
	/** CI investigation trust level the daemon was started with. Optional:
	 * absent in lockfiles written by older daemons. */
	ciTrustLevel?: string;
}

export function getLockfilePath(projectRoot: string): string {
	return join(projectRoot, '.nanocoder', 'daemon.json');
}

/** Short, stable per-project discriminator for socket and pipe names. */
function projectHash(projectRoot: string): string {
	return createHash('sha256').update(projectRoot).digest('hex').slice(0, 10);
}

/**
 * Bytes available in `sockaddr_un.sun_path`. A path of exactly this length
 * still binds (macOS carries an explicit `sun_len`, Linux tolerates an
 * unterminated path), so the check downstream is `>`, not `>=`.
 */
function sunPathCapacity(platform: string): number {
	return platform === 'darwin' ? 104 : 108;
}

/**
 * Pure resolver behind {@link getSocketPath}. `platform` and `tmpDir` are
 * parameters rather than reads of `process.platform` / `os.tmpdir()` so every
 * branch is exercisable from any OS - CI only runs Linux, and the interesting
 * branches are the macOS and Windows ones.
 */
export function resolveSocketPath(
	projectRoot: string,
	platform: string,
	tmpDir: string,
): string {
	if (platform === 'win32') {
		// Node's net.createServer().listen(path) on Windows requires the
		// `\\.\pipe\` prefix to bind a named pipe. The hash keeps each
		// project's pipe in its own slot of the global pipe namespace.
		return `\\\\.\\pipe\\nanocoder-daemon-${projectHash(projectRoot)}`;
	}

	// posix.join rather than join: on a non-Windows target the separator is
	// always '/', and this keeps the resolver honest when `platform` is
	// injected by a test running on Windows.
	const projectSock = posix.join(projectRoot, '.nanocoder', 'daemon.sock');
	const capacity = sunPathCapacity(platform);
	if (Buffer.byteLength(projectSock) <= capacity) return projectSock;

	// Over capacity, libuv does not fail - it silently truncates the path to
	// `capacity` bytes. The daemon then reports a socket it never bound, its
	// own stale-socket cleanup misses the real file, and two projects sharing
	// a `capacity`-byte prefix collide on one socket. So the moment the
	// project-local path is too long we stop carrying the unbounded
	// projectRoot into the socket name at all, and hash it instead.
	const name = `nanocoder-daemon-${projectHash(projectRoot)}.sock`;
	const tmpSock = posix.join(tmpDir, name);
	if (Buffer.byteLength(tmpSock) <= capacity) return tmpSock;

	// A long TMPDIR can push even the hashed name over the limit, which would
	// put us right back in truncation territory. `/tmp` plus a fixed-length
	// name is 37 bytes, so this last resort always fits.
	return posix.join('/tmp', name);
}

/**
 * IPC endpoint path. Unix-like: a project-local AF_UNIX socket file, or a
 * hashed name under the temp dir when the project-local path would exceed
 * `sockaddr_un.sun_path`. Windows: a named pipe whose name embeds a hash of
 * the project root so multiple projects each get their own pipe namespace.
 * The path is stored verbatim in the lockfile, so clients read it back
 * regardless of platform.
 */
export function getSocketPath(projectRoot: string): string {
	return resolveSocketPath(projectRoot, process.platform, tmpdir());
}

export async function readLockfile(
	projectRoot: string,
): Promise<DaemonLock | null> {
	const path = getLockfilePath(projectRoot);
	if (!existsSync(path)) return null;
	try {
		const raw = await readFile(path, 'utf-8');
		const parsed = JSON.parse(raw) as DaemonLock;
		if (
			typeof parsed.pid !== 'number' ||
			!Number.isInteger(parsed.pid) ||
			parsed.pid <= 0 ||
			typeof parsed.socketPath !== 'string' ||
			typeof parsed.startedAt !== 'number'
		) {
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

export async function writeLockfile(lock: DaemonLock): Promise<void> {
	await ensureNanocoderGitignore(lock.projectRoot);

	const path = getLockfilePath(lock.projectRoot);
	mkdirSync(dirname(path), {recursive: true});

	const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;

	await writeFile(tmp, JSON.stringify(lock, null, 2), 'utf-8');
	await rename(tmp, path);
}

/**
 * Take the lockfile before the daemon does its slow startup work.
 *
 * `writeLockfile` replaces whatever is there, so it cannot arbitrate between
 * two `startDaemon` calls that both read "nothing running" before either has
 * written. `open(path, 'wx')` is the arbitration: the kernel creates the file
 * for exactly one caller, and the loser gets EEXIST instead of a raw
 * `listen EADDRINUSE` from the IPC server several hundred milliseconds later
 *
 * The file is written with an empty `socketPath` because the endpoint cannot
 * exist yet. `claimLockfileIfLive` and `readLiveLockfile` treat that as a
 * startup in progress, not as a stale daemon; the claimant rewrites it with
 * the real path once the IPC server is listening.
 *
 * Returns false when another caller holds the claim.
 */
async function claimLockfile(lock: DaemonLock): Promise<boolean> {
	await ensureNanocoderGitignore(lock.projectRoot);

	const path = getLockfilePath(lock.projectRoot);
	mkdirSync(dirname(path), {recursive: true});

	let handle: Awaited<ReturnType<typeof openFile>>;
	try {
		handle = await openFile(path, 'wx');
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
		throw err;
	}

	try {
		await handle.writeFile(JSON.stringify(lock, null, 2), 'utf-8');
	} finally {
		await handle.close();
	}
	return true;
}

/**
 * `claimLockfile`, waiting out an unreadable lockfile. That is either a claim
 * another start is writing right now or debris, and only its age tells them
 * apart, so a start that finds a fresh one has to look again.
 */
export async function claimLockfileOrFindHolder(
	lock: DaemonLock,
): Promise<{claimed: boolean; holder: DaemonLock | null}> {
	const deadline = Date.now() + UNREADABLE_LOCKFILE_GRACE_MS + 1000;
	for (;;) {
		if (await claimLockfile(lock)) return {claimed: true, holder: null};
		const holder = await claimLockfileIfLive(lock.projectRoot);
		if (holder || Date.now() > deadline) return {claimed: false, holder};
		await new Promise(resolve => setTimeout(resolve, 50));
	}
}

/**
 * Describe the daemon that holds the claim, for the "already running" error.
 *
 * The claim may have been taken moments ago by a start that has not reached
 * its IPC listen yet, so `socketPath` can still be empty. Reporting the claim
 * as live is what stops a second start from deleting it and starting a
 * second daemon over the socket the first is about to bind. A claim is only
 * reaped when its PID is gone, which is the same rule `readLiveLockfile`
 * applies to a written lockfile.
 */
export async function claimLockfileIfLive(
	projectRoot: string,
): Promise<DaemonLock | null> {
	const lock = await readLockfile(projectRoot);
	if (!lock) {
		await reapUnreadableLockfileIfStale(projectRoot);
		return null;
	}
	// A claim with no socket path yet is live as long as its process is, until
	// it is too old to still be starting.
	const startingUp = lock.socketPath === '';
	if (
		!isProcessAlive(lock.pid) ||
		(startingUp && isExpiredClaim(lock)) ||
		(!startingUp && (await isIpcEndpointGone(lock.socketPath)))
	) {
		await removeLockfile(projectRoot, lock.pid);
		return null;
	}
	return lock;
}

/**
 * Remove the lockfile. When `expectedPid` is provided, the lockfile is only
 * removed if its recorded PID matches, preventing an exiting daemon or stale
 * lockfile reap from deleting a successor daemon's lockfile.
 */
export async function removeLockfile(
	projectRoot: string,
	expectedPid?: number,
): Promise<void> {
	const path = getLockfilePath(projectRoot);
	try {
		if (expectedPid !== undefined) {
			const current = await readLockfile(projectRoot);
			if (!current || current.pid !== expectedPid) {
				return;
			}
		}
		await unlink(path);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code !== 'ENOENT') throw err;
	}
}

/**
 * Probe whether the PID in the lockfile is still alive. Uses signal 0 so
 * no signal is actually delivered - the kernel just reports whether
 * sending would have been allowed.
 */
export function isProcessAlive(pid: number): boolean {
	// pid 0 / negative are special to kill(2) (process group / every process).
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		// EPERM means a process is there but we can't signal it (still alive)
		if (code === 'EPERM') return true;
		return false;
	}
}

/**
 * Is the daemon's IPC endpoint gone? A recycled PID says nothing about the
 * daemon, but the endpoint is per project. Only a missing or refused endpoint
 * proves the lockfile is stale; a timeout or any other error is "unknown" and
 * must not be read as "gone".
 */
function isIpcEndpointGone(
	socketPath: string,
	timeoutMs = 1000,
): Promise<boolean> {
	return new Promise(resolve => {
		const socket = createConnection(socketPath);
		const finish = (gone: boolean) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(gone);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		socket.once('connect', () => finish(false));
		socket.once('error', err => {
			const code = (err as NodeJS.ErrnoException).code;
			finish(code === 'ENOENT' || code === 'ECONNREFUSED');
		});
	});
}

function isExpiredClaim(lock: DaemonLock): boolean {
	return Date.now() - lock.startedAt > STARTUP_CLAIM_MAX_AGE_MS;
}

/**
 * Remove a lockfile that exists but cannot be parsed as a valid lock.
 * A grace period avoids deleting a file that is being written by a legacy
 * or in-progress non-atomic claim. Current writes are atomic (tmp+rename),
 * so an unreadable final-path lockfile is normally stale or manual debris.
 */
async function reapUnreadableLockfileIfStale(
	projectRoot: string,
	graceMs = UNREADABLE_LOCKFILE_GRACE_MS,
): Promise<void> {
	const path = getLockfilePath(projectRoot);
	let fileStat;
	try {
		fileStat = await stat(path);
	} catch {
		return;
	}
	if (Date.now() - fileStat.mtimeMs < graceMs) {
		return;
	}
	try {
		await unlink(path);
	} catch {
		// Best-effort: leave the file for the next attempt rather than
		// turning stale-lock cleanup into a hard start failure.
	}
}

/**
 * Read the lockfile and verify the daemon is actually running. Removes
 * stale lockfiles as a side effect so subsequent `daemon start` calls
 * have a clean slate.
 *
 * A live PID alone is not enough, because the OS reuses PIDs after a crash
 * or reboot: the IPC endpoint must still exist too. `verifyIpc: false`
 * checks the PID only, for callers waiting on a daemon that is shutting
 * down (its endpoint closes before the process exits).
 */
export async function readLiveLockfile(
	projectRoot: string,
	{verifyIpc = true}: {verifyIpc?: boolean} = {},
): Promise<DaemonLock | null> {
	const lock = await readLockfile(projectRoot);
	if (!lock) {
		await reapUnreadableLockfileIfStale(projectRoot);
		return null;
	}
	// A claim with no socket path yet is a start that has not reached its IPC
	// listen; its endpoint does not exist and must not be read as "gone".
	// Reaping it here would delete the claim of a daemon that is starting.
	const startingUp = lock.socketPath === '';
	if (
		!isProcessAlive(lock.pid) ||
		(startingUp && isExpiredClaim(lock)) ||
		(verifyIpc && !startingUp && (await isIpcEndpointGone(lock.socketPath)))
	) {
		await removeLockfile(projectRoot, lock.pid);
		return null;
	}
	return lock;
}
