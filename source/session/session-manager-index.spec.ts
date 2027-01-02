import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	unlink,
	writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'ava';
import {reloadAppConfig} from '@/config/index';
import {type Session, SessionManager} from './session-manager.js';

console.log('\nsession-manager-index.spec.ts');

// Every Nanocoder process (other terminals, the VS Code extension, parallel
// `nanocoder run`s) shares one session store. Each SessionManager instance has
// its own in-process queue, so several instances on one directory stand in for
// several processes here (#1706).

let sessionsDir: string;

test.beforeEach(async () => {
	sessionsDir = await mkdtemp(join(tmpdir(), 'session-index-test-'));
});

test.afterEach.always(async () => {
	await rm(sessionsDir, {recursive: true, force: true});
});

const sessionData = (title: string) => ({
	title,
	messageCount: 1,
	provider: 'test',
	model: 'test-model',
	workingDirectory: '/tmp/project',
	messages: [{role: 'user' as const, content: title}],
});

const indexedIds = async () => {
	const raw = await readFile(join(sessionsDir, 'sessions.json'), 'utf-8');
	return (JSON.parse(raw) as {id: string}[]).map(s => s.id).sort();
};

test.serial('concurrent saves from separate managers keep every index entry', async t => {
	const managers = Array.from({length: 8}, () => new SessionManager(sessionsDir));
	for (const manager of managers) await manager.initialize();

	const saved = await Promise.all(
		managers.map((manager, i) => manager.createSession(sessionData(`s${i}`))),
	);

	t.deepEqual(await indexedIds(), saved.map(s => s.id).sort());
	const entries = await readdir(sessionsDir);
	t.false(entries.includes('sessions.json.lock'), 'the lock is released');
});

// The same race through real OS processes: each worker loads the production
// SessionManager, waits at a file barrier until all of them are ready, then
// saves one session at once.
const WORKER = `
import {existsSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
const [managerPath, sessionsDir, barrierDir, tag] = process.argv.slice(2);
const {SessionManager} = await import(pathToFileURL(managerPath).href);
const manager = new SessionManager(sessionsDir);
await manager.initialize();
writeFileSync(join(barrierDir, tag + '.ready'), '');
while (!existsSync(join(barrierDir, 'go'))) {
	await new Promise(resolve => setTimeout(resolve, 2));
}
await manager.createSession({
	title: tag,
	messageCount: 1,
	provider: 'test',
	model: 'test-model',
	workingDirectory: '/tmp/project',
	messages: [{role: 'user', content: tag}],
});
`;

test.serial('concurrent saves from separate processes keep every index entry', async t => {
	t.timeout(120_000);
	const workDir = await mkdtemp(join(tmpdir(), 'session-index-procs-'));
	t.teardown(() => rm(workDir, {recursive: true, force: true}));
	const workerPath = join(workDir, 'worker.mjs');
	await writeFile(workerPath, WORKER);
	const managerPath = fileURLToPath(new URL('./session-manager.ts', import.meta.url));
	// A file URL, not a path: on Windows `--import` rejects a bare `C:\...`.
	const tsx = import.meta.resolve('tsx');
	const tags = ['p0', 'p1', 'p2', 'p3'];

	const workers = tags.map(tag => {
		const child = spawn(
			process.execPath,
			['--import', tsx, workerPath, managerPath, sessionsDir, workDir, tag],
			{
				env: {...process.env, NANOCODER_CONFIG_DIR: workDir},
				stdio: ['ignore', 'ignore', 'pipe'],
			},
		);
		let stderr = '';
		child.stderr?.on('data', chunk => {
			stderr += String(chunk);
		});
		let exitCode: number | null | undefined;
		const exited = new Promise<number | null>(resolveExit => {
			const finish = (code: number | null) => {
				exitCode = code;
				resolveExit(code);
			};
			child.on('exit', finish);
			child.on('error', () => finish(null));
		});
		return {tag, child, exited, exitCode: () => exitCode, stderr: () => stderr};
	});
	t.teardown(() => {
		for (const {child} of workers) child.kill();
	});

	const isReady = (tag: string) => existsSync(join(workDir, `${tag}.ready`));
	while (!tags.every(isReady)) {
		// A worker that dies before it is ready would otherwise leave this loop
		// waiting for the whole timeout.
		const dead = workers.find(w => w.exitCode() !== undefined && !isReady(w.tag));
		if (dead) {
			t.fail(
				`worker ${dead.tag} exited (${dead.exitCode()}) before it was ready:\n${dead.stderr()}`,
			);
			return;
		}
		await new Promise(resolveWait => setTimeout(resolveWait, 20));
	}
	await writeFile(join(workDir, 'go'), '');

	t.deepEqual(await Promise.all(workers.map(w => w.exited)), [0, 0, 0, 0]);
	const index = JSON.parse(
		await readFile(join(sessionsDir, 'sessions.json'), 'utf-8'),
	) as Session[];
	t.deepEqual(index.map(s => s.title).sort(), tags);
});

test.serial('startup re-indexes a session file the index lost', async t => {
	const first = new SessionManager(sessionsDir);
	await first.initialize();
	const kept = await first.createSession(sessionData('kept'));
	const lost = await first.createSession(sessionData('lost'));

	// What a lost update leaves behind: the file is on disk, the index entry is not.
	const index = JSON.parse(
		await readFile(join(sessionsDir, 'sessions.json'), 'utf-8'),
	) as Session[];
	await writeFile(
		join(sessionsDir, 'sessions.json'),
		JSON.stringify(index.filter(s => s.id !== lost.id)),
	);

	const next = new SessionManager(sessionsDir);
	await next.initialize();

	t.deepEqual(
		(await next.listSessions()).map(s => s.id).sort(),
		[kept.id, lost.id].sort(),
	);
});

test.serial('startup rebuilds a missing index from the session files', async t => {
	const first = new SessionManager(sessionsDir);
	await first.initialize();
	const one = await first.createSession(sessionData('one'));
	const two = await first.createSession(sessionData('two'));
	await unlink(join(sessionsDir, 'sessions.json'));

	const next = new SessionManager(sessionsDir);
	await next.initialize();

	t.deepEqual(await indexedIds(), [one.id, two.id].sort());
});

test.serial('startup drops index entries whose session file is gone', async t => {
	const first = new SessionManager(sessionsDir);
	await first.initialize();
	const kept = await first.createSession(sessionData('kept'));
	const gone = await first.createSession(sessionData('gone'));
	await unlink(join(sessionsDir, `${gone.id}.json`));

	const next = new SessionManager(sessionsDir);
	await next.initialize();

	t.deepEqual(await indexedIds(), [kept.id]);
});

test.serial('startup leaves a consistent index untouched and ignores non-session files', async t => {
	const first = new SessionManager(sessionsDir);
	await first.initialize();
	await first.createSession(sessionData('only'));
	await writeFile(join(sessionsDir, 'notes.json'), '{"not": "a session"}');
	const before = await readFile(join(sessionsDir, 'sessions.json'), 'utf-8');

	const next = new SessionManager(sessionsDir);
	await next.initialize();

	t.is(await readFile(join(sessionsDir, 'sessions.json'), 'utf-8'), before);
});

test.serial('initialize creates an empty index in an empty directory', async t => {
	const manager = new SessionManager(sessionsDir);
	await manager.initialize();
	t.deepEqual(await indexedIds(), []);
});

test.serial('a run session keeps its source in the index, rebuilt or not', async t => {
	const manager = new SessionManager(sessionsDir);
	await manager.initialize();
	const run = await manager.createSession({...sessionData('run'), source: 'run'});
	const tui = await manager.createSession(sessionData('tui'));

	const sourceOf = async (m: SessionManager, id: string) =>
		(await m.listSessions()).find(s => s.id === id)?.source;
	t.is(await sourceOf(manager, run.id), 'run');
	t.is(await sourceOf(manager, tui.id), undefined);

	await unlink(join(sessionsDir, 'sessions.json'));
	const restarted = new SessionManager(sessionsDir);
	await restarted.initialize();
	t.is(await sourceOf(restarted, run.id), 'run');
});

test.serial('a file whose inner id differs from its name is not indexed', async t => {
	const fileId = '11111111-1111-4111-8111-111111111111';
	const innerId = '22222222-2222-4222-8222-222222222222';
	const source = new SessionManager(sessionsDir);
	await source.initialize();
	const made = await source.createSession(sessionData('mismatch'));
	const raw = JSON.parse(
		await readFile(join(sessionsDir, `${made.id}.json`), 'utf-8'),
	) as Session;
	await unlink(join(sessionsDir, `${made.id}.json`));
	await unlink(join(sessionsDir, 'sessions.json'));
	await writeFile(
		join(sessionsDir, `${fileId}.json`),
		JSON.stringify({...raw, id: innerId}),
	);

	// Index missing: reconcileIndex recovers from disk.
	const first = new SessionManager(sessionsDir);
	await first.initialize();
	t.deepEqual(await first.listSessions(), []);
	t.is(await first.loadSession(innerId), null);

	// Index corrupt: rebuildIndex scans the files.
	await writeFile(join(sessionsDir, 'sessions.json'), '{not json');
	const second = new SessionManager(sessionsDir);
	await second.initialize();
	t.deepEqual(await second.listSessions(), []);
});

function pauseAfterRead(manager: SessionManager): {
	readCompleted: Promise<void>;
	resume: () => void;
} {
	let markReadCompleted!: () => void;
	const readCompleted = new Promise<void>(resolve => {
		markReadCompleted = resolve;
	});
	let resume!: () => void;
	const gate = new Promise<void>(resolve => {
		resume = resolve;
	});

	const originalRead = manager.readSessionResult.bind(manager);
	manager.readSessionResult = async (id: string) => {
		const result = await originalRead(id);
		markReadCompleted();
		await gate;
		return result;
	};

	return {readCompleted, resume};
}

test.serial(
	'loadSession does not overwrite a concurrent pin and retention keeps the pinned session',
	async t => {
		const managerA = new SessionManager(sessionsDir);
		const managerB = new SessionManager(sessionsDir);
		await managerA.initialize();
		await managerB.initialize();

		const created = await managerA.createSession(sessionData('concurrent-pin'));
		const {readCompleted, resume} = pauseAfterRead(managerA);

		const loadPromise = managerA.loadSession(created.id);
		await readCompleted;

		const pinned = await managerB.setPinned(created.id, true);
		t.true(pinned?.pinned);

		resume();
		const loaded = await loadPromise;
		t.truthy(loaded);

		// Session file and index must both still carry the pin.
		t.true((await managerB.readSession(created.id))?.pinned);
		t.true((await managerB.getSessionMetadata(created.id))?.pinned);

		// Restart with maxSessions = 1 and create a new unpinned session.
		const prevConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const customConfigDir = await mkdtemp(join(tmpdir(), 'session-cfg-test-'));
		t.teardown(() => rm(customConfigDir, {recursive: true, force: true}));
		await mkdir(customConfigDir, {recursive: true});
		process.env.NANOCODER_CONFIG_DIR = customConfigDir;

		try {
			await writeFile(
				join(customConfigDir, 'nanocoder-preferences.json'),
				JSON.stringify({nanocoder: {sessions: {maxSessions: 1}}}),
				'utf-8',
			);
			reloadAppConfig();

			const restarted = new SessionManager(sessionsDir);
			await restarted.initialize();
			t.true((await restarted.getSessionMetadata(created.id))?.pinned);

			const newer = await restarted.createSession(sessionData('unpinned-new'));
			const survivingIds = (await restarted.listSessions())
				.map(s => s.id)
				.sort();
			t.deepEqual(survivingIds, [created.id, newer.id].sort());

			const afterRetention = await restarted.readSessionResult(created.id);
			t.true(afterRetention.ok);
			if (afterRetention.ok) {
				t.true(afterRetention.session.pinned);
			}
		} finally {
			if (prevConfigDir === undefined) {
				delete process.env.NANOCODER_CONFIG_DIR;
			} else {
				process.env.NANOCODER_CONFIG_DIR = prevConfigDir;
			}
			reloadAppConfig();
		}
	},
);

test.serial(
	'loadSession preserves concurrent rename and unpin in the index',
	async t => {
		const managerA = new SessionManager(sessionsDir);
		const managerB = new SessionManager(sessionsDir);
		await managerA.initialize();
		await managerB.initialize();

		const created = await managerA.createSession({
			...sessionData('Original'),
			pinned: true,
		});
		const {readCompleted, resume} = pauseAfterRead(managerA);

		const loadPromise = managerA.loadSession(created.id);
		await readCompleted;

		await managerB.renameSession(created.id, 'Renamed concurrently');
		await managerB.setPinned(created.id, false);

		resume();
		const loaded = await loadPromise;
		t.truthy(loaded);

		const entry = await managerB.getSessionMetadata(created.id);
		t.is(entry?.title, 'Renamed concurrently');
		t.true(entry?.titleManuallySet);
		t.is(entry?.pinned, undefined);
	},
);

test.serial(
	'loadSession does not re-index a session deleted concurrently',
	async t => {
		const managerA = new SessionManager(sessionsDir);
		const managerB = new SessionManager(sessionsDir);
		await managerA.initialize();
		await managerB.initialize();

		const created = await managerA.createSession(sessionData('to-delete'));
		const {readCompleted, resume} = pauseAfterRead(managerA);

		const loadPromise = managerA.loadSession(created.id);
		await readCompleted;

		await managerB.deleteSession(created.id);

		resume();
		const loaded = await loadPromise;
		t.is(loaded, null);
		t.deepEqual(await managerB.listSessions(), []);
	},
);

test.serial(
	'loadSession re-reads changed file when re-indexing a missing entry',
	async t => {
		const managerA = new SessionManager(sessionsDir);
		const managerB = new SessionManager(sessionsDir);
		await managerA.initialize();
		await managerB.initialize();

		const created = await managerA.createSession(sessionData('missing-entry'));
		const {readCompleted, resume} = pauseAfterRead(managerA);

		const loadPromise = managerA.loadSession(created.id);
		await readCompleted;

		await managerB.setPinned(created.id, true);
		await writeFile(join(sessionsDir, 'sessions.json'), '[]');

		resume();
		const loaded = await loadPromise;
		t.truthy(loaded);

		const entry = await managerB.getSessionMetadata(created.id);
		t.true(entry?.pinned);
	},
);
