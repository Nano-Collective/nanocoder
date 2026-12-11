import fs, {
	mkdir,
	mkdtemp,
	open,
	readFile,
	readdir,
	rename,
	rm,
	unlink,
	writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {mock} from 'node:test';
import {ArtifactManager} from '@/artifacts/artifact-manager';
import {reloadAppConfig} from '@/config/index';
import {setRenameForTests} from '@/utils/fs/atomic-write';
import {
	SessionManager,
	SessionSaveConflictError,
} from './session-manager.js';

let testDir: string;
let manager: SessionManager;
let sessionsDir: string;

test.beforeEach(async () => {
	testDir = await mkdtemp(join(tmpdir(), 'session-mgr-test-'));
	sessionsDir = join(testDir, 'sessions');
	manager = new SessionManager(sessionsDir);
	await manager.initialize();
});

test.afterEach(async () => {
	// A test that fails mid-way must not leave the injected rename primitive in
	// place for the next one.
	setRenameForTests();
	if (testDir) {
		await rm(testDir, {recursive: true, force: true});
	}
});

// --- initialize ---

test.serial('initialize creates sessions directory and index', async t => {
	const indexPath = join(sessionsDir, 'sessions.json');
	const data = await readFile(indexPath, 'utf-8');
	t.deepEqual(JSON.parse(data), []);
});

test.serial('initialize is idempotent', async t => {
	await manager.initialize();
	await manager.initialize();
	const indexPath = join(sessionsDir, 'sessions.json');
	const data = await readFile(indexPath, 'utf-8');
	t.deepEqual(JSON.parse(data), []);
});

// --- createSession ---

test.serial('createSession returns a session with a UUID id', async t => {
	const session = await manager.createSession({
		title: 'Test session',
		messageCount: 1,
		provider: 'openai',
		model: 'gpt-4',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hello'}],
	});

	t.truthy(session.id);
	t.regex(
		session.id,
		/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
	);
	t.is(session.title, 'Test session');
	t.is(session.messageCount, 1);
	t.is(session.provider, 'openai');
	t.is(session.model, 'gpt-4');
	t.truthy(session.createdAt);
	t.truthy(session.lastAccessedAt);
});

test.serial('createSession writes session file to disk', async t => {
	const session = await manager.createSession({
		title: 'Disk test',
		messageCount: 0,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [],
	});

	const filePath = join(sessionsDir, `${session.id}.json`);
	const data = await readFile(filePath, 'utf-8');
	const parsed = JSON.parse(data);
	t.is(parsed.id, session.id);
	t.is(parsed.title, 'Disk test');
});

test.serial('createSession can persist a preallocated session ID', async t => {
	const id = '11111111-1111-4111-8111-111111111111';
	const session = await manager.createSession({
		id,
		title: 'Preallocated session',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hello'}],
	});

	t.is(session.id, id);
	t.is((await manager.readSession(id))?.title, 'Preallocated session');
});

test.serial('createSession adds metadata to the index', async t => {
	const session = await manager.createSession({
		title: 'Index test',
		messageCount: 2,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [
			{role: 'user', content: 'a'},
			{role: 'assistant', content: 'b'},
		],
	});

	const sessions = await manager.listSessions();
	t.is(sessions.length, 1);
	t.is(sessions[0].id, session.id);
	t.is(sessions[0].title, 'Index test');
	t.is(sessions[0].messageCount, 2);
});

// Autosave recreates the live session with createSession() when its file
// cannot be read. The index still has the entry, so what only the index knew
// about the session must survive the recreate.
async function recreateOverUnreadableFile(
	id: string,
	overrides: {title?: string; titleManuallySet?: boolean} = {},
) {
	await writeFile(join(sessionsDir, `${id}.json`), '{"truncated":');
	return manager.createSession({
		id,
		title: overrides.title ?? 'Derived title',
		titleManuallySet: overrides.titleManuallySet,
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hello'}],
	});
}

test.serial(
	'createSession over an indexed id keeps pinned and createdAt',
	async t => {
		const original = await manager.createSession(
			newSessionData('Pinned session'),
		);
		await manager.setPinned(original.id, true);

		const recreated = await recreateOverUnreadableFile(original.id);

		t.true(recreated.pinned);
		t.is(recreated.createdAt, original.createdAt);
		const [entry] = await manager.listSessions();
		t.true(entry.pinned);
		t.is(entry.createdAt, original.createdAt);
		t.true((await manager.readSession(original.id))?.pinned);
	},
);

test.serial(
	'createSession over an indexed id keeps a generated or renamed title',
	async t => {
		const generated = await manager.createSession(newSessionData('Derived title'));
		await manager.saveSession({
			...generated,
			title: 'Generated title',
			titleGenerated: true,
		});
		const renamed = await manager.createSession(newSessionData('Derived title'));
		await manager.renameSession(renamed.id, 'Renamed title');

		const regenerated = await recreateOverUnreadableFile(generated.id);
		const rerenamed = await recreateOverUnreadableFile(renamed.id);

		t.is(regenerated.title, 'Generated title');
		t.true(regenerated.titleGenerated);
		t.is(rerenamed.title, 'Renamed title');
		t.true(rerenamed.titleManuallySet);
	},
);

test.serial(
	'createSession over an indexed id applies a rename passed by the caller',
	async t => {
		const original = await manager.createSession(newSessionData('Derived title'));
		await manager.saveSession({
			...original,
			title: 'Generated title',
			titleGenerated: true,
		});

		const recreated = await recreateOverUnreadableFile(original.id, {
			title: 'Pending rename',
			titleManuallySet: true,
		});

		t.is(recreated.title, 'Pending rename');
		t.true(recreated.titleManuallySet);
	},
);

test.serial(
	'createSession over an indexed id takes the new title when the old one was only derived',
	async t => {
		const original = await manager.createSession(newSessionData('Old derived'));

		const recreated = await recreateOverUnreadableFile(original.id, {
			title: 'New derived',
		});

		t.is(recreated.title, 'New derived');
		t.falsy(recreated.titleManuallySet);
		t.falsy(recreated.titleGenerated);
	},
);

test.serial('createSession honours a pin passed by the caller', async t => {
	const session = await manager.createSession({
		...newSessionData('Pinned at creation'),
		pinned: true,
	});

	t.true(session.pinned);
	t.true((await manager.listSessions())[0].pinned);
	t.true((await manager.readSession(session.id))?.pinned);
});

// --- readSession ---

test.serial(
	'readSession returns session without updating lastAccessedAt',
	async t => {
		const session = await manager.createSession({
			title: 'Read test',
			messageCount: 1,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [{role: 'user', content: 'hi'}],
		});

		const originalLastAccessed = session.lastAccessedAt;

		// Small delay to ensure timestamp difference if it were updated
		await new Promise(r => setTimeout(r, 10));

		const read = await manager.readSession(session.id);
		t.truthy(read);
		t.is(read!.id, session.id);
		t.is(read!.lastAccessedAt, originalLastAccessed);
	},
);

test.serial('readSession returns null for invalid session ID', async t => {
	const result = await manager.readSession('not-a-uuid');
	t.is(result, null);
});

test.serial('readSession returns null for non-existent session', async t => {
	const result = await manager.readSession(
		'00000000-0000-0000-0000-000000000000',
	);
	t.is(result, null);
});

test.serial('readSessionResult distinguishes corrupt files from missing ones', async t => {
	const session = await manager.createSession({
		title: 'Corrupt test',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	const filePath = join(sessionsDir, `${session.id}.json`);
	await writeFile(filePath, '{"truncated":');

	const corrupt = await manager.readSessionResult(session.id);
	t.false(corrupt.ok);
	if (!corrupt.ok) {
		t.is(corrupt.reason, 'corrupt');
		t.is(corrupt.filePath, filePath);
	}

	const missing = await manager.readSessionResult(
		'00000000-0000-0000-0000-000000000000',
	);
	t.false(missing.ok);
	if (!missing.ok) t.is(missing.reason, 'missing');
});

test.serial('readSessionResult reports a read error as unreadable, not corrupt', async t => {
	const session = await manager.createSession({
		title: 'Unreadable test',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	const filePath = join(sessionsDir, `${session.id}.json`);
	const originalReadFile = fs.readFile;

	// A permission/sharing failure is transient: the bytes on disk may still be
	// perfectly valid, so it must not be labelled corrupt.
	mock.method(
		fs,
		'readFile',
		(async (...args: Parameters<typeof fs.readFile>) => {
			if (args[0] === filePath) {
				throw Object.assign(new Error('EACCES: permission denied'), {
					code: 'EACCES',
				});
			}
			return originalReadFile(...args);
		}) as typeof fs.readFile,
	);
	try {
		const result = await manager.readSessionResult(session.id);
		t.false(result.ok);
		if (!result.ok) {
			t.is(result.reason, 'unreadable');
			t.is(result.filePath, filePath);
		}
	} finally {
		mock.restoreAll();
	}
});

test.serial('quarantineCorruptSession preserves the corrupt bytes', async t => {
	const session = await manager.createSession({
		title: 'Backup test',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	const filePath = join(sessionsDir, `${session.id}.json`);
	const corruptContents = '{"truncated":';
	await writeFile(filePath, corruptContents);

	const backupPath = await manager.quarantineCorruptSession(session.id);

	t.is(backupPath, `${filePath}.corrupt`);
	if (backupPath) t.is(await readFile(backupPath, 'utf-8'), corruptContents);
	const after = await manager.readSessionResult(session.id);
	t.false(after.ok);
	if (!after.ok) t.is(after.reason, 'missing');
});

test.serial('quarantineCorruptSession never overwrites an earlier backup', async t => {
	const session = await manager.createSession({
		title: 'Second backup test',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	const filePath = join(sessionsDir, `${session.id}.json`);

	await writeFile(filePath, 'first corruption');
	const firstBackup = await manager.quarantineCorruptSession(session.id);
	await writeFile(filePath, 'second corruption');
	const secondBackup = await manager.quarantineCorruptSession(session.id);

	t.truthy(firstBackup);
	t.truthy(secondBackup);
	if (firstBackup) {
		t.is(await readFile(firstBackup, 'utf-8'), 'first corruption');
	}
	if (secondBackup) {
		t.not(secondBackup, firstBackup);
		t.is(await readFile(secondBackup, 'utf-8'), 'second corruption');
	}
});

// --- loadSession ---

test.serial(
	'loadSession returns session and updates lastAccessedAt',
	async t => {
		const session = await manager.createSession({
			title: 'Load test',
			messageCount: 1,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [{role: 'user', content: 'hi'}],
		});

		const originalLastAccessed = session.lastAccessedAt;

		// Small delay to ensure timestamp difference
		await new Promise(r => setTimeout(r, 10));

		const loaded = await manager.loadSession(session.id);
		t.truthy(loaded);
		t.is(loaded!.id, session.id);
		t.not(loaded!.lastAccessedAt, originalLastAccessed);
	},
);

test.serial('loadSession returns null for invalid ID', async t => {
	const result = await manager.loadSession('../../../etc/passwd');
	t.is(result, null);
});

test.serial('loadSession reports null for a corrupt file without rewriting it', async t => {
	const session = await manager.createSession({
		title: 'Load corrupt test',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	const filePath = join(sessionsDir, `${session.id}.json`);
	const corruptContents = '{"truncated":';
	await writeFile(filePath, corruptContents);

	const loaded = await manager.loadSession(session.id);

	t.is(loaded, null);
	t.is(await readFile(filePath, 'utf-8'), corruptContents);
});

test.serial('loadSession records the access in the index without rewriting the session file', async t => {
	const session = await manager.createSession({
		title: 'Index only access',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	const filePath = join(sessionsDir, `${session.id}.json`);
	const before = await readFile(filePath, 'utf-8');
	await new Promise(r => setTimeout(r, 10));

	const loaded = await manager.loadSession(session.id);

	t.not(loaded!.lastAccessedAt, session.lastAccessedAt);
	t.is(await readFile(filePath, 'utf-8'), before);
	const entry = await manager.getSessionMetadata(session.id);
	t.is(entry?.lastAccessedAt, loaded!.lastAccessedAt);
	t.is(entry?.title, 'Index only access');
});

test.serial('loadSession adds an index entry the index is missing', async t => {
	const session = await manager.createSession({
		title: 'Unindexed',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	await writeFile(join(sessionsDir, 'sessions.json'), '[]');

	const loaded = await manager.loadSession(session.id);

	const entry = await manager.getSessionMetadata(session.id);
	t.is(entry?.title, 'Unindexed');
	t.is(entry?.lastAccessedAt, loaded!.lastAccessedAt);
});

// --- getSessionMetadata ---

test.serial('getSessionMetadata returns the index entry without the messages', async t => {
	const session = await manager.createSession({
		title: 'Metadata only',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
		pinned: true,
	});

	const entry = await manager.getSessionMetadata(session.id);

	t.is(entry?.id, session.id);
	t.is(entry?.title, 'Metadata only');
	t.is(entry?.createdAt, session.createdAt);
	t.true(entry?.pinned);
	t.false(entry !== null && 'messages' in entry);
});

test.serial('getSessionMetadata returns null for an unknown or invalid id', async t => {
	t.is(
		await manager.getSessionMetadata('00000000-0000-4000-8000-000000000000'),
		null,
	);
	t.is(await manager.getSessionMetadata('../../../etc/passwd'), null);
});

// --- saveSession (update existing) ---

test.serial('saveSession updates an existing session', async t => {
	const session = await manager.createSession({
		title: 'Original',
		messageCount: 1,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});

	session.title = 'Updated';
	session.messages.push({role: 'assistant', content: 'hello'});
	session.messageCount = 2;
	await manager.saveSession(session);

	const loaded = await manager.readSession(session.id);
	t.is(loaded!.title, 'Updated');
	t.is(loaded!.messageCount, 2);
	t.is(loaded!.messages.length, 2);
});

test.serial('saveSession round-trips the displayOnly flag', async t => {
	// A resumed session must keep harness notices marked; losing the flag on
	// disk would let them re-enter the provider payload on the next turn.
	const session = await manager.createSession({
		title: 'Notices',
		messageCount: 2,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [
			{role: 'user', content: 'go'},
			{
				role: 'assistant',
				content: '_Cancelled by user._',
				displayOnly: true,
			},
		],
	});

	const loaded = await manager.readSession(session.id);
	t.is(loaded!.messages.length, 2);
	t.is(loaded!.messages[0].displayOnly, undefined);
	t.true(loaded!.messages[1].displayOnly);
});

test.serial('saveSession round-trips optional response usage', async t => {
	const session = await manager.createSession({
		title: 'Usage',
		messageCount: 2,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [
			{role: 'user', content: 'hello'},
			{
				role: 'assistant',
				content: 'hi',
				responseUsage: {
					inputTokens: 100,
					outputTokens: 20,
					totalTokens: 120,
					cost: 0.002,
				},
			},
		],
	});

	const loaded = await manager.readSession(session.id);
	t.deepEqual(loaded!.messages[1].responseUsage, {
		inputTokens: 100,
		outputTokens: 20,
		totalTokens: 120,
		cost: 0.002,
	});
});

test.serial('saveSession rejects invalid session ID', async t => {
	await t.throwsAsync(
		() =>
			manager.saveSession({
				id: 'bad-id',
				title: 'test',
				createdAt: new Date().toISOString(),
				lastAccessedAt: new Date().toISOString(),
				messageCount: 0,
				provider: 'test',
				model: 'test',
				workingDirectory: '/tmp',
				messages: [],
			}),
		{message: /Invalid session ID/},
	);
});

// --- deleteSession ---

test.serial(
	'deleteSession removes session file and index entry',
	async t => {
		const session = await manager.createSession({
			title: 'Delete me',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		await manager.deleteSession(session.id);

		const loaded = await manager.readSession(session.id);
		t.is(loaded, null);

		const sessions = await manager.listSessions();
		t.is(sessions.length, 0);
	},
);

test.serial(
	'deleteSession is safe for already-deleted session file',
	async t => {
		const session = await manager.createSession({
			title: 'Double delete',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		await manager.deleteSession(session.id);
		// Deleting again should not throw (ENOENT is ignored)
		await t.notThrowsAsync(() => manager.deleteSession(session.id));
	},
);

test.serial('deleteSession removes the session artifacts', async t => {
	const artifacts = new ArtifactManager(join(testDir, 'artifacts'));
	const coupledManager = new SessionManager(sessionsDir, artifacts);
	await coupledManager.initialize();
	const session = await coupledManager.createSession({
		title: 'Delete artifacts',
		messageCount: 0,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [],
	});
	await artifacts.writeArtifact(session.id, 'implementation_plan', '# Plan\n');

	await coupledManager.deleteSession(session.id);

	t.is(await artifacts.readArtifact(session.id, 'implementation_plan'), null);
});

test.serial('deleteSession rejects invalid ID', async t => {
	await t.throwsAsync(() => manager.deleteSession('bad-id'), {
		message: /Invalid session ID/,
	});
});

// --- listSessions ---

test.serial(
	'listSessions returns all sessions sorted by index order',
	async t => {
		await manager.createSession({
			title: 'First',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});
		await manager.createSession({
			title: 'Second',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		const sessions = await manager.listSessions();
		t.is(sessions.length, 2);
		t.is(sessions[0].title, 'First');
		t.is(sessions[1].title, 'Second');
	},
);

// --- listSessions with workingDirectory filter ---

test.serial(
	'listSessions with workingDirectory filter returns matching sessions',
	async t => {
		await manager.createSession({
			title: 'Project A',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/project-a',
			messages: [],
		});
		await manager.createSession({
			title: 'Project B',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/project-b',
			messages: [],
		});
		await manager.createSession({
			title: 'Project A again',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/project-a',
			messages: [],
		});

		const filtered = await manager.listSessions({
			workingDirectory: '/project-a',
		});
		t.is(filtered.length, 2);
		t.true(filtered.every(s => s.workingDirectory === '/project-a'));
	},
);

test.serial(
	'listSessions with workingDirectory filter returns empty for no matches',
	async t => {
		await manager.createSession({
			title: 'Project A',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/project-a',
			messages: [],
		});

		const filtered = await manager.listSessions({
			workingDirectory: '/project-b',
		});
		t.is(filtered.length, 0);
	},
);

test.serial(
	'listSessions without filter returns all sessions',
	async t => {
		await manager.createSession({
			title: 'Project A',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/project-a',
			messages: [],
		});
		await manager.createSession({
			title: 'Project B',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/project-b',
			messages: [],
		});

		const all = await manager.listSessions();
		t.is(all.length, 2);
	},
);

test.serial(
	'listSessions with workingDirectory filter ignores trailing separators',
	async t => {
		await manager.createSession({
			title: 'Stored clean',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/project-a',
			messages: [],
		});
		await manager.createSession({
			title: 'Stored trailing',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/project-c/',
			messages: [],
		});

		const matchA = await manager.listSessions({
			workingDirectory: '/project-a/',
		});
		t.is(matchA.length, 1);
		t.is(matchA[0].title, 'Stored clean');

		const matchC = await manager.listSessions({
			workingDirectory: '/project-c',
		});
		t.is(matchC.length, 1);
		t.is(matchC[0].title, 'Stored trailing');
	},
);

test.serial(
	'listSessions with workingDirectory filter ignores entries with empty workingDirectory',
	async t => {
		await manager.createSession({
			title: 'Empty cwd',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '',
			messages: [],
		});

		const filtered = await manager.listSessions({
			workingDirectory: process.cwd(),
		});
		t.is(filtered.length, 0);
	},
);

if (process.platform !== 'win32') {
	test.serial(
		'listSessions with workingDirectory filter preserves case sensitivity on POSIX',
		async t => {
			await manager.createSession({
				title: 'Mixed case',
				messageCount: 0,
				provider: 'test',
				model: 'test',
				workingDirectory: '/Work/Proj',
				messages: [],
			});

			const mismatch = await manager.listSessions({
				workingDirectory: '/work/proj',
			});
			t.is(mismatch.length, 0);
		},
	);
}

if (process.platform === 'win32') {
	test.serial(
		'listSessions with workingDirectory filter matches paths differing in case on Windows',
		async t => {
			await manager.createSession({
				title: 'Win Project',
				messageCount: 0,
				provider: 'test',
				model: 'test',
				workingDirectory: 'C:\\Work\\Proj',
				messages: [],
			});

			for (const candidate of [
				'C:\\Work\\Proj',
				'c:\\Work\\Proj',
				'c:\\work\\proj',
				'C:\\work\\proj',
				'C:\\Work\\Proj\\',
				'c:/work/proj',
			]) {
				const filtered = await manager.listSessions({
					workingDirectory: candidate,
				});
				t.is(filtered.length, 1, `expected match for ${candidate}`);
			}

			const other = await manager.listSessions({
				workingDirectory: 'C:\\Work\\Other',
			});
			t.is(other.length, 0);
		},
	);
}

// --- validation ---

test.serial('readSession rejects path traversal IDs', async t => {
	const result = await manager.readSession('../../etc/passwd');
	t.is(result, null);
});

test.serial('readSession handles corrupt JSON gracefully', async t => {
	const session = await manager.createSession({
		title: 'Corrupt test',
		messageCount: 0,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [],
	});

	// Corrupt the session file
	const filePath = join(sessionsDir, `${session.id}.json`);
	await writeFile(filePath, '{invalid json!!!', 'utf-8');

	const result = await manager.readSession(session.id);
	t.is(result, null);
});

test.serial('readSession rejects session with missing fields', async t => {
	const session = await manager.createSession({
		title: 'Missing fields',
		messageCount: 0,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [],
	});

	// Write a partial session (missing messages)
	const filePath = join(sessionsDir, `${session.id}.json`);
	await writeFile(
		filePath,
		JSON.stringify({id: session.id, title: 'partial'}),
		'utf-8',
	);

	const result = await manager.readSession(session.id);
	t.is(result, null);
});

test.serial(
	'listSessions filters invalid metadata from index',
	async t => {
		// Manually write invalid entries to the index
		const indexPath = join(sessionsDir, 'sessions.json');
		await writeFile(
			indexPath,
			JSON.stringify([
				{id: 'not-valid', title: 123}, // invalid: title is not string
				{
					id: '11111111-1111-1111-1111-111111111111',
					title: 'Valid',
					createdAt: '2024-01-01T00:00:00Z',
					lastAccessedAt: '2024-01-01T00:00:00Z',
					messageCount: 0,
					provider: 'test',
					model: 'test',
					workingDirectory: '/tmp',
				},
			]),
			'utf-8',
		);

		const sessions = await manager.listSessions();
		t.is(sessions.length, 1);
		t.is(sessions[0].title, 'Valid');
	},
);

// --- getSessionDirectory ---

test.serial('getSessionDirectory returns the sessions path', async t => {
	const dir = manager.getSessionDirectory();
	t.true(dir.endsWith('sessions'));
});

// --- atomic writes ---

test.serial('saveSession leaves no .tmp files on success', async t => {
	await manager.createSession({
		title: 'Atomic test',
		messageCount: 0,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [],
	});

	const entries = await readdir(sessionsDir);
	const tmpFiles = entries.filter(e => e.endsWith('.tmp'));
	t.is(tmpFiles.length, 0, 'No .tmp files should remain after save');
});

test.serial(
	'session file is valid JSON after save (atomic write integrity)',
	async t => {
		const session = await manager.createSession({
			title: 'Integrity test',
			messageCount: 1,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [{role: 'user', content: 'check'}],
		});

		const filePath = join(sessionsDir, `${session.id}.json`);
		const data = await readFile(filePath, 'utf-8');
		const parsed = JSON.parse(data);
		t.is(parsed.id, session.id);
		t.is(parsed.messages.length, 1);
	},
);

function renameError(code: string): NodeJS.ErrnoException {
	const error = new Error(
		`${code}: injected rename failure`,
	) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

const retrySessionData = {
	title: 'Retry test',
	messageCount: 0,
	provider: 'test',
	model: 'test',
	workingDirectory: '/tmp',
	messages: [],
};

test.serial('saveSession retries a transient EPERM rename and succeeds', async t => {
	const indexPath = join(sessionsDir, 'sessions.json');
	let indexFailures = 0;

	setRenameForTests(async (from, to) => {
		if (to === indexPath && indexFailures < 2) {
			indexFailures++;
			throw renameError('EPERM');
		}
		await rename(from, to);
	});

	const session = await manager.createSession(retrySessionData);

	t.is(indexFailures, 2, 'the index rename should have been retried twice');
	const index = JSON.parse(await readFile(indexPath, 'utf-8')) as Array<{
		id: string;
	}>;
	t.true(index.some(entry => entry.id === session.id));
	const tmpFiles = (await readdir(sessionsDir)).filter(e => e.endsWith('.tmp'));
	t.is(tmpFiles.length, 0, 'no temp file should survive a successful retry');
});

test.serial('saveSession does not retry a permanent rename error', async t => {
	let attempts = 0;

	setRenameForTests(async () => {
		attempts++;
		throw renameError('ENOSPC');
	});

	await t.throwsAsync(manager.createSession(retrySessionData), {code: 'ENOSPC'});
	t.is(attempts, 1, 'a non-retryable errno must surface on the first attempt');
	const tmpFiles = (await readdir(sessionsDir)).filter(e => e.endsWith('.tmp'));
	t.is(tmpFiles.length, 0, 'the temp file must be cleaned up on failure');
});

test.serial('saveSession gives up after the retry budget', async t => {
	let attempts = 0;

	setRenameForTests(async () => {
		attempts++;
		throw renameError('EPERM');
	});

	await t.throwsAsync(manager.createSession(retrySessionData), {code: 'EPERM'});
	t.is(attempts, 9, 'one initial attempt plus eight retries');
});

(process.platform === 'win32' ? test.serial : test.skip)(
	'saveSession survives an index reader holding the file open (Windows sharing violation)',
	async t => {
		const indexPath = join(sessionsDir, 'sessions.json');
		const handle = await open(indexPath, 'r');
		let closed = false;

		try {
			const pending = manager.createSession(retrySessionData);
			// Let the first index rename hit the sharing violation, then let go:
			// this is the shape of the reported bug, where the reader lives in a
			// second Nanocoder process and closes the file milliseconds later.
			await new Promise<void>(resolve => {
				setTimeout(resolve, 5);
			});
			await handle.close();
			closed = true;

			const session = await pending;
			const index = JSON.parse(await readFile(indexPath, 'utf-8')) as Array<{
				id: string;
			}>;
			t.true(index.some(entry => entry.id === session.id));
		} finally {
			if (!closed) {
				await handle.close().catch(() => {});
			}
		}
	},
);

// --- index recovery ---

test.serial(
	'listSessions recovers from corrupt index by scanning files',
	async t => {
		// Create a session first
		const session = await manager.createSession({
			title: 'Recoverable',
			messageCount: 1,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [{role: 'user', content: 'survive'}],
		});

		// Corrupt the index
		const indexPath = join(sessionsDir, 'sessions.json');
		await writeFile(indexPath, '!!!corrupt!!!', 'utf-8');

		// listSessions should rebuild from session files
		const sessions = await manager.listSessions();
		t.is(sessions.length, 1);
		t.is(sessions[0].id, session.id);
		t.is(sessions[0].title, 'Recoverable');
	},
);

test.serial(
	'listSessions recovers from deleted index by scanning files',
	async t => {
		const session = await manager.createSession({
			title: 'Deleted index',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		// Delete the index file
		const indexPath = join(sessionsDir, 'sessions.json');
		await unlink(indexPath);

		const sessions = await manager.listSessions();
		t.is(sessions.length, 1);
		t.is(sessions[0].id, session.id);
	},
);

test.serial(
	'listSessions recovers from empty index when files exist',
	async t => {
		const session = await manager.createSession({
			title: 'Empty index',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		// Write empty array to index
		const indexPath = join(sessionsDir, 'sessions.json');
		await writeFile(indexPath, '[]', 'utf-8');

		// Empty but valid index — no recovery needed (could be intentional)
		const sessions = await manager.listSessions();
		t.is(sessions.length, 0);

		// But if index has entries that are all invalid, recovery kicks in
		await writeFile(indexPath, '[{"bad": true}]', 'utf-8');

		// Create the file first so there's something to recover
		const mgr2 = new SessionManager(sessionsDir);
		await mgr2.initialize();
		const sessions2 = await mgr2.listSessions();
		t.is(sessions2.length, 1);
		t.is(sessions2[0].id, session.id);
	},
);

test.serial(
	'recovery ignores corrupt session files during rebuild',
	async t => {
		const session = await manager.createSession({
			title: 'Good session',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		// Add a corrupt session file
		await writeFile(
			join(sessionsDir, '00000000-0000-0000-0000-000000000001.json'),
			'not json',
			'utf-8',
		);

		// Corrupt the index to trigger rebuild
		await writeFile(
			join(sessionsDir, 'sessions.json'),
			'corrupt',
			'utf-8',
		);

		const sessions = await manager.listSessions();
		t.is(sessions.length, 1);
		t.is(sessions[0].id, session.id);
	},
);

// --- enforceSessionLimits ---

test.serial(
	'enforceSessionLimits deletes oldest sessions and their artifacts when over limit',
	async t => {
		const prevConfigDir = process.env.NANOCODER_CONFIG_DIR;
		const customConfigDir = join(testDir, 'config');
		await mkdir(customConfigDir, {recursive: true});
		process.env.NANOCODER_CONFIG_DIR = customConfigDir;

		try {
			await writeFile(
				join(customConfigDir, 'nanocoder-preferences.json'),
				JSON.stringify({
					nanocoder: {
						sessions: {
							maxSessions: 2,
						},
					},
				}),
				'utf-8',
			);
			reloadAppConfig();

			const limitDir = join(testDir, 'limit-test');
			const artifacts = new ArtifactManager(join(testDir, 'limit-artifacts'));
			const limitManager = new SessionManager(limitDir, artifacts);
			await limitManager.initialize();

			// Create 3 sessions with staggered timestamps and write artifacts for each
			const ids: string[] = [];
			for (let i = 0; i < 3; i++) {
				const session = await limitManager.createSession({
					title: `Session ${i}`,
					messageCount: 0,
					provider: 'test',
					model: 'test',
					workingDirectory: '/tmp',
					messages: [],
				});
				ids.push(session.id);
				await artifacts.writeArtifact(
					session.id,
					'implementation_plan',
					`# Plan for session ${i}\n`,
				);
				// Small delay for distinct timestamps
				await new Promise(r => setTimeout(r, 10));
			}

			// Since maxSessions is 2, creating the 3rd session triggers enforceSessionLimits
			// and trims the oldest session (ids[0])
			const sessions = await limitManager.listSessions();
			t.is(sessions.length, 2);
			t.false(sessions.some(s => s.id === ids[0]));
			t.true(sessions.some(s => s.id === ids[1]));
			t.true(sessions.some(s => s.id === ids[2]));

			// Oldest session's JSON file should be unlinked
			const oldestFile = await limitManager.readSession(ids[0]);
			t.is(oldestFile, null);

			// Oldest session's artifact directory should be deleted
			const oldestArtifact = await artifacts.readArtifact(
				ids[0],
				'implementation_plan',
			);
			t.is(oldestArtifact, null);

			// Remaining sessions' files and artifacts should remain intact
			t.truthy(await limitManager.readSession(ids[1]));
			t.truthy(await limitManager.readSession(ids[2]));
			t.truthy(await artifacts.readArtifact(ids[1], 'implementation_plan'));
			t.truthy(await artifacts.readArtifact(ids[2], 'implementation_plan'));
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

// --- cleanupOldSessions ---

test.serial(
	'cleanupOldSessions removes sessions older than retention',
	async t => {
		const session = await manager.createSession({
			title: 'Old session',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		// Backdate the index entry to 60 days ago
		const indexPath = join(sessionsDir, 'sessions.json');
		const indexData = await readFile(indexPath, 'utf-8');
		const index = JSON.parse(indexData);
		const oldDate = new Date();
		oldDate.setDate(oldDate.getDate() - 60);
		index[0].lastAccessedAt = oldDate.toISOString();
		await writeFile(indexPath, JSON.stringify(index), 'utf-8');
		const artifacts = new ArtifactManager(join(testDir, 'artifacts'));
		await artifacts.writeArtifact(
			session.id,
			'implementation_plan',
			'# Old plan\n',
		);

		// Re-initialize to trigger cleanup (default retention is 30 days)
		const mgr2 = new SessionManager(sessionsDir, artifacts);
		await mgr2.initialize();

		const sessions = await mgr2.listSessions();
		t.is(sessions.length, 0);

		// File should also be deleted
		const result = await mgr2.readSession(session.id);
		t.is(result, null);
		t.is(await artifacts.readArtifact(session.id, 'implementation_plan'), null);
	},
);

test.serial(
	'cleanupOldSessions keeps sessions within retention period',
	async t => {
		await manager.createSession({
			title: 'Recent session',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		// Re-initialize (triggers cleanup)
		const mgr2 = new SessionManager(sessionsDir);
		await mgr2.initialize();

		const sessions = await mgr2.listSessions();
		t.is(sessions.length, 1);
		t.is(sessions[0].title, 'Recent session');
	},
);

// --- concurrent lock serialization ---

test.serial(
	'concurrent saveSession calls are serialized via lock',
	async t => {
		const session = await manager.createSession({
			title: 'Concurrent test',
			messageCount: 1,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [{role: 'user', content: 'start'}],
		});

		// Fire 5 concurrent saves with different message counts
		const saves = Array.from({length: 5}, (_, i) =>
			manager.saveSession({
				...session,
				messageCount: i + 2,
				messages: [
					...session.messages,
					{role: 'assistant', content: `reply ${i}`},
				],
			}),
		);

		await Promise.all(saves);

		// Index should have exactly 1 entry (not 5 duplicates)
		const sessions = await manager.listSessions();
		t.is(sessions.length, 1);
		t.is(sessions[0].id, session.id);
	},
);

test.serial(
	'saveSession rejects a stale read after another process writes and succeeds after reload',
	async t => {
		const created = await manager.createSession({
			title: 'Two processes',
			messageCount: 1,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [{role: 'user', content: 'start'}],
		});
		const other = new SessionManager(sessionsDir);
		await other.initialize();

		const first = await manager.readSession(created.id);
		const second = await other.readSession(created.id);
		t.truthy(first);
		t.truthy(second);
		if (!first || !second) return;

		first.messages.push({role: 'assistant', content: 'first reply'});
		first.messageCount = first.messages.length;
		await manager.saveSession(first);

		second.messages.push({role: 'assistant', content: 'second reply'});
		second.messageCount = second.messages.length;
		await t.throwsAsync(other.saveSession(second), {
			instanceOf: SessionSaveConflictError,
			message: /changed on disk since it was read/,
		});

		const reloaded = await other.readSession(created.id);
		if (!reloaded) {
			t.fail('session disappeared after conflict');
			return;
		}
		t.is(reloaded.messages.at(-1)?.content, 'first reply');
		reloaded.messages.push({role: 'assistant', content: 'merged after reload'});
		reloaded.messageCount = reloaded.messages.length;
		await other.saveSession(reloaded);

		const final = await manager.readSession(created.id);
		t.is(final?.messages.at(-1)?.content, 'merged after reload');
	},
);

// --- full lifecycle ---

test.serial(
	'full lifecycle: create → update → read → load → delete',
	async t => {
		// Create
		const session = await manager.createSession({
			title: 'Lifecycle',
			messageCount: 1,
			provider: 'test',
			model: 'test-model',
			workingDirectory: '/tmp',
			messages: [{role: 'user', content: 'hello'}],
		});
		t.truthy(session.id);

		// Update
		session.messages.push({role: 'assistant', content: 'hi'});
		session.messageCount = 2;
		await manager.saveSession(session);

		// Read (no side effects)
		const read = await manager.readSession(session.id);
		t.is(read!.messageCount, 2);
		t.is(read!.messages.length, 2);

		// Load (updates lastAccessedAt)
		await new Promise(r => setTimeout(r, 10));
		const loaded = await manager.loadSession(session.id);
		t.truthy(loaded);
		t.not(loaded!.lastAccessedAt, session.lastAccessedAt);

		// Verify in listing
		const sessions = await manager.listSessions();
		t.is(sessions.length, 1);
		t.is(sessions[0].title, 'Lifecycle');

		// Delete
		await manager.deleteSession(session.id);
		const afterDelete = await manager.listSessions();
		t.is(afterDelete.length, 0);
		t.is(await manager.readSession(session.id), null);
	},
);

// --- index consistency ---

test.serial(
	'index stays consistent after interleaved create and delete',
	async t => {
		const s1 = await manager.createSession({
			title: 'Keep',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});
		const s2 = await manager.createSession({
			title: 'Delete',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});
		const s3 = await manager.createSession({
			title: 'Also keep',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		await manager.deleteSession(s2.id);

		const sessions = await manager.listSessions();
		t.is(sessions.length, 2);
		const ids = sessions.map(s => s.id);
		t.true(ids.includes(s1.id));
		t.true(ids.includes(s3.id));
		t.false(ids.includes(s2.id));
	},
);

test.serial(
	'index and files stay in sync after multiple operations',
	async t => {
		// Create 3 sessions
		for (let i = 0; i < 3; i++) {
			await manager.createSession({
				title: `Session ${i}`,
				messageCount: 0,
				provider: 'test',
				model: 'test',
				workingDirectory: '/tmp',
				messages: [],
			});
		}

		const sessions = await manager.listSessions();
		t.is(sessions.length, 3);

		// Verify each session in the index has a corresponding file
		for (const meta of sessions) {
			const session = await manager.readSession(meta.id);
			t.truthy(session, `Session file should exist for ${meta.id}`);
			t.is(session!.title, meta.title);
		}

		// Verify no extra session files exist beyond what's in the index
		const entries = await readdir(sessionsDir);
		const jsonFiles = entries.filter(
			e => e.endsWith('.json') && e !== 'sessions.json',
		);
		t.is(jsonFiles.length, sessions.length);
	},
);

// --- saveSession (lastAccessedAt) ---

test.serial(
	'saveSession trusts the caller-supplied lastAccessedAt (does not force "now")',
	async t => {
		// Callers (autosave, renameSession, and test helpers that simulate
		// time passing) rely on being able to set an explicit lastAccessedAt
		// via saveSession(). It must not silently override that value.
		const session = await manager.createSession({
			title: 'Explicit timestamp test',
			messageCount: 1,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [{role: 'user', content: 'hi'}],
		});

		const explicitPast = new Date(Date.now() - 60_000).toISOString();
		await manager.saveSession({...session, lastAccessedAt: explicitPast});

		const loaded = await manager.readSession(session.id);
		t.is(loaded!.lastAccessedAt, explicitPast);

		const [indexed] = await manager.listSessions();
		t.is(indexed.lastAccessedAt, explicitPast);
	},
);

// --- renameSession ---

test.serial('renameSession persists the new title and sets the flag', async t => {
	const session = await manager.createSession({
		title: 'Original title',
		messageCount: 0,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [],
	});

	const originalLastAccessed = session.lastAccessedAt;
	await new Promise(r => setTimeout(r, 10));

	const renamed = await manager.renameSession(session.id, 'New title');
	t.truthy(renamed);
	t.is(renamed!.title, 'New title');
	t.is(renamed!.titleManuallySet, true);
	t.not(renamed!.lastAccessedAt, originalLastAccessed);

	const loaded = await manager.readSession(session.id);
	t.is(loaded!.title, 'New title');
	t.is(loaded!.titleManuallySet, true);
});

test.serial('renameSession trims surrounding whitespace', async t => {
	const session = await manager.createSession({
		title: 'Original',
		messageCount: 0,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [],
	});

	const renamed = await manager.renameSession(session.id, '  Trimmed  ');
	t.is(renamed!.title, 'Trimmed');
});

test.serial('renameSession rejects an empty title', async t => {
	const session = await manager.createSession({
		title: 'Original',
		messageCount: 0,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [],
	});

	await t.throwsAsync(() => manager.renameSession(session.id, '   '), {
		message: /cannot be empty/,
	});
});

test.serial('renameSession rejects an over-length title', async t => {
	const session = await manager.createSession({
		title: 'Original',
		messageCount: 0,
		provider: 'test',
		model: 'test',
		workingDirectory: '/tmp',
		messages: [],
	});

	await t.throwsAsync(
		() => manager.renameSession(session.id, 'x'.repeat(101)),
		{message: /100 characters or less/},
	);
});

test.serial('renameSession returns null for a non-existent session', async t => {
	const result = await manager.renameSession(
		'00000000-0000-0000-0000-000000000000',
		'New title',
	);
	t.is(result, null);
});

test.serial(
	'renameSession-set title survives a later autosave-style save',
	async t => {
		const session = await manager.createSession({
			title: 'Original',
			messageCount: 0,
			provider: 'test',
			model: 'test',
			workingDirectory: '/tmp',
			messages: [],
		});

		const renamed = await manager.renameSession(session.id, 'Kept title');
		t.truthy(renamed);

		// Simulate autosave deriving a new title from the latest message,
		// but respecting titleManuallySet (same guard as useSessionAutosave.ts).
		const reread = await manager.readSession(session.id);
		if (!reread!.titleManuallySet) {
			reread!.title = 'Auto-derived title';
		}
		await manager.saveSession(reread!);

		const loaded = await manager.readSession(session.id);
		t.is(loaded!.title, 'Kept title');
	},
);

test('titleGenerated round-trips through save and read', async t => {
	const session = await manager.createSession({
		title: 'hi',
		messageCount: 1,
		provider: 'ollama',
		model: 'qwen3',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});

	await manager.saveSession({
		...session,
		title: 'Fix Login Bug',
		titleGenerated: true,
	});

	const reloaded = await manager.readSession(session.id);
	t.is(reloaded?.title, 'Fix Login Bug');
	t.true(reloaded?.titleGenerated);
});

test('titleGenerated survives an index rebuild', async t => {
	const session = await manager.createSession({
		title: 'hi',
		messageCount: 1,
		provider: 'ollama',
		model: 'qwen3',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	await manager.saveSession({
		...session,
		title: 'Fix Login Bug',
		titleGenerated: true,
	});

	// Corrupt the index so listSessions is forced to rebuild it from the
	// session files on disk. rebuildIndex hand-lists every metadata field,
	// so a field missing there is dropped silently.
	await writeFile(join(sessionsDir, 'sessions.json'), 'not json at all');

	const listed = await manager.listSessions();
	const found = listed.find(s => s.id === session.id);
	t.truthy(found);
	t.true(found?.titleGenerated);
});

test('titleManuallySet also survives an index rebuild', async t => {
	const session = await manager.createSession({
		title: 'hi',
		messageCount: 1,
		provider: 'ollama',
		model: 'qwen3',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hi'}],
	});
	await manager.renameSession(session.id, 'My Own Name');

	await writeFile(join(sessionsDir, 'sessions.json'), 'not json at all');

	const listed = await manager.listSessions();
	const found = listed.find(s => s.id === session.id);
	t.is(found?.title, 'My Own Name');
	t.true(found?.titleManuallySet);
});

// --- pinned sessions ---

const newSessionData = (title: string) => ({
	title,
	messageCount: 0,
	provider: 'test',
	model: 'test',
	workingDirectory: '/tmp',
	messages: [],
});

test.serial('setPinned marks and clears a session in the file and the index', async t => {
	const session = await manager.createSession(newSessionData('Thread'));

	t.truthy(await manager.setPinned(session.id, true));
	t.true((await manager.readSession(session.id))?.pinned);
	t.true((await manager.listSessions())[0].pinned);

	// Autosave rewrites the session from what it read, so the mark rides along.
	const read = await manager.readSession(session.id);
	await manager.saveSession({...read!, messageCount: 3});
	t.true((await manager.readSession(session.id))?.pinned);

	await manager.setPinned(session.id, false);
	t.is((await manager.readSession(session.id))?.pinned, undefined);
	t.falsy((await manager.listSessions())[0].pinned);
});

test.serial('setPinned survives an index rebuild, rename and a fresh load', async t => {
	const session = await manager.createSession(newSessionData('Thread'));
	await manager.setPinned(session.id, true);
	await manager.renameSession(session.id, 'Renamed');
	t.true((await manager.loadSession(session.id))?.pinned);

	await writeFile(join(sessionsDir, 'sessions.json'), 'not json at all');
	t.true((await manager.listSessions())[0].pinned);
});

test.serial('setPinned returns null for a session that does not exist', async t => {
	t.is(await manager.setPinned('00000000-0000-4000-8000-000000000000', true), null);
	t.is(await manager.setPinned('../escape', true), null);
});

test.serial('setPinned gives an unpinned session a fresh retention window', async t => {
	const session = await manager.createSession(newSessionData('Old thread'));
	const stale = await manager.createSession(newSessionData('Never touched'));
	await manager.setPinned(session.id, true);

	// setPinned reads the session file, not the index, and rewrites the index
	// from it. So both must be old: aging only the index would be undone by the
	// first save and leave the refresh untested.
	const old = new Date(Date.now() - 60 * 86_400_000).toISOString();
	for (const id of [session.id, stale.id]) {
		const file = join(sessionsDir, `${id}.json`);
		const data = JSON.parse(await readFile(file, 'utf-8'));
		data.lastAccessedAt = old;
		await writeFile(file, JSON.stringify(data), 'utf-8');
	}
	const indexPath = join(sessionsDir, 'sessions.json');
	const index = JSON.parse(await readFile(indexPath, 'utf-8'));
	for (const entry of index) entry.lastAccessedAt = old;
	await writeFile(indexPath, JSON.stringify(index), 'utf-8');

	await manager.setPinned(session.id, false);

	// A new process starting is what runs the cleanup. The unpinned session was
	// refreshed; the one nobody touched is as old as it looks and is removed.
	const mgr2 = new SessionManager(sessionsDir);
	await mgr2.initialize();
	t.deepEqual((await mgr2.listSessions()).map(s => s.id), [session.id]);
});

test.serial('cleanupOldSessions keeps a pinned session and still removes the unpinned ones', async t => {
	const artifacts = new ArtifactManager(join(testDir, 'pinned-artifacts'));
	const mgr = new SessionManager(sessionsDir, artifacts);
	await mgr.initialize();
	const pinned = await mgr.createSession(newSessionData('Pinned'));
	const unpinned = await mgr.createSession(newSessionData('Unpinned'));
	await mgr.setPinned(pinned.id, true);
	await artifacts.writeArtifact(pinned.id, 'implementation_plan', '# Keep\n');
	await artifacts.writeArtifact(unpinned.id, 'implementation_plan', '# Drop\n');

	// Both sit past the 30 day default.
	const indexPath = join(sessionsDir, 'sessions.json');
	const index = JSON.parse(await readFile(indexPath, 'utf-8'));
	for (const entry of index) {
		entry.lastAccessedAt = new Date(Date.now() - 60 * 86_400_000).toISOString();
	}
	await writeFile(indexPath, JSON.stringify(index), 'utf-8');

	// A new process starting is what runs the cleanup.
	const restarted = new SessionManager(sessionsDir, artifacts);
	await restarted.initialize();

	t.deepEqual((await restarted.listSessions()).map(s => s.id), [pinned.id]);
	t.truthy(await restarted.loadSession(pinned.id));
	t.truthy(await artifacts.readArtifact(pinned.id, 'implementation_plan'));
	t.is(await restarted.readSession(unpinned.id), null);
	t.is(await artifacts.readArtifact(unpinned.id, 'implementation_plan'), null);
});

test.serial('enforceSessionLimits does not count or remove pinned sessions', async t => {
	const prevConfigDir = process.env.NANOCODER_CONFIG_DIR;
	const customConfigDir = join(testDir, 'config');
	await mkdir(customConfigDir, {recursive: true});
	process.env.NANOCODER_CONFIG_DIR = customConfigDir;

	try {
		await writeFile(
			join(customConfigDir, 'nanocoder-preferences.json'),
			JSON.stringify({nanocoder: {sessions: {maxSessions: 2, retentionDays: 7}}}),
			'utf-8',
		);
		reloadAppConfig();

		const mgr = new SessionManager(join(testDir, 'limit-pinned'));
		await mgr.initialize();
		t.deepEqual(mgr.getRetention(), {retentionDays: 7, maxSessions: 2});

		const pinned = await mgr.createSession(newSessionData('Pinned'));
		await mgr.setPinned(pinned.id, true);
		// The oldest by access, so it would go first if it were not pinned.
		const index = JSON.parse(await readFile(join(testDir, 'limit-pinned', 'sessions.json'), 'utf-8'));
		index[0].lastAccessedAt = new Date(Date.now() - 86_400_000).toISOString();
		await writeFile(join(testDir, 'limit-pinned', 'sessions.json'), JSON.stringify(index), 'utf-8');

		const ids: string[] = [];
		for (let i = 0; i < 3; i++) {
			ids.push((await mgr.createSession(newSessionData(`Session ${i}`))).id);
		}

		// Two unpinned fit the limit of 2 next to the pinned one; the third
		// pushed out only the oldest unpinned session.
		const remaining = (await mgr.listSessions()).map(s => s.id).sort();
		t.deepEqual(remaining, [pinned.id, ids[1], ids[2]].sort());
	} finally {
		if (prevConfigDir === undefined) {
			delete process.env.NANOCODER_CONFIG_DIR;
		} else {
			process.env.NANOCODER_CONFIG_DIR = prevConfigDir;
		}
		reloadAppConfig();
	}
});

test.serial('deleteSession still removes a pinned session and its artifacts', async t => {
	const artifacts = new ArtifactManager(join(testDir, 'delete-artifacts'));
	const mgr = new SessionManager(sessionsDir, artifacts);
	await mgr.initialize();
	const session = await mgr.createSession(newSessionData('Pinned'));
	await mgr.setPinned(session.id, true);
	await artifacts.writeArtifact(session.id, 'implementation_plan', '# Plan\n');

	await mgr.deleteSession(session.id);

	t.is(await mgr.readSession(session.id), null);
	t.deepEqual(await mgr.listSessions(), []);
	t.is(await artifacts.readArtifact(session.id, 'implementation_plan'), null);
});

// --- forkSession ---

test.serial('forkSession copies messages into a new session', async t => {
	const parent = await manager.createSession({
		title: 'Original',
		messageCount: 2,
		provider: 'ollama',
		model: 'qwen3',
		workingDirectory: '/tmp',
		messages: [
			{role: 'user', content: 'hello'},
			{role: 'assistant', content: 'hi'},
		],
	});

	const fork = await manager.forkSession(parent.id);

	t.truthy(fork);
	t.not(fork!.id, parent.id);
	t.is(fork!.title, 'Original (fork)');
	t.is(fork!.parentId, parent.id);
	t.is(fork!.messageCount, 2);
	t.deepEqual(fork!.messages, parent.messages);
	t.true(fork!.titleManuallySet);
});

test.serial('forkSession does not mutate the parent session', async t => {
	const parent = await manager.createSession({
		title: 'Original',
		messageCount: 1,
		provider: 'ollama',
		model: 'qwen3',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hello'}],
	});

	const fork = await manager.forkSession(parent.id);
	fork!.messages.push({role: 'user', content: 'only in the fork'});
	await manager.saveSession(fork!);

	const reloadedParent = await manager.readSession(parent.id);
	t.is(reloadedParent?.messages.length, 1);
	t.is(reloadedParent?.messageCount, 1);
});

test.serial('forkSession accepts a custom title', async t => {
	const parent = await manager.createSession({
		title: 'Original',
		messageCount: 1,
		provider: 'ollama',
		model: 'qwen3',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hello'}],
	});

	const fork = await manager.forkSession(parent.id, {title: 'Try another way'});
	t.is(fork?.title, 'Try another way');
});

test.serial('forkSession truncates an over-long title', async t => {
	const parent = await manager.createSession({
		title: 'x'.repeat(100),
		messageCount: 0,
		provider: 'ollama',
		model: 'qwen3',
		workingDirectory: '/tmp',
		messages: [],
	});

	const fork = await manager.forkSession(parent.id);
	t.is(fork?.title.length, 100);
});

test.serial('forkSession records the parent in the index', async t => {
	const parent = await manager.createSession({
		title: 'Original',
		messageCount: 1,
		provider: 'ollama',
		model: 'qwen3',
		workingDirectory: '/tmp',
		messages: [{role: 'user', content: 'hello'}],
	});

	const fork = await manager.forkSession(parent.id);
	const listed = await manager.listSessions();
	t.is(listed.find(s => s.id === fork!.id)?.parentId, parent.id);

	// A rebuilt index must keep the relationship too.
	await writeFile(join(sessionsDir, 'sessions.json'), 'not json at all');
	const rebuilt = await manager.listSessions();
	t.is(rebuilt.find(s => s.id === fork!.id)?.parentId, parent.id);
});

test.serial(
	'createSession keeps a fork parent when autosave recreates it',
	async t => {
		const parent = await manager.createSession(newSessionData('Original'));
		const fork = await manager.forkSession(parent.id);
		t.truthy(fork);

		const recreated = await recreateOverUnreadableFile(fork!.id);

		t.is(recreated.parentId, parent.id);
		t.is(
			(await manager.listSessions()).find(s => s.id === fork!.id)?.parentId,
			parent.id,
		);
		t.is((await manager.readSession(fork!.id))?.parentId, parent.id);
	},
);

test.serial('forkSession returns null for an unknown session', async t => {
	t.is(
		await manager.forkSession('11111111-1111-4111-8111-111111111111'),
		null,
	);
});
