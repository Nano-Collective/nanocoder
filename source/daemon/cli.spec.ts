import {type ChildProcess, spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {loadPreferences, resetPreferencesCache, savePreferences} from '@/config/preferences';
import {ensureDirectoryTrust, isDirectoryTrusted} from '@/config/trust/directory-trust';
import {
	describeProjectTrust,
	TRUST_FINGERPRINT_VERSION,
} from '@/config/trust/project-trust';
import {CONFIG_AUTO_FIX_WARNING, runDaemonCli} from './cli';
import {projectHash, systemdUnitPath} from './install';
import {DaemonIpcServer} from './ipc';
import {
	getLockfilePath,
	getSocketPath,
	readLockfile,
	removeLockfile,
	writeLockfile,
} from './lockfile';

console.log(`\ncli.spec.ts`);

const TAIL_BYTES = 64 * 1024;

async function tempProject(logContent?: string): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'daemon-cli-'));
	await mkdir(join(root, '.nanocoder'), {recursive: true});
	if (logContent !== undefined) {
		await writeFile(join(root, '.nanocoder', 'daemon.log'), logContent, 'utf-8');
	}
	return root;
}

/**
 * `start`'s directory-trust gate reads/writes preferences through the real
 * `@/config/preferences` module (there's no deps-injection seam for it, unlike
 * `launchDaemon`), so these tests point `NANOCODER_CONFIG_DIR` at a scratch
 * directory rather than touching whatever preferences file the machine
 * running the suite already has.
 */
async function withIsolatedPreferences<T>(fn: () => Promise<T>): Promise<T> {
	const configDir = await mkdtemp(join(tmpdir(), 'daemon-cli-prefs-'));
	const previous = process.env.NANOCODER_CONFIG_DIR;
	process.env.NANOCODER_CONFIG_DIR = configDir;
	resetPreferencesCache();
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env.NANOCODER_CONFIG_DIR;
		else process.env.NANOCODER_CONFIG_DIR = previous;
		resetPreferencesCache();
		await rm(configDir, {recursive: true, force: true});
	}
}

const ipcServers: DaemonIpcServer[] = [];

test.afterEach.always(async () => {
	await Promise.all(ipcServers.splice(0).map(server => server.stop()));
});

/**
 * Listen on the project's IPC endpoint, as a daemon does before it writes
 * its lockfile. A live pid alone no longer makes a lockfile count as live.
 */
async function listenOnSocket(
	projectRoot: string,
	handlers: ConstructorParameters<typeof DaemonIpcServer>[1] = {
		listSubscriptions: () => [],
	},
): Promise<DaemonIpcServer> {
	const server = new DaemonIpcServer(getSocketPath(projectRoot), handlers);
	await server.start();
	ipcServers.push(server);
	return server;
}

/**
 * Stub launcher matching the real daemon's behavior just enough for
 * `start`'s `waitForLockfile` poll to succeed: it listens on the project
 * socket and writes a lockfile pointing at this test process's own pid,
 * which `isProcessAlive` will find alive.
 */
function stubLaunchDaemon(projectRoot: string): ChildProcess {
	void listenOnSocket(projectRoot).then(() =>
		writeLockfile({
			pid: process.pid,
			socketPath: getSocketPath(projectRoot),
			startedAt: Date.now(),
			projectRoot,
		}),
	);
	return {} as unknown as ChildProcess;
}

test.serial('logs reports when no daemon log exists', async t => {
	const root = await tempProject();
	try {
		const result = await runDaemonCli('logs', {projectRoot: root});
		t.is(result.exitCode, 0);
		t.is(result.output, 'No daemon log yet.');
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('logs returns the whole log when it is smaller than the tail window', async t => {
	const content = 'first line\nsecond line\n';
	const root = await tempProject(content);
	try {
		const result = await runDaemonCli('logs', {projectRoot: root});
		t.is(result.exitCode, 0);
		t.is(result.output, content);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('logs returns only the tail of a large log', async t => {
	const line = `${'x'.repeat(99)}\n`;
	const lines = Math.ceil((TAIL_BYTES * 3) / line.length);
	const content = `${Array.from({length: lines}, (_, i) => `${i} ${line}`).join('')}last line\n`;
	const root = await tempProject(content);
	try {
		const result = await runDaemonCli('logs', {projectRoot: root});
		t.is(result.exitCode, 0);
		t.true(result.output.endsWith('last line\n'));
		const bytes = Buffer.byteLength(result.output, 'utf-8');
		t.true(bytes <= TAIL_BYTES);
		t.true(bytes > TAIL_BYTES / 2);
		t.true(result.output.length < content.length);
		t.false(result.output.startsWith('0 '));
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('logs keeps the tail intact when the log holds multi-byte characters', async t => {
	const line = `${'é'.repeat(60)}\n`;
	const lines = Math.ceil((TAIL_BYTES * 2) / Buffer.byteLength(line, 'utf-8'));
	const content = `${Array.from({length: lines}, () => line).join('')}last line\n`;
	const root = await tempProject(content);
	try {
		const result = await runDaemonCli('logs', {projectRoot: root});
		t.is(result.exitCode, 0);
		t.true(result.output.endsWith('last line\n'));
		t.false(result.output.includes('�'));
		const bytes = Buffer.byteLength(result.output, 'utf-8');
		t.true(bytes <= TAIL_BYTES);
		// A byte offset applied to a decoded string would cut far past the window.
		t.true(bytes > TAIL_BYTES / 2);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('logs keeps the tail when the window holds no line break', async t => {
	const content = `${'é'.repeat(100_000)}\n`;
	const root = await tempProject(content);
	try {
		const result = await runDaemonCli('logs', {projectRoot: root});
		t.is(result.exitCode, 0);
		t.not(result.output, '');
		const bytes = Buffer.byteLength(result.output, 'utf-8');
		t.true(bytes > TAIL_BYTES / 2);
		t.true(bytes <= TAIL_BYTES);
		t.false(result.output.includes('�'));
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('logs keeps the tail when the first line break sits late in the window', async t => {
	// One oversized log line runs past the start of the window, so the first
	// line break is thousands of bytes in. Realigning to it would return only
	// the handful of bytes that follow.
	const content = `${'a'.repeat(200_000)}${'x'.repeat(60_000)}\ntail line\n`;
	const root = await tempProject(content);
	try {
		const result = await runDaemonCli('logs', {projectRoot: root});
		t.is(result.exitCode, 0);
		t.true(result.output.endsWith('tail line\n'));
		const bytes = Buffer.byteLength(result.output, 'utf-8');
		t.true(bytes > TAIL_BYTES / 2);
		t.true(bytes <= TAIL_BYTES);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('logs keeps every line when the window opens on a line boundary', async t => {
	const line = `${'z'.repeat(63)}\n`;
	const content = line.repeat(2000);
	const root = await tempProject(content);
	try {
		const result = await runDaemonCli('logs', {projectRoot: root});
		t.is(result.exitCode, 0);
		t.is(result.output.split('\n').filter(Boolean).length, TAIL_BYTES / 64);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('logs starts the tail on a line boundary', async t => {
	const line = `${'y'.repeat(120)}\n`;
	const lines = Math.ceil((TAIL_BYTES * 2) / line.length);
	const content = Array.from({length: lines}, () => line).join('');
	const root = await tempProject(content);
	try {
		const result = await runDaemonCli('logs', {projectRoot: root});
		t.is(result.exitCode, 0);
		const entries = result.output.split('\n').filter(Boolean);
		t.true(entries.length > TAIL_BYTES / 121 / 2);
		for (const entry of entries) {
			t.is(entry.length, 120);
		}
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

// ============================================================================
// start: directory-trust gate. The daemon loads and executes skills
// unattended (headless mode, no confirmation prompts), so it must refuse to
// boot in a directory the user hasn't trusted.
// ============================================================================

test.serial(
	'start refuses to boot in an untrusted directory and never spawns the launcher',
	async t => {
		const root = await tempProject();
		try {
			await withIsolatedPreferences(async () => {
				let launched = false;
				const result = await runDaemonCli('start', {
					projectRoot: root,
					launchDaemon: () => {
						launched = true;
						return stubLaunchDaemon(root);
					},
				});
				t.is(result.exitCode, 1);
				t.regex(result.output, /not trusted/i);
				t.false(launched, 'an untrusted directory must never spawn the daemon');
			});
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	},
);

test.serial(
	'start boots normally when the directory is already trusted',
	async t => {
		const root = await tempProject();
		try {
			await withIsolatedPreferences(async () => {
				savePreferences({
					trustedDirectories: [
						{
							path: root,
							fingerprint: describeProjectTrust(root).fingerprint,
							fingerprintVersion: TRUST_FINGERPRINT_VERSION,
						},
					],
				});
				let launched = false;
				const result = await runDaemonCli('start', {
					projectRoot: root,
					launchDaemon: projectRoot => {
						launched = true;
						return stubLaunchDaemon(projectRoot);
					},
				});
				t.true(launched);
				t.is(result.exitCode, 0);
				t.regex(result.output, /Daemon started/);
			});
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	},
);

test.serial(
	'start --trust-directory bypasses the check without persisting trust',
	async t => {
		const root = await tempProject();
		try {
			await withIsolatedPreferences(async () => {
				let launched = false;
				const result = await runDaemonCli('start', {
					projectRoot: root,
					trustDirectory: true,
					launchDaemon: projectRoot => {
						launched = true;
						return stubLaunchDaemon(projectRoot);
					},
				});
				t.true(launched);
				t.is(result.exitCode, 0);
				t.false(
					isDirectoryTrusted(root, loadPreferences()),
					'--trust-directory is a one-shot bypass and must not persist',
				);
			});
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	},
);

test.serial(
	'start with NANOCODER_TRUST_DIRECTORY=1 trusts and persists, then boots',
	async t => {
		const root = await tempProject();
		process.env.NANOCODER_TRUST_DIRECTORY = '1';
		try {
			await withIsolatedPreferences(async () => {
				let launched = false;
				const result = await runDaemonCli('start', {
					projectRoot: root,
					launchDaemon: projectRoot => {
						launched = true;
						return stubLaunchDaemon(projectRoot);
					},
				});
				t.true(launched);
				t.is(result.exitCode, 0);
				t.true(
					isDirectoryTrusted(root, loadPreferences()),
				);
			});
		} finally {
			delete process.env.NANOCODER_TRUST_DIRECTORY;
			await rm(root, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// status: no lockfile / stale lockfile / live lockfile. The three states the
// CLI can encounter at runtime, each with a distinct output line.
// ============================================================================

test.serial('status reports not running when there is no lockfile', async t => {
	const root = await tempProject();
	try {
		const result = await runDaemonCli('status', {projectRoot: root});
		t.is(result.exitCode, 0);
		t.is(result.output, 'Not running.');
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('status cleans a stale lockfile and reports the previous pid', async t => {
	const root = await tempProject();
	try {
		// Pick a pid unambiguously past any pid_max (Linux/macOS cap at
		// 2^22 = 4_194_304; 99_999_999 is what the sibling lockfile test
		// uses for the same reason).
		await writeLockfile({
			pid: 99_999_999,
			socketPath: '/tmp/stale.sock',
			startedAt: Date.now(),
			projectRoot: root,
		});

		const result = await runDaemonCli('status', {projectRoot: root});

		t.is(result.exitCode, 0);
		t.regex(result.output, /Stale lockfile cleaned \(was pid 99999999\)/);
		// Side effect: stale lockfile must be gone after status runs. Use
		// getLockfilePath so the test stays in sync with future renames —
		// the previous hardcoded `daemon.lock` filename never existed on
		// disk and made the assertion vacuous.
		t.false(existsSync(getLockfilePath(root)));
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial(
	'status reports the live pid, socket, and uptime when the daemon is running',
	async t => {
		const root = await tempProject();
		try {
			// Stub the daemon with this process's own pid and a real listener
			// on its socket. Matches what stubLaunchDaemon does for `start`.
			await listenOnSocket(root);
			await writeLockfile({
				pid: process.pid,
				socketPath: getSocketPath(root),
				startedAt: Date.now() - 5_000,
				projectRoot: root,
			});

			const result = await runDaemonCli('status', {projectRoot: root});

			t.is(result.exitCode, 0);
			t.regex(result.output, /Running\. pid /);
			t.regex(result.output, new RegExp(`pid ${process.pid}`));
			t.true(result.output.includes(`socket ${getSocketPath(root)}`));
			t.regex(result.output, /uptime 5s/);
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	},
);

// A live pid is not proof of a daemon: the OS reuses pids after a crash or
// reboot. Nothing listening on the recorded socket means the lockfile is stale.
test.serial(
	'status reports a stale lockfile when the pid is alive but nothing listens on the socket',
	async t => {
		const root = await tempProject();
		try {
			await writeLockfile({
				pid: process.pid,
				socketPath: getSocketPath(root),
				startedAt: Date.now() - 5_000,
				projectRoot: root,
			});

			const result = await runDaemonCli('status', {projectRoot: root});

			t.is(result.exitCode, 0);
			t.regex(result.output, /Stale lockfile cleaned/);
			t.false(existsSync(getLockfilePath(root)));
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	},
);

// `savePreferences` swallows write errors, so `persisted: true` used to be a
// claim the code could not back: `start` printed "Marked ... as trusted" even
// when nothing reached disk, and the very next boot refused a directory the
// user had just been told was trusted.
test.serial(
	'ensureDirectoryTrust does not claim a persisted entry when the write fails',
	t => {
		process.env.NANOCODER_TRUST_DIRECTORY = '1';
		try {
			const result = ensureDirectoryTrust('/tmp/untrusted-project', false, {
				loadPreferences: () => ({trustedDirectories: []}),
				savePreferences: () => false,
			});
			t.true(result.trusted, 'the env var still bypasses the gate');
			t.false(result.persisted, 'a failed write must not report a persisted trust');
			t.true(
				result.persistFailed,
				'a failed write is reported distinctly from the bypass paths',
			);
		} finally {
			delete process.env.NANOCODER_TRUST_DIRECTORY;
		}
	},
);

test.serial(
	'start warns instead of announcing a trust it could not save',
	async t => {
		const root = await tempProject();
		const blocker = join(root, 'config-blocker');
		await writeFile(blocker, 'not a directory');
		const previousConfigDir = process.env.NANOCODER_CONFIG_DIR;
		// A config dir whose parent is a file: writing the preferences JSON must
		// fail, which is the read-only-config / full-disk case the warning exists
		// for. Recomputed per call, so `resetPreferencesCache` is enough.
		process.env.NANOCODER_CONFIG_DIR = join(blocker, 'sub');
		process.env.NANOCODER_TRUST_DIRECTORY = '1';
		resetPreferencesCache();
		const warnings: string[] = [];
		const logged: string[] = [];
		const originalWarn = console.warn;
		const originalLog = console.log;
		console.warn = (message?: unknown) => warnings.push(String(message));
		console.log = (message?: unknown) => logged.push(String(message));
		try {
			const result = await runDaemonCli('start', {
				projectRoot: root,
				launchDaemon: () => null,
			});
			t.is(result.exitCode, 1);
			t.false(
				logged.some(message => message.includes('Marked')),
				'a failed write must not be announced as a saved trust',
			);
			t.true(
				warnings.some(message => message.includes('Could not save trust')),
				`expected a save-failure warning, got ${JSON.stringify(warnings)}`,
			);
		} finally {
			console.warn = originalWarn;
			console.log = originalLog;
			delete process.env.NANOCODER_TRUST_DIRECTORY;
			if (previousConfigDir === undefined) delete process.env.NANOCODER_CONFIG_DIR;
			else process.env.NANOCODER_CONFIG_DIR = previousConfigDir;
			resetPreferencesCache();
			await rm(root, {recursive: true, force: true});
		}
	},
);

test.serial(
	'ensureDirectoryTrust does not report a write failure for the bypass paths',
	t => {
		const bypassed = ensureDirectoryTrust('/tmp/untrusted-project', true, {
			loadPreferences: () => ({trustedDirectories: []}),
			savePreferences: () => false,
		});
		t.true(bypassed.trusted);
		t.false(bypassed.persisted);
		t.falsy(
			bypassed.persistFailed,
			'--trust-directory never writes, so nothing failed',
		);

		const dir = process.cwd();
		const alreadyTrusted = ensureDirectoryTrust(dir, false, {
			loadPreferences: () => ({
				trustedDirectories: [
					{
						path: dir,
						fingerprint: describeProjectTrust(dir).fingerprint,
						fingerprintVersion: TRUST_FINGERPRINT_VERSION,
					},
				],
			}),
			savePreferences: () => false,
		});
		t.true(alreadyTrusted.trusted);
		t.false(alreadyTrusted.persisted);
		t.falsy(
			alreadyTrusted.persistFailed,
			'an already-recorded directory does not write either',
		);
	},
);

// ============================================================================
// stop: no live daemon / live daemon. The two states the user actually hits.
// Stale-lockfile falls out of readLiveLockfile (treats stale as no daemon),
// so the "no lockfile" test covers the stale case too.
// ============================================================================

test.serial('stop reports no daemon when there is no lockfile', async t => {
	const root = await tempProject();
	try {
		const result = await runDaemonCli('stop', {projectRoot: root});
		t.is(result.exitCode, 0);
		t.is(result.output, 'No daemon is running.');
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('stop preserves the live lockfile while shutdown takes longer than five seconds', async t => {
	t.timeout(15_000);
	const root = await tempProject();
	try {
		// Like the real daemon: the IPC endpoint closes as soon as shutdown
		// starts, but the process and its lockfile outlive it while runs drain.
		const server = await listenOnSocket(root, {
			listSubscriptions: () => [],
			shutdown: () => {
				void server.stop().then(() => {
					setTimeout(() => void removeLockfile(root), 6000);
				});
			},
		});
		await writeLockfile({
			pid: process.pid,
			socketPath: getSocketPath(root),
			startedAt: Date.now(),
			projectRoot: root,
		});
		let stopped = false;
		const stopping = runDaemonCli('stop', {projectRoot: root}).then(result => {
			stopped = true;
			return result;
		});
		await new Promise(resolve => setTimeout(resolve, 5500));
		t.false(stopped);
		t.true(existsSync(getLockfilePath(root)));
		const result = await stopping;
		t.is(result.exitCode, 0);
		t.regex(result.output, /Daemon stopped/);
		t.false(existsSync(getLockfilePath(root)));
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial(
	'stopping daemon does not delete successor daemon lockfile with different pid',
	async t => {
		const root = await tempProject();
		try {
			const oldPid = 1111;
			const newPid = 2222;

			await writeLockfile({
				pid: oldPid,
				socketPath: getSocketPath(root),
				startedAt: Date.now() - 10_000,
				projectRoot: root,
			});

			// Successor daemon starts and overwrites lockfile with its new PID
			await writeLockfile({
				pid: newPid,
				socketPath: getSocketPath(root),
				startedAt: Date.now(),
				projectRoot: root,
			});

			// Old stopping daemon finishes cleanup and attempts to remove lockfile with its own PID
			await removeLockfile(root, oldPid);

			// Lockfile should be preserved because it belongs to the successor daemon
			t.true(existsSync(getLockfilePath(root)));
			const current = await readLockfile(root);
			t.is(current?.pid, newPid);
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	},
);

test.serial(
	'stop removes the lockfile and reports the previous pid when the daemon is live',
	async t => {
		const root = await tempProject();
		try {
			await listenOnSocket(root, {
				listSubscriptions: () => [],
				shutdown: () => removeLockfile(root),
			});
			await writeLockfile({
				pid: process.pid,
				socketPath: getSocketPath(root),
				startedAt: Date.now(),
				projectRoot: root,
			});

			const result = await runDaemonCli('stop', {projectRoot: root});

			t.is(result.exitCode, 0);
			t.regex(result.output, new RegExp(`pid ${process.pid}`));
			t.false(existsSync(getLockfilePath(root)));
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	},
);

// After a crash or reboot the OS can hand the lockfile's pid to an unrelated
// process. With nothing listening on the socket, `stop` must neither take it
// for the daemon nor signal it.
test.serial(
	'stop does not signal an unrelated process that reused the lockfile pid',
	async t => {
		const root = await tempProject();
		const {spawn} = await import('node:child_process');
		const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
			stdio: 'ignore',
		});
		try {
			await writeLockfile({
				pid: unrelated.pid ?? -1,
				socketPath: getSocketPath(root),
				startedAt: Date.now() - 3_600_000,
				projectRoot: root,
			});

			const result = await runDaemonCli('stop', {projectRoot: root});
			await new Promise(resolve => setTimeout(resolve, 300));

			t.is(result.exitCode, 0);
			t.is(result.output, 'No daemon is running.');
			t.is(unrelated.exitCode, null, 'the unrelated process was terminated');
			t.is(unrelated.signalCode, null, 'the unrelated process was signalled');
			t.false(existsSync(getLockfilePath(root)));
		} finally {
			unrelated.kill('SIGKILL');
			await rm(root, {recursive: true, force: true});
		}
	},
);

test.serial(
	'start boots a new daemon when the lockfile pid was reused and nothing listens on the socket',
	async t => {
		const root = await tempProject();
		const launcher = successfulLaunchDaemon(root);
		try {
			await writeLockfile({
				pid: process.pid,
				socketPath: getSocketPath(root),
				startedAt: Date.now() - 3_600_000,
				projectRoot: root,
			});

			const result = await runDaemonCli('start', {
				projectRoot: root,
				trustDirectory: true,
				launchDaemon: launcher.launch,
			});

			t.is(result.exitCode, 0);
			t.false(/already running/i.test(result.output));
			t.is(launcher.calls.length, 1);
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	},
);

// ---- CI trust-level (--trust) tests ----

// A launcher that only takes the lock and never finishes booting: the claim
// exists with an empty socket path, which must not be read as a started
// daemon. `start` has to keep waiting and then report the timeout.
test.serial(
	'start reports the timeout when the launcher takes the lock but never opens a socket',
	async t => {
		const root = await tempProject();
		try {
			const result = await runDaemonCli('start', {
				projectRoot: root,
				trustDirectory: true,
				launchDaemon: (projectRoot: string) => {
					void writeLockfile({
						pid: process.pid,
						socketPath: '',
						startedAt: Date.now(),
						projectRoot,
					});
					return {} as ChildProcess;
				},
			});

			t.is(result.exitCode, 1);
			t.regex(result.output, /did not write a lockfile within 5s/);
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	},
);

test.serial('status says the daemon is starting while the claim has no socket', async t => {
	const root = await tempProject();
	try {
		await writeLockfile({
			pid: process.pid,
			socketPath: '',
			startedAt: Date.now(),
			projectRoot: root,
		});

		const result = await runDaemonCli('status', {projectRoot: root});

		t.is(result.exitCode, 0);
		t.regex(result.output, /Starting\./);
		t.false(result.output.includes('socket ,'));
	} finally {
		await removeLockfile(root);
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('stop asks the user to retry while the claim has no socket', async t => {
	const root = await tempProject();
	try {
		await writeLockfile({
			pid: process.pid,
			socketPath: '',
			startedAt: Date.now(),
			projectRoot: root,
		});

		const result = await runDaemonCli('stop', {projectRoot: root});

		t.is(result.exitCode, 1);
		t.regex(result.output, /still starting up/);
	} finally {
		await removeLockfile(root);
		await rm(root, {recursive: true, force: true});
	}
});

/** A launchDaemon stub that simulates a successful boot by writing a real,
 * live lockfile (pid = this test process's own pid, so isProcessAlive sees
 * it as live) — lets `start()`'s real waitForLockfile polling succeed
 * quickly without spawning an actual child process. */
function successfulLaunchDaemon(projectRoot: string) {
	const calls: Array<{projectRoot: string; trustLevel: string}> = [];
	return {
		launch: (root: string, trustLevel: import('@/verify/trust-level').TrustLevel) => {
			calls.push({projectRoot: root, trustLevel});
			void listenOnSocket(projectRoot).then(() =>
				writeLockfile({
					pid: process.pid,
					socketPath: getSocketPath(projectRoot),
					startedAt: Date.now(),
					projectRoot,
				}),
			);
			return {} as import('node:child_process').ChildProcess;
		},
		calls,
	};
}

test.serial('start that lost the race reports the daemon that is running, not its own', async t => {
	const root = await tempProject();
	const winner = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust', 'auto-fix'],
			launchDaemon: (projectRoot, trustLevel) => {
				winner.launch(projectRoot, trustLevel);
				// The process this start spawned is not the one holding the lock.
				return {pid: process.pid + 1} as ChildProcess;
			},
		});
		t.is(result.exitCode, 0);
		t.regex(result.output, new RegExp(`already running \\(pid ${process.pid}\\)`));
		t.regex(result.output, /--trust auto-fix was not applied/);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('unknown flag is rejected with exit 1 and no daemon spawned', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--bogus'],
			launchDaemon: launcher.launch,
		});
		t.is(result.exitCode, 1);
		t.regex(result.output, /Unknown flag/);
		t.is(launcher.calls.length, 0);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('install reports an invalid systemd project path without writing a unit', async t => {
	await withIsolatedPreferences(async () => {
		const home = await mkdtemp(join(tmpdir(), 'daemon-cli-install-'));
		const previousPlatform = process.platform;
		const previousEnv = {
			HOME: process.env.HOME,
			USERPROFILE: process.env.USERPROFILE,
			PATH: process.env.PATH,
		};
		try {
			// Exercise the Linux renderer on every host, without touching the real
			// home or allowing systemctl to run if validation ever regresses.
			Object.defineProperty(process, 'platform', {value: 'linux'});
			Object.assign(process.env, {HOME: home, USERPROFILE: home, PATH: home});
			const projectRoot = join(home, 'project\ninvalid');
			const result = await runDaemonCli('install', {projectRoot});

			t.is(result.exitCode, 1);
			t.is(result.output, 'The project path cannot contain control characters in a systemd unit.');
			t.false(existsSync(systemdUnitPath(home, projectHash(projectRoot))));
		} finally {
			Object.defineProperty(process, 'platform', {value: previousPlatform});
			for (const [name, value] of Object.entries(previousEnv)) {
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			await rm(home, {recursive: true, force: true});
		}
	});
});

test.serial('--help prints usage, exits 0 and never runs the subcommand', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const start = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--help'],
			launchDaemon: launcher.launch,
		});
		t.is(start.exitCode, 0);
		t.regex(start.output, /^Usage: nanocoder daemon start/);
		t.is(launcher.calls.length, 0);

		const install = await runDaemonCli('install', {
			projectRoot: root,
			args: ['-h'],
		});
		t.is(install.exitCode, 0);
		t.is(install.output, 'Usage: nanocoder daemon install');
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

for (const [name, script, exitCode, output] of [
	['a clean daemon exit', 'process.exit(0)', 0, /Daemon stopped/],
	['a daemon crash', 'process.exit(3)', 1, /exited unexpectedly \(code 3\)/],
] as const) {
	test.serial(`--foreground waits for the daemon and reports ${name}`, async t => {
		const root = await tempProject();
		let foreground: boolean | undefined;
		try {
			const result = await runDaemonCli('start', {
				projectRoot: root,
				trustDirectory: true,
				args: ['--foreground'],
				launchDaemon: (_root, _trustLevel, isForeground) => {
					foreground = isForeground;
					return spawn(process.execPath, ['-e', script], {stdio: 'ignore'});
				},
			});
			t.true(foreground);
			t.is(result.exitCode, exitCode);
			t.regex(result.output, output);
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	});
}

const onPosix = process.platform === 'win32' ? test.serial.skip : test.serial;

onPosix('--foreground passes SIGTERM on and lets the daemon shut down cleanly', async t => {
	const root = await tempProject();
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--foreground'],
			launchDaemon: () => {
				const child = spawn(
					process.execPath,
					[
						'-e',
						"process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000); console.log('ready')",
					],
					{stdio: ['ignore', 'pipe', 'ignore']},
				);
				child.stdout.once('data', () => process.emit('SIGTERM', 'SIGTERM'));
				return child;
			},
		});
		t.is(result.exitCode, 0);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('invalid --trust value is rejected with exit 1', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust', 'yolo'],
			launchDaemon: launcher.launch,
		});
		t.is(result.exitCode, 1);
		t.regex(result.output, /Invalid --trust value/);
		t.is(launcher.calls.length, 0);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('--trust flag takes precedence over the project config value', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust', 'auto-fix'],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => ({trustLevel: 'comment-only'}),
		});
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'auto-fix');
		t.regex(result.output, /CI trust level: auto-fix \(--trust flag\)/);
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial('project config trust level is used when no flag is given and the user confirms it', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	let prompted = false;
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: [],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => ({trustLevel: 'auto-fix'}),
			isInteractive: () => true,
			isFullCommitTrustConfirmedFn: () => false,
			confirmConfigAutoFixTrust: async () => {
				prompted = true;
				return true;
			},
		});
		t.true(prompted, 'a config-sourced auto-fix asks for confirmation');
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'auto-fix');
		t.regex(result.output, /CI trust level: auto-fix \(agents\.config\.json\)/);
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial('defaults to comment-only when neither flag nor config is given', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: [],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => undefined,
		});
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'comment-only');
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial('full-commit: declining the confirmation aborts without spawning the daemon', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust', 'full-commit'],
			launchDaemon: launcher.launch,
			isFullCommitTrustConfirmedFn: () => false,
			confirmFullCommitTrust: async () => false,
		});
		t.is(result.exitCode, 1);
		t.regex(result.output, /not confirmed/);
		t.is(launcher.calls.length, 0);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('full-commit: accepting the confirmation records it and spawns the daemon', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	let recorded: string | undefined;
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust', 'full-commit'],
			launchDaemon: launcher.launch,
			isFullCommitTrustConfirmedFn: () => false,
			confirmFullCommitTrust: async () => true,
			recordFullCommitTrustConfirmedFn: p => {
				recorded = p;
			},
		});
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'full-commit');
		t.is(recorded, root);
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial('full-commit: already-confirmed projects skip the prompt entirely', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	let promptCalled = false;
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust', 'full-commit'],
			launchDaemon: launcher.launch,
			isFullCommitTrustConfirmedFn: () => true,
			confirmFullCommitTrust: async () => {
				promptCalled = true;
				return true;
			},
		});
		t.is(result.exitCode, 0);
		t.false(promptCalled, 'the prompt must not run when already confirmed');
		t.is(launcher.calls[0]?.trustLevel, 'full-commit');
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial('start output names the default trust level when nothing sets one', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: [],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => undefined,
		});
		t.regex(result.output, /CI trust level: comment-only \(default\)/);
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial('full-commit without an interactive terminal aborts instead of hanging', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	const original = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
	Object.defineProperty(process.stdin, 'isTTY', {value: false, configurable: true});
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust', 'full-commit'],
			launchDaemon: launcher.launch,
			isFullCommitTrustConfirmedFn: () => false,
		});
		t.is(result.exitCode, 1);
		t.regex(result.output, /one-time interactive confirmation/);
		t.is(launcher.calls.length, 0);
	} finally {
		if (original) Object.defineProperty(process.stdin, 'isTTY', original);
		else delete (process.stdin as {isTTY?: boolean}).isTTY;
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('--trust-directory alongside --trust is accepted by the start parser', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust-directory', '--trust', 'auto-fix'],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => undefined,
		});
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'auto-fix');
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial(
	'ensureDirectoryTrust still reports a persisted entry when the write succeeds',
	t => {
		process.env.NANOCODER_TRUST_DIRECTORY = '1';
		try {
			const result = ensureDirectoryTrust('/tmp/untrusted-project', false, {
				loadPreferences: () => ({trustedDirectories: []}),
				savePreferences: () => true,
			});
			t.true(result.trusted);
			t.true(result.persisted);
		} finally {
			delete process.env.NANOCODER_TRUST_DIRECTORY;
		}
	},
);

// ---- Elevated trust from agents.config.json needs the user's confirmation ----

test.serial('config auto-fix without a terminal falls back to comment-only', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: [],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => ({trustLevel: 'auto-fix'}),
			isInteractive: () => false,
			isFullCommitTrustConfirmedFn: () => false,
			confirmConfigAutoFixTrust: async () => {
				t.fail('no prompt without a terminal');
				return true;
			},
		});
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'comment-only');
		t.regex(result.output, /CI trust level: comment-only \(agents\.config\.json asked for auto-fix/);
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial('config full-commit without a terminal falls back to comment-only instead of failing', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: [],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => ({trustLevel: 'full-commit'}),
			isInteractive: () => false,
			isFullCommitTrustConfirmedFn: () => false,
		});
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'comment-only');
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial('declining a config auto-fix aborts without spawning', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: [],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => ({trustLevel: 'auto-fix'}),
			isInteractive: () => true,
			isFullCommitTrustConfirmedFn: () => false,
			confirmConfigAutoFixTrust: async () => false,
		});
		t.is(result.exitCode, 1);
		t.regex(result.output, /not confirmed/);
		t.is(launcher.calls.length, 0);
	} finally {
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('a confirmed project keeps its config level unattended', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: [],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => ({trustLevel: 'auto-fix'}),
			isInteractive: () => false,
			isFullCommitTrustConfirmedFn: () => true,
		});
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'auto-fix');
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

test.serial('an explicit --trust auto-fix needs no prompt', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust', 'auto-fix'],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => ({trustLevel: 'full-commit'}),
			isInteractive: () => false,
			isFullCommitTrustConfirmedFn: () => false,
		});
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'auto-fix');
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

// ---- --trust parsing and already-running UX ----

test.serial('--trust=<level> is accepted', async t => {
	const root = await tempProject();
	const launcher = successfulLaunchDaemon(root);
	try {
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust=auto-fix'],
			launchDaemon: launcher.launch,
			loadVerifyConfigFn: () => undefined,
		});
		t.is(result.exitCode, 0);
		t.is(launcher.calls[0]?.trustLevel, 'auto-fix');
	} finally {
		await rm(root, {recursive: true, force: true});
		await removeLockfile(root);
	}
});

for (const args of [['--trust', '--trust-directory'], ['--trust'], ['--trust=']]) {
	test.serial(`${args.join(' ')} reports that --trust requires a level`, async t => {
		const root = await tempProject();
		const launcher = successfulLaunchDaemon(root);
		try {
			const result = await runDaemonCli('start', {
				projectRoot: root,
				trustDirectory: true,
				args,
				launchDaemon: launcher.launch,
			});
			t.is(result.exitCode, 1);
			t.regex(result.output, /--trust requires a level/);
			t.is(launcher.calls.length, 0);
		} finally {
			await rm(root, {recursive: true, force: true});
		}
	});
}

test.serial('start while running says a requested --trust level was not applied', async t => {
	const root = await tempProject();
	try {
		await listenOnSocket(root);
		await writeLockfile({
			pid: process.pid,
			socketPath: getSocketPath(root),
			startedAt: Date.now(),
			projectRoot: root,
			ciTrustLevel: 'comment-only',
		});
		const result = await runDaemonCli('start', {
			projectRoot: root,
			trustDirectory: true,
			args: ['--trust', 'auto-fix'],
		});
		t.is(result.exitCode, 0);
		t.regex(result.output, /already running/);
		t.regex(result.output, /CI trust level: comment-only/);
		t.regex(result.output, /--trust auto-fix was not applied/);
	} finally {
		await removeLockfile(root);
		await rm(root, {recursive: true, force: true});
	}
});

test.serial('status shows the CI trust level from the lockfile', async t => {
	const root = await tempProject();
	try {
		await listenOnSocket(root);
		await writeLockfile({
			pid: process.pid,
			socketPath: getSocketPath(root),
			startedAt: Date.now(),
			projectRoot: root,
			ciTrustLevel: 'auto-fix',
		});
		const result = await runDaemonCli('status', {projectRoot: root});
		t.regex(result.output, /CI trust level auto-fix/);
	} finally {
		await removeLockfile(root);
		await rm(root, {recursive: true, force: true});
	}
});

test('config auto-fix warning describes the shell-less fix agent', t => {
	const text = CONFIG_AUTO_FIX_WARNING('/repo');
	t.notRegex(text, /runs shell commands/);
	t.regex(text, /edits files and commits/);
	t.regex(text, /no\s+shell/);
});
