import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import {SessionManager} from './session-manager.js';

// Regression coverage for the autosave fast path: `useSessionAutosave` rebuilds a
// session as `{...metadata, messages: []}` and writes it back. If a field exists on
// `Session` but not on `SessionMetadata`, that write silently drops it from disk.
// The type-level guard lives in `toSessionMetadata()` (`satisfies`); these tests
// pin the behaviour in case the guard is ever loosened.

const everyOptionalField = {
	titleManuallySet: true,
	titleGenerated: true,
	pinned: true,
	source: 'run' as const,
	parentId: 'parent-session-id',
};

test('toSessionMetadata keeps every optional Session field', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'session-metadata-shape-'));
	t.teardown(async () => rm(dir, {recursive: true, force: true}));

	const manager = new SessionManager(join(dir, 'sessions'));
	await manager.initialize();

	const session = await manager.createSession({
		title: 'Round trip',
		messageCount: 0,
		provider: 'test',
		model: 'test-model',
		workingDirectory: dir,
		messages: [],
		...everyOptionalField,
	});

	const metadata = await manager.getSessionMetadata(session.id);
	t.truthy(metadata);
	t.deepEqual(
		{
			titleManuallySet: metadata?.titleManuallySet,
			titleGenerated: metadata?.titleGenerated,
			pinned: metadata?.pinned,
			source: metadata?.source,
			parentId: metadata?.parentId,
		},
		everyOptionalField,
	);
});

test('autosave fast path (metadata + empty messages) does not drop fields', async t => {
	const dir = await mkdtemp(join(tmpdir(), 'session-metadata-shape-'));
	t.teardown(async () => rm(dir, {recursive: true, force: true}));

	const manager = new SessionManager(join(dir, 'sessions'));
	await manager.initialize();

	const session = await manager.createSession({
		title: 'Autosave',
		messageCount: 0,
		provider: 'test',
		model: 'test-model',
		workingDirectory: dir,
		messages: [],
		...everyOptionalField,
	});

	// What the hook does after the first save: rebuild from the index entry.
	const metadata = await manager.getSessionMetadata(session.id);
	t.truthy(metadata);
	await manager.saveSession({...metadata!, messages: []});

	const onDisk = await manager.readSession(session.id);
	t.truthy(onDisk);
	t.deepEqual(
		{
			titleManuallySet: onDisk?.titleManuallySet,
			titleGenerated: onDisk?.titleGenerated,
			pinned: onDisk?.pinned,
			source: onDisk?.source,
			parentId: onDisk?.parentId,
		},
		everyOptionalField,
	);
});
