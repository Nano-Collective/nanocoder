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
import {open, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import {createConnection} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname, join, posix} from 'node:path';
import {ensureNanocoderGitignore} from '@/utils/fs/ensure-nanocoder-gitignore';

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

const LOCK_BOOT_GRACE_MS = 5000;

async function writeLockExclusive(
	path: string,
	lock: DaemonLock,
): Promise<boolean> {
	try {
		const fh = await open(path, 'wx');
		try {
			await fh.writeFile(JSON.stringify(lock, null, 2), 'utf-8');
		} finally {
			await fh.close();
		}
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
			return false;
		}
		throw err;
	}
}

/**
 * Atomically claim the daemon lockfile via O_EXCL (`wx`) before booting slow
 * subsystems (watcher, IPC server). Returns `null` when this caller acquired
 * the lock, or the existing live `DaemonLock` when another daemon is already
 * starting or running. Stale lockfiles are reaped automatically.
 */
export async function acquireLockfile(
	lock: DaemonLock,
): Promise<DaemonLock | null> {
	await ensureNanocoderGitignore(lock.projectRoot);

	const path = getLockfilePath(lock.projectRoot);
	mkdirSync(dirname(path), {recursive: true});

	if (await writeLockExclusive(path, lock)) {
		return null;
	}

	const existing = await readLockfile(lock.projectRoot);
	if (existing) {
		const alive = isProcessAlive(existing.pid);
		if (alive) {
			const recentlyStarted =
				Date.now() - existing.startedAt < LOCK_BOOT_GRACE_MS;
			if (recentlyStarted || !(await isIpcEndpointGone(existing.socketPath))) {
				return existing;
			}
		}
		await removeLockfile(lock.projectRoot, existing.pid);
	} else {
		// Malformed or empty lockfile left by a crashed write.
		await removeLockfile(lock.projectRoot);
	}

	if (await writeLockExclusive(path, lock)) {
		return null;
	}

	// Another concurrent caller beat us to the retry; return its lock record.
	return (await readLockfile(lock.projectRoot)) ?? lock;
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
export function isIpcEndpointGone(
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
	if (!lock) return null;
	if (
		!isProcessAlive(lock.pid) ||
		(verifyIpc && (await isIpcEndpointGone(lock.socketPath)))
	) {
		await removeLockfile(projectRoot, lock.pid);
		return null;
	}
	return lock;
}
