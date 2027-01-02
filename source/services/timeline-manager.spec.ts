import {execFileSync} from 'child_process';
import {existsSync} from 'fs';
import * as path from 'path';
import test from 'ava';
import * as fs from 'fs/promises';
import {MAX_TIMELINE_ENTRIES} from '@/constants';
import {TimelineManager} from './timeline-manager';

async function createTempDir(): Promise<string> {
	const tempDir = path.join(
		process.cwd(),
		'.test-temp',
		`timeline-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	await fs.mkdir(tempDir, {recursive: true});
	return tempDir;
}

async function cleanupTempDir(dir: string): Promise<void> {
	try {
		await fs.rm(dir, {recursive: true, force: true});
	} catch {
		// Ignore cleanup errors
	}
}

async function writeFile(
	dir: string,
	relativePath: string,
	content: string,
): Promise<void> {
	const fullPath = path.join(dir, relativePath);
	await fs.mkdir(path.dirname(fullPath), {recursive: true});
	await fs.writeFile(fullPath, content, 'utf-8');
}

function filesMap(
	entries: Array<[string, string | null]>,
): Map<string, Buffer | null> {
	return new Map(
		entries.map(([relative, content]) => [
			relative,
			content === null ? null : Buffer.from(content),
		]),
	);
}

test.serial('TimelineManager captures existing file before-images', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'src/a.ts', 'version-1');
		const manager = new TimelineManager(tempDir, 'session-one');

		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: src/a.ts',
			truncateToMessageIndex: 2,
			files: await manager.snapshotPaths(['src/a.ts']),
		});

		t.truthy(entry);
		t.is(entry?.seq, 1);
		t.deepEqual(entry?.filesChanged, ['src/a.ts']);
		t.is(entry?.truncateToMessageIndex, 2);

		const listed = await manager.list();
		t.is(listed.length, 1);
		t.is(listed[0].id, entry?.id);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager records nonexistent files as created', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-created');
		const snapshots = await manager.snapshotPaths(['brand-new.ts']);
		t.is(snapshots.get('brand-new.ts'), null);

		const entry = await manager.capture({
			toolCallId: 'call-new',
			toolName: 'write_file',
			title: 'write_file: brand-new.ts',
			truncateToMessageIndex: 1,
			files: snapshots,
		});

		t.truthy(entry);
		t.deepEqual(entry?.filesChanged, ['brand-new.ts']);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager skips capture when no files are provided', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-empty');
		const entry = await manager.capture({
			toolCallId: 'call-empty',
			toolName: 'execute_bash',
			title: 'execute_bash',
			truncateToMessageIndex: 0,
			files: new Map(),
		});
		t.is(entry, null);
		t.deepEqual(await manager.list(), []);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager revert restores earlier content in reverse order', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'a.ts', 'v1');
		const manager = new TimelineManager(tempDir, 'session-revert');

		const first = await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'step 1',
			truncateToMessageIndex: 1,
			files: filesMap([['a.ts', 'v1']]),
		});
		await writeFile(tempDir, 'a.ts', 'v2');

		const second = await manager.capture({
			toolCallId: 'c2',
			toolName: 'write_file',
			title: 'step 2',
			truncateToMessageIndex: 3,
			files: filesMap([['a.ts', 'v2']]),
		});
		await writeFile(tempDir, 'a.ts', 'v3');

		t.truthy(first);
		t.truthy(second);

		const result = await manager.revertTo(first!.id);
		t.is(result.revertedTo.id, first!.id);
		t.true(result.filesRestored.includes('a.ts'));

		const restored = await fs.readFile(path.join(tempDir, 'a.ts'), 'utf-8');
		t.is(restored, 'v1');
		t.deepEqual(await manager.list(), []);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager revert of a later entry keeps earlier checkpoints', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-partial');
		const first = await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'step 1',
			truncateToMessageIndex: 1,
			files: filesMap([['a.ts', 'v1']]),
		});
		const second = await manager.capture({
			toolCallId: 'c2',
			toolName: 'write_file',
			title: 'step 2',
			truncateToMessageIndex: 3,
			files: filesMap([['b.ts', null]]),
		});
		await writeFile(tempDir, 'b.ts', 'b2');

		await manager.revertTo(second!.id);
		t.is((await manager.list()).length, 1);
		t.is((await manager.list())[0].id, first!.id);
		t.false(existsSync(path.join(tempDir, 'b.ts')));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager revert groups turns by turnId, not message index', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'a.ts', 'a-agent');
		await writeFile(tempDir, 'b.ts', 'b-agent');
		const manager = new TimelineManager(tempDir, 'session-turn-id');

		// Compaction renumbers the history, so a later prompt's index can equal
		// an earlier prompt's last tool checkpoint. They are still two turns.
		const first = await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'first prompt',
			truncateToMessageIndex: 4,
			turnId: 'turn-a',
			promptText: 'first prompt',
			files: filesMap([['a.ts', 'a-before']]),
		});
		const second = await manager.capture({
			toolCallId: 'c2',
			toolName: 'write_file',
			title: 'second prompt',
			truncateToMessageIndex: 4,
			turnId: 'turn-b',
			promptText: 'second prompt',
			files: filesMap([['b.ts', 'b-before']]),
		});

		await manager.recordAfter(second!.id);

		// The picker and the confirmation dialog must agree on the same turn.
		t.deepEqual((await manager.describeRevert(second!.id)).restore, ['b.ts']);

		const result = await manager.revertTo(second!.id);
		t.deepEqual(result.filesRestored, ['b.ts']);
		t.is(await fs.readFile(path.join(tempDir, 'a.ts'), 'utf-8'), 'a-agent');
		t.is(await fs.readFile(path.join(tempDir, 'b.ts'), 'utf-8'), 'b-before');
		const left = await manager.list();
		t.is(left.length, 1);
		t.is(left[0].id, first!.id);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager revert deletes files created after the checkpoint', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-delete');
		const entry = await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'create',
			truncateToMessageIndex: 1,
			files: filesMap([['created.ts', null]]),
		});
		await writeFile(tempDir, 'created.ts', 'new file');

		await manager.revertTo(entry!.id);
		t.false(existsSync(path.join(tempDir, 'created.ts')));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager revert reports a missing before-image as failed', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-missing-snapshot');
		const entry = await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'edit',
			truncateToMessageIndex: 1,
			files: filesMap([['a.ts', 'before']]),
		});

		// Simulate a pruned or corrupted snapshot. The file on disk is left
		// untouched, and the revert must say so instead of returning a clean
		// result that implies every path was restored.
		await fs.rm(
			path.join(
				tempDir,
				'.nanocoder',
				'timeline',
				'session-missing-snapshot',
				'entries',
				entry!.id,
				'files',
				'a.ts',
			),
		);

		const result = await manager.revertTo(entry!.id);
		t.deepEqual(result.filesRestored, []);
		t.deepEqual(result.filesFailed, ['a.ts']);
		// No before-image bytes remain to retry with, so the entry is dropped
		// instead of stranding an unrecoverable checkpoint.
		t.deepEqual(await manager.list(), []);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager prunes oldest entries past the retention cap', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-prune');
		for (let i = 0; i < MAX_TIMELINE_ENTRIES + 3; i++) {
			await manager.capture({
				toolCallId: `c${i}`,
				toolName: 'write_file',
				title: `step ${i + 1}`,
				truncateToMessageIndex: i,
				files: filesMap([[`f${i}.ts`, `content-${i}`]]),
			});
		}

		const listed = await manager.list();
		t.is(listed.length, MAX_TIMELINE_ENTRIES);
		t.is(listed[0].seq, 4);
		t.is(listed[listed.length - 1].seq, MAX_TIMELINE_ENTRIES + 3);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager clear removes the session directory', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-clear');
		await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'step',
			truncateToMessageIndex: 0,
			files: filesMap([['a.ts', 'x']]),
		});
		const timelineDir = path.join(
			tempDir,
			'.nanocoder',
			'timeline',
			'session-clear',
		);
		t.true(existsSync(timelineDir));
		await manager.clear();
		t.false(existsSync(timelineDir));
		t.deepEqual(await manager.list(), []);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager truncateAfter drops checkpoints at or past the message index', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-truncate');
		await writeFile(tempDir, 'a.ts', 'before');
		await writeFile(tempDir, 'b.ts', 'before');

		const kept = await manager.capture({
			toolCallId: 'c-keep',
			toolName: 'write_file',
			title: 'keep',
			truncateToMessageIndex: 0,
			files: filesMap([['a.ts', 'before']]),
		});
		const dropped = await manager.capture({
			toolCallId: 'c-drop',
			toolName: 'write_file',
			title: 'drop',
			truncateToMessageIndex: 2,
			files: filesMap([['b.ts', 'before']]),
		});
		t.truthy(kept);
		t.truthy(dropped);

		await manager.truncateAfter(2);

		const remaining = await manager.list();
		t.is(remaining.length, 1);
		t.is(remaining[0].id, kept?.id);

		const droppedDir = path.join(
			tempDir,
			'.nanocoder',
			'timeline',
			'session-truncate',
			'entries',
			dropped?.id ?? '',
		);
		t.false(existsSync(droppedDir));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager rejects unsafe session ids', t => {
	t.throws(() => new TimelineManager('/tmp', '../escape'), {
		message: /Invalid timeline session id/,
	});
	t.throws(() => new TimelineManager('/tmp', 'foo/bar'), {
		message: /Invalid timeline session id/,
	});
});

test.serial('TimelineManager revertTo throws for unknown checkpoint', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-missing');
		await t.throwsAsync(manager.revertTo('does-not-exist'), {
			message: /does not exist/,
		});
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager toRelativePath rejects paths outside the workspace', t => {
	const manager = new TimelineManager('/tmp/workspace', 'session-paths');
	t.is(manager.toRelativePath('/tmp/workspace/src/a.ts'), 'src/a.ts');
	t.is(manager.toRelativePath('/etc/passwd'), null);
});

test.serial('TimelineManager excludes its own data from capture', t => {
	const manager = new TimelineManager('/tmp/workspace', 'session-self');
	// Otherwise each opaque capture would snapshot the previous one: user
	// projects have no reason to gitignore .nanocoder/timeline.
	t.is(manager.toRelativePath('.nanocoder/timeline/other/timeline.json'), null);
	t.is(manager.toRelativePath('.nanocoder/checkpoints/foo/files/a.ts'), null);
	// Everything else under .nanocoder stays capturable - skills and commands
	// are ordinary project files the agent is expected to edit.
	t.is(
		manager.toRelativePath('.nanocoder/commands/review.md'),
		'.nanocoder/commands/review.md',
	);
});

test.serial('TimelineManager skips binary files when snapshotting', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'text.ts', 'hello');
		await fs.writeFile(
			path.join(tempDir, 'image.bin'),
			Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]),
		);

		const manager = new TimelineManager(tempDir, 'session-binary');
		const snapshots = await manager.snapshotPaths(['text.ts', 'image.bin']);

		// A UTF-8 round-trip would corrupt the binary, so no undo point is
		// better than one that writes back mojibake.
		t.true(snapshots.has('text.ts'));
		t.false(snapshots.has('image.bin'));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager readBefore returns the saved text, and list reports created files', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'src/a.ts', 'version-1');
		const manager = new TimelineManager(tempDir, 'session-read');
		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'execute_bash',
			title: 'execute_bash',
			truncateToMessageIndex: 1,
			files: new Map([
				['src/a.ts', 'version-1'],
				['src/new.ts', null],
			]),
		});
		await writeFile(tempDir, 'src/a.ts', 'version-2');

		t.deepEqual(await manager.readBefore(entry?.id ?? '', 'src/a.ts'), {
			kind: 'text',
			content: 'version-1',
		});
		// An absolute path inside the workspace names the same file.
		t.deepEqual(
			await manager.readBefore(entry?.id ?? '', path.join(tempDir, 'src/a.ts')),
			{kind: 'text', content: 'version-1'},
		);
		t.deepEqual(await manager.readBefore(entry?.id ?? '', 'src/new.ts'), {
			kind: 'created',
		});
		t.deepEqual((await manager.list())[0].createdFiles, ['src/new.ts']);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager readBefore reports unavailable for binary, unrecorded, reverted and pruned entries', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'text.ts', 'hello');
		await writeFile(tempDir, 'other.ts', 'not captured');
		await fs.writeFile(path.join(tempDir, 'image.bin'), Buffer.from([0x89, 0x00]));
		const manager = new TimelineManager(tempDir, 'session-unavailable');
		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file',
			truncateToMessageIndex: 1,
			files: await manager.snapshotPaths(['text.ts', 'image.bin']),
		});
		const id = entry?.id ?? '';

		// Binary files are dropped at capture, so they look like any other
		// path the checkpoint does not hold. Neither returns content.
		for (const file of ['image.bin', 'other.ts']) {
			const result = await manager.readBefore(id, file);
			t.is(result.kind, 'unavailable', file);
		}
		t.is((await manager.readBefore('no-such-checkpoint', 'text.ts')).kind, 'unavailable');

		// The saved file going missing is reported, not thrown.
		await fs.rm(path.join(tempDir, '.nanocoder', 'timeline', 'session-unavailable', 'entries', id), {
			recursive: true,
		});
		t.is((await manager.readBefore(id, 'text.ts')).kind, 'unavailable');

		await manager.revertTo(id);
		t.is((await manager.readBefore(id, 'text.ts')).kind, 'unavailable');
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager readBefore throws for a path outside the workspace and changes nothing', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'a.ts', 'before');
		const manager = new TimelineManager(tempDir, 'session-escape');
		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', 'before']]),
		});
		const indexPath = path.join(tempDir, '.nanocoder', 'timeline', 'session-escape', 'timeline.json');
		const indexBefore = await fs.readFile(indexPath, 'utf-8');

		for (const bad of ['../outside.txt', path.resolve(tempDir, '..', 'x'), '.nanocoder/timeline/session-escape/timeline.json']) {
			await t.throwsAsync(manager.readBefore(entry?.id ?? '', bad), {
				message: /outside the workspace/,
			});
		}

		await manager.readBefore(entry?.id ?? '', 'a.ts');
		t.is(await fs.readFile(indexPath, 'utf-8'), indexBefore);
		t.is(await fs.readFile(path.join(tempDir, 'a.ts'), 'utf-8'), 'before');
		t.is((await manager.list()).length, 1);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager list reports the turn id, and omits it when none was recorded', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'a.ts', 'v0');
		const manager = new TimelineManager(tempDir, 'session-turn-id');
		const input = {
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', 'v0']]),
		};
		await manager.capture({...input, turnId: 'turn-1'});
		await manager.capture({...input, toolCallId: 'call-2'});

		const [withTurn, withoutTurn] = await manager.list();
		t.is(withTurn.turnId, 'turn-1');
		t.false('turnId' in withoutTurn);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager readBefore does not follow a checkpoint id that escapes the timeline', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'a.ts', 'before');
		const manager = new TimelineManager(tempDir, 'session-tampered');
		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: a.ts',
			truncateToMessageIndex: 1,
			files: new Map([['a.ts', 'before']]),
		});
		const timelineDir = path.join(tempDir, '.nanocoder', 'timeline', 'session-tampered');
		// Where a crafted id would land: <timelineDir>/leak/files/a.ts.
		await writeFile(timelineDir, 'leak/files/a.ts', 'LEAKED');
		t.deepEqual(await manager.readBefore(entry?.id ?? '', 'a.ts'), {
			kind: 'text',
			content: 'before',
		});

		// The index is user-writable JSON on disk, so an id can be anything.
		const tamperedId = '../leak';
		const index = await (manager as any).loadIndex();
		index.entries[0].id = tamperedId;

		const result = await manager.readBefore(tamperedId, 'a.ts');
		t.is(result.kind, 'unavailable');
		t.false(JSON.stringify(result).includes('LEAKED'));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager revert covers every checkpoint in the same turn', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'a.ts', 'a-before');
		await writeFile(tempDir, 'b.ts', 'b-before');
		const manager = new TimelineManager(tempDir, 'session-turn');

		// One assistant turn, two tool calls, so both share a truncation point.
		await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write a.ts',
			truncateToMessageIndex: 4,
			files: filesMap([['a.ts', 'a-before']]),
		});
		const second = await manager.capture({
			toolCallId: 'call-2',
			toolName: 'write_file',
			title: 'write b.ts',
			truncateToMessageIndex: 4,
			files: filesMap([['b.ts', 'b-before']]),
		});
		await writeFile(tempDir, 'a.ts', 'a-after');
		await writeFile(tempDir, 'b.ts', 'b-after');

		const result = await manager.revertTo(second!.id);

		// Reverting only the second call would erase the first from the
		// conversation while leaving its edit on disk.
		t.is(await fs.readFile(path.join(tempDir, 'a.ts'), 'utf-8'), 'a-before');
		t.is(await fs.readFile(path.join(tempDir, 'b.ts'), 'utf-8'), 'b-before');
		t.is(result.revertedTo.toolCallId, 'call-1');
		t.deepEqual(await manager.list(), []);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager revert keeps checkpoints from earlier turns', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-turns');
		await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'turn one',
			truncateToMessageIndex: 1,
			files: filesMap([['a.ts', 'v1']]),
		});
		const second = await manager.capture({
			toolCallId: 'call-2',
			toolName: 'write_file',
			title: 'turn two',
			truncateToMessageIndex: 4,
			files: filesMap([['b.ts', 'v1']]),
		});

		await manager.revertTo(second!.id);
		const remaining = await manager.list();
		t.is(remaining.length, 1);
		t.is(remaining[0].toolCallId, 'call-1');
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager refuses index paths that escape the workspace', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'a.ts', 'safe');
		const manager = new TimelineManager(tempDir, 'session-tamper');
		const entry = await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'step',
			truncateToMessageIndex: 0,
			files: filesMap([['a.ts', 'safe']]),
		});

		// Rewrite the on-disk index the way a corrupted or tampered file would.
		const indexPath = path.join(
			tempDir,
			'.nanocoder',
			'timeline',
			'session-tamper',
			'timeline.json',
		);
		const index = JSON.parse(await fs.readFile(indexPath, 'utf-8'));
		index.entries[0].filesChanged = ['../escaped.ts'];
		index.entries[0].createdFiles = ['../escaped.ts'];
		await fs.writeFile(indexPath, JSON.stringify(index), 'utf-8');

		const fresh = new TimelineManager(tempDir, 'session-tamper');
		const result = await fresh.revertTo(entry!.id);

		t.deepEqual(result.filesRestored, []);
		// The path was not restored, so it must be reported rather than
		// silently dropped from a result the caller treats as complete.
		t.deepEqual(result.filesFailed, ['../escaped.ts']);
		t.false(existsSync(path.join(path.dirname(tempDir), 'escaped.ts')));
		// Unsafe index paths can never succeed on retry, so the entry is not retained.
		t.deepEqual(await fresh.list(), []);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

// chmod-based permission tests: root ignores mode bits and Windows ignores
// chmod on directories, so skip there instead of failing confusingly.
const permissionTest =
	process.platform === 'win32' || process.getuid?.() === 0
		? test.serial.skip
		: test.serial;

permissionTest(
	'TimelineManager saves the index atomically over a read-only live file',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new TimelineManager(tempDir, 'session-atomic');
			const indexPath = path.join(
				tempDir,
				'.nanocoder',
				'timeline',
				'session-atomic',
				'timeline.json',
			);
			await manager.capture({
				toolCallId: 'c1',
				toolName: 'write_file',
				title: 'step 1',
				truncateToMessageIndex: 0,
				files: filesMap([['a.ts', 'v1']]),
			});

			// rename(2) only needs write permission on the directory, so an
			// atomic save replaces the file; an in-place write fails with EACCES.
			await fs.chmod(indexPath, 0o444);

			const second = await manager.capture({
				toolCallId: 'c2',
				toolName: 'write_file',
				title: 'step 2',
				truncateToMessageIndex: 2,
				files: filesMap([['b.ts', 'v2']]),
			});

			t.truthy(second);
			t.is((await manager.list()).length, 2);
			const saved = JSON.parse(await fs.readFile(indexPath, 'utf-8'));
			t.is(saved.entries.length, 2);
			const dirListing = await fs.readdir(path.dirname(indexPath));
			t.false(dirListing.some(name => name.endsWith('.tmp')));
		} finally {
			const indexPath = path.join(
				tempDir,
				'.nanocoder',
				'timeline',
				'session-atomic',
				'timeline.json',
			);
			await fs.chmod(indexPath, 0o644).catch(() => {});
			await cleanupTempDir(tempDir);
		}
	},
);

permissionTest(
	'TimelineManager keeps the previous index intact when a save fails',
	async t => {
		const tempDir = await createTempDir();
		try {
			const sessionDir = path.join(
				tempDir,
				'.nanocoder',
				'timeline',
				'session-fail',
			);
			const manager = new TimelineManager(tempDir, 'session-fail');
			await manager.capture({
				toolCallId: 'c1',
				toolName: 'write_file',
				title: 'step 1',
				truncateToMessageIndex: 0,
				files: filesMap([['a.ts', 'v1']]),
			});
			const previousIndex = await fs.readFile(
				path.join(sessionDir, 'timeline.json'),
				'utf-8',
			);

			// The failed save must not promote unsaved checkpoints either:
			// reads after the failure report the index on disk. A read-only
			// session directory blocks any new write, including the save.
			await fs.chmod(path.join(sessionDir, 'timeline.json'), 0o444);
			await fs.chmod(sessionDir, 0o555);
			await t.throwsAsync(
				manager.capture({
					toolCallId: 'c2',
					toolName: 'write_file',
					title: 'step 2',
					truncateToMessageIndex: 2,
					files: filesMap([['b.ts', 'v2']]),
				}),
			);

			const saved = await fs.readFile(
				path.join(sessionDir, 'timeline.json'),
				'utf-8',
			);
			t.is(saved, previousIndex);
			t.is(JSON.parse(saved).entries.length, 1);
			const dirListing = await fs.readdir(sessionDir);
			t.false(dirListing.some(name => name.endsWith('.tmp')));
			// The in-memory cache must match the disk, not the unpersisted write.
			t.is((await manager.list()).length, 1);
		} finally {
			const sessionDir = path.join(
				tempDir,
				'.nanocoder',
				'timeline',
				'session-fail',
			);
			await fs
				.chmod(path.join(sessionDir, 'timeline.json'), 0o644)
				.catch(() => {});
			await fs.chmod(sessionDir, 0o755).catch(() => {});
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial('TimelineManager starts empty when the index file is corrupted', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-corrupt');
		await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'step',
			truncateToMessageIndex: 0,
			files: filesMap([['a.ts', 'v1']]),
		});
		const indexPath = path.join(
			tempDir,
			'.nanocoder',
			'timeline',
			'session-corrupt',
			'timeline.json',
		);
		// A torn write leaves truncated JSON behind.
		await fs.writeFile(indexPath, '{"entries": [', 'utf-8');

		const fresh = new TimelineManager(tempDir, 'session-corrupt');
		t.deepEqual(await fresh.list(), []);

		const entry = await fresh.capture({
			toolCallId: 'c2',
			toolName: 'write_file',
			title: 'recover',
			truncateToMessageIndex: 1,
			files: filesMap([['b.ts', 'v2']]),
		});
		t.truthy(entry);
		t.is(JSON.parse(await fs.readFile(indexPath, 'utf-8')).entries.length, 1);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager prunes timelines from abandoned sessions', async t => {
	const tempDir = await createTempDir();
	try {
		const timelineRoot = path.join(tempDir, '.nanocoder', 'timeline');
		const stale = path.join(timelineRoot, 'old-session');
		await fs.mkdir(stale, {recursive: true});
		await fs.writeFile(path.join(stale, 'timeline.json'), '{}', 'utf-8');
		const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
		await fs.utimes(stale, longAgo, longAgo);

		const manager = new TimelineManager(tempDir, 'session-fresh');
		await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'step',
			truncateToMessageIndex: 0,
			files: filesMap([['a.ts', 'x']]),
		});

		t.false(existsSync(stale), 'the abandoned session directory is removed');
		t.true(existsSync(path.join(timelineRoot, 'session-fresh')));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'TimelineManager prunes abandoned sessions whose lockfile points to a dead process',
	async t => {
		const tempDir = await createTempDir();
		try {
			const timelineRoot = path.join(tempDir, '.nanocoder', 'timeline');
			const stale = path.join(timelineRoot, 'stale-no-lock');
			await fs.mkdir(stale, {recursive: true});
			await fs.writeFile(path.join(stale, 'timeline.json'), '{}', 'utf-8');
			// A lockfile pointing at a PID that cannot exist. isProcessAlive
			// returns false, so the pruner is allowed to remove the dir.
			// Write it before utimes so the utimes call is the final
			// touch on the directory.
			await fs.writeFile(
				path.join(stale, '.lock'),
				JSON.stringify({
					pid: 2_000_000_000,
					startedAt: 0,
					purpose: 'session-active',
				}),
				'utf-8',
			);
			const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
			await fs.utimes(stale, longAgo, longAgo);

			const manager = new TimelineManager(tempDir, 'session-fresh');
			await manager.capture({
				toolCallId: 'c1',
				toolName: 'write_file',
				title: 'step',
				truncateToMessageIndex: 0,
				files: filesMap([['a.ts', 'x']]),
			});

			t.false(existsSync(stale), 'dead-lock stale session is reaped');
			t.true(existsSync(path.join(timelineRoot, 'session-fresh')));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'TimelineManager skips pruning a stale-but-live session (issue #1149)',
	async t => {
		const tempDir = await createTempDir();
		try {
			const timelineRoot = path.join(tempDir, '.nanocoder', 'timeline');
			const active = path.join(timelineRoot, 'active-but-stale');
			await fs.mkdir(active, {recursive: true});
			await fs.writeFile(
				path.join(active, 'timeline.json'),
				'{}',
				'utf-8',
			);
			// Lockfile first so its mtime stays fresh (the age guard reads
			// mtime, not the payload), then backdate only the directory to
			// land it in the "would normally be pruned" set. The lock still
			// points at our own PID, so the pruner must skip it.
			await fs.writeFile(
				path.join(active, '.lock'),
				JSON.stringify({
					pid: process.pid,
					startedAt: Date.now(),
					purpose: 'session-active',
				}),
				'utf-8',
			);
			const longAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
			await fs.utimes(active, longAgo, longAgo);

			const manager = new TimelineManager(tempDir, 'session-fresh');
			await manager.capture({
				toolCallId: 'c1',
				toolName: 'write_file',
				title: 'step',
				truncateToMessageIndex: 0,
				files: filesMap([['a.ts', 'x']]),
			});

			t.true(
				existsSync(active),
				'active session is preserved even when its mtime is stale',
			);
			t.true(existsSync(path.join(timelineRoot, 'session-fresh')));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial('TimelineManager.dispose releases the session lock', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-dispose');
		// Trigger the lock acquisition by writing any entry.
		await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'step',
			truncateToMessageIndex: 0,
			files: filesMap([['a.ts', 'x']]),
		});
		const lockPath = path.join(
			tempDir,
			'.nanocoder',
			'timeline',
			'session-dispose',
			'.lock',
		);
		t.true(existsSync(lockPath), 'lock is acquired on first write');

		await manager.dispose();
		t.false(existsSync(lockPath), 'lock is released on dispose');

		// Calling dispose again is a safe no-op.
		await manager.dispose();
		t.false(existsSync(lockPath));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'TimelineManager.dispose does not throw when the lock was never acquired',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new TimelineManager(tempDir, 'session-never-locked');
			// No capture happened, so tryAcquireSessionLock was never called.
			// A second dispose must still be safe.
			await manager.dispose();
			await manager.dispose();
			t.pass();
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'TimelineManager.clear resets the lock claim so the next capture re-acquires',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new TimelineManager(tempDir, 'session-clear-relock');
			await manager.capture({
				toolCallId: 'c1',
				toolName: 'write_file',
				title: 'step',
				truncateToMessageIndex: 0,
				files: filesMap([['a.ts', 'x']]),
			});
			const lockPath = path.join(
				tempDir,
				'.nanocoder',
				'timeline',
				'session-clear-relock',
				'.lock',
			);
			t.true(existsSync(lockPath), 'lock is acquired on first capture');

			await manager.clear();
			t.false(existsSync(lockPath), 'clear removes the directory incl. lock');

			await manager.capture({
				toolCallId: 'c2',
				toolName: 'write_file',
				title: 'step2',
				truncateToMessageIndex: 1,
				files: filesMap([['b.ts', 'y']]),
			});
			t.true(
				existsSync(lockPath),
				'post-clear capture must re-create the lock (lockHeld was reset)',
			);
			const {isTimelineLockLive} = await import('./timeline-lock.js');
			const sessionDir = path.join(
				tempDir,
				'.nanocoder',
				'timeline',
				'session-clear-relock',
			);
			t.true(
				(await isTimelineLockLive(sessionDir)).live,
				'pruner must see the re-acquired lock as live',
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'TimelineManager reaps a dead predecessor lock on resume under the same id',
	async t => {
		const tempDir = await createTempDir();
		try {
			const timelineRoot = path.join(tempDir, '.nanocoder', 'timeline');
			const sessionDir = path.join(timelineRoot, 'session-resume');
			await fs.mkdir(sessionDir, {recursive: true});
			// Simulate a crashed predecessor: lockfile with a dead PID.
			await fs.writeFile(
				path.join(sessionDir, '.lock'),
				JSON.stringify({
					pid: 2_000_000_000,
					startedAt: 0,
					purpose: 'session-active',
				}),
				'utf-8',
			);

			const manager = new TimelineManager(tempDir, 'session-resume');
			await manager.capture({
				toolCallId: 'c1',
				toolName: 'write_file',
				title: 'step',
				truncateToMessageIndex: 0,
				files: filesMap([['a.ts', 'x']]),
			});

			const raw = await fs.readFile(
				path.join(sessionDir, '.lock'),
				'utf-8',
			);
			t.is(
				JSON.parse(raw).pid,
				process.pid,
				'dead predecessor lock must be reaped and replaced with ours',
			);
			const {isTimelineLockLive} = await import('./timeline-lock.js');
			t.true(
				(await isTimelineLockLive(sessionDir)).live,
				'resumed session must be live-protected after reclaim',
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'TimelineManager re-acquires a lock reaped by another process',
	async t => {
		const tempDir = await createTempDir();
		try {
			const sessionDir = path.join(
				tempDir,
				'.nanocoder',
				'timeline',
				'session-idle',
			);
			const lockPath = path.join(sessionDir, '.lock');
			const a = new TimelineManager(tempDir, 'session-idle');
			await a.capture({
				toolCallId: 'c1',
				toolName: 'write_file',
				title: 'step',
				truncateToMessageIndex: 0,
				files: filesMap([['a.ts', 'x']]),
			});
			t.true(existsSync(lockPath), 'lock is acquired on first capture');

			// A goes idle for 8 days: its lock and directory age past both
			// the lock guard and the session cutoff.
			const longAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
			await fs.utimes(lockPath, longAgo, longAgo);
			await fs.utimes(sessionDir, longAgo, longAgo);

			const b = new TimelineManager(tempDir, 'session-other');
			await b.capture({
				toolCallId: 'c1',
				toolName: 'write_file',
				title: 'step',
				truncateToMessageIndex: 0,
				files: filesMap([['b.ts', 'y']]),
			});
			t.false(existsSync(sessionDir), "B's prune removed A's idle session");

			await a.capture({
				toolCallId: 'c2',
				toolName: 'write_file',
				title: 'step2',
				truncateToMessageIndex: 1,
				files: filesMap([['a.ts', 'z']]),
			});
			t.true(existsSync(lockPath), 'A re-creates its lock on next capture');
			const {isTimelineLockLive} = await import('./timeline-lock.js');
			t.true(
				(await isTimelineLockLive(sessionDir)).live,
				'pruner must see the re-acquired lock as live',
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

// #2653: before-images used to be decoded as UTF-8, so any byte sequence that
// is not valid UTF-8 (Latin-1, Shift-JIS, a stray invalid byte) came back as
// U+FFFD on revert, and capture runs before the tool, so even a refused edit
// was corrupted by a rewind.
const LATIN1_BYTES = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x3d, 0x20, 0x31, 0x0a]);
const INVALID_UTF8_BYTES = Buffer.from([0x61, 0xff, 0xfe, 0x62, 0xc3, 0x28, 0x0a]);

for (const [label, original] of [
	['a Latin-1', LATIN1_BYTES],
	['an invalid UTF-8', INVALID_UTF8_BYTES],
] as const) {
	test.serial(`TimelineManager restores ${label} file byte for byte`, async t => {
		const tempDir = await createTempDir();
		try {
			const filePath = path.join(tempDir, 'legacy.txt');
			await fs.writeFile(filePath, original);
			const manager = new TimelineManager(tempDir, 'session-bytes');
			const entry = await manager.capture({
				toolCallId: 'call-1',
				toolName: 'string_replace',
				title: 'string_replace: legacy.txt',
				truncateToMessageIndex: 1,
				files: await manager.snapshotPaths(['legacy.txt']),
			});
			await fs.writeFile(filePath, 'rewritten by the agent\n');

			await manager.revertTo(entry!.id);

			t.is((await fs.readFile(filePath)).toString('hex'), original.toString('hex'));
		} finally {
			await cleanupTempDir(tempDir);
		}
	});
}

test.serial('TimelineManager leaves a non-UTF-8 file untouched when the edit was refused', async t => {
	const tempDir = await createTempDir();
	try {
		const filePath = path.join(tempDir, 'legacy.txt');
		await fs.writeFile(filePath, LATIN1_BYTES);
		const manager = new TimelineManager(tempDir, 'session-refused');
		// Capture runs before the tool, so it happens even when the tool then
		// refuses and never writes. The rewind still restores the path.
		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'string_replace',
			title: 'string_replace: legacy.txt',
			truncateToMessageIndex: 1,
			files: await manager.snapshotPaths(['legacy.txt']),
		});

		await manager.revertTo(entry!.id);

		t.is((await fs.readFile(filePath)).toString('hex'), LATIN1_BYTES.toString('hex'));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager readBefore reports a non-UTF-8 before-image as unavailable', async t => {
	const tempDir = await createTempDir();
	try {
		await fs.writeFile(path.join(tempDir, 'legacy.txt'), LATIN1_BYTES);
		await writeFile(tempDir, 'utf8.txt', 'café = 1\n');
		const manager = new TimelineManager(tempDir, 'session-read-bytes');
		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'execute_bash',
			title: 'execute_bash',
			truncateToMessageIndex: 1,
			files: await manager.snapshotPaths(['legacy.txt', 'utf8.txt']),
		});
		const id = entry?.id ?? '';

		// A client handed U+FFFD in place of the original bytes would write
		// that back, so no text is better than lossy text.
		t.is((await manager.readBefore(id, 'legacy.txt')).kind, 'unavailable');
		t.deepEqual(await manager.readBefore(id, 'utf8.txt'), {
			kind: 'text',
			content: 'café = 1\n',
		});
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager reads a HEAD before-image as bytes', async t => {
	const tempDir = await createTempDir();
	try {
		// Keep the contributor's global git config out of the nested repo; see
		// initGitRepo in file-snapshot.spec.ts.
		const git = (...args: string[]) =>
			execFileSync('git', args, {
				cwd: tempDir,
				stdio: 'pipe',
				env: {...process.env, GIT_CONFIG_GLOBAL: '/dev/null'},
			});
		git('init');
		await fs.writeFile(path.join(tempDir, 'legacy.txt'), LATIN1_BYTES);
		git('add', 'legacy.txt');
		git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init');

		const manager = new TimelineManager(tempDir, 'session-head');
		const head = manager.readHeadSnapshot('legacy.txt');

		t.is(head.kind, 'text');
		t.is(
			head.kind === 'text' ? Buffer.from(head.content).toString('hex') : '',
			LATIN1_BYTES.toString('hex'),
		);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager retains a failed restore snapshot for retry (issue #2915)', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'src/notes', 'unsaved');
		const manager = new TimelineManager(tempDir, 'session-retry');

		const entry = await manager.capture({
			toolCallId: 'c1',
			toolName: 'delete_file',
			title: 'delete_file: src/notes',
			truncateToMessageIndex: 1,
			files: await manager.snapshotPaths(['src/notes']),
		});
		await fs.rm(path.join(tempDir, 'src/notes'));
		await manager.recordAfter(entry!.id);

		// Replace the now-empty `src` directory with a regular file so restoring
		// `src/notes` fails with EEXIST/ENOTDIR.
		await fs.rename(path.join(tempDir, 'src'), path.join(tempDir, 'old'));
		await writeFile(tempDir, 'src', 'blocking file');

		const first = await manager.revertKeepingChanges(entry!.id);
		t.deepEqual(first.filesRestored, []);
		t.deepEqual(first.filesFailed, ['src/notes']);

		const remaining = await manager.list();
		t.is(remaining.length, 1);
		t.is(remaining[0].id, entry!.id);
		t.deepEqual(remaining[0].filesChanged, ['src/notes']);

		// Clear the obstacle and retry; the retained snapshot must restore the file.
		await fs.rm(path.join(tempDir, 'src'));
		await fs.rename(path.join(tempDir, 'old'), path.join(tempDir, 'src'));

		const retry = await manager.revertKeepingChanges(entry!.id);
		t.deepEqual(retry.filesRestored, ['src/notes']);
		t.deepEqual(retry.filesFailed, []);
		t.is(await fs.readFile(path.join(tempDir, 'src/notes'), 'utf-8'), 'unsaved');
		t.deepEqual(await manager.list(), []);
		t.false(
			existsSync(
				path.join(
					tempDir,
					'.nanocoder',
					'timeline',
					'session-retry',
					'entries',
					entry!.id,
				),
			),
		);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager narrows a partially failed checkpoint so retry does not replay restored files', async t => {
	const tempDir = await createTempDir();
	try {
		await writeFile(tempDir, 'ok.ts', 'before-ok');
		await writeFile(tempDir, 'src/notes', 'unsaved');
		const manager = new TimelineManager(tempDir, 'session-partial-retry');

		const entry = await manager.capture({
			toolCallId: 'c1',
			toolName: 'execute_bash',
			title: 'edit and delete',
			truncateToMessageIndex: 1,
			files: await manager.snapshotPaths(['ok.ts', 'src/notes']),
		});
		await writeFile(tempDir, 'ok.ts', 'after-ok');
		await fs.rm(path.join(tempDir, 'src/notes'));
		await manager.recordAfter(entry!.id);

		await fs.rename(path.join(tempDir, 'src'), path.join(tempDir, 'old'));
		await writeFile(tempDir, 'src', 'blocking file');

		const first = await manager.revertKeepingChanges(entry!.id);
		t.deepEqual(first.filesRestored, ['ok.ts']);
		t.deepEqual(first.filesFailed, ['src/notes']);
		t.deepEqual(first.revertedTo.filesChanged, ['ok.ts', 'src/notes']);
		t.is(await fs.readFile(path.join(tempDir, 'ok.ts'), 'utf-8'), 'before-ok');

		const remaining = await manager.list();
		t.is(remaining.length, 1);
		t.deepEqual(remaining[0].filesChanged, ['src/notes']);

		// The user edits the already-restored file before fixing the obstacle.
		await writeFile(tempDir, 'ok.ts', 'user-edit-after-restore');
		await fs.rm(path.join(tempDir, 'src'));
		await fs.rename(path.join(tempDir, 'old'), path.join(tempDir, 'src'));

		const retry = await manager.revertKeepingChanges(entry!.id);
		t.deepEqual(retry.filesRestored, ['src/notes']);
		t.deepEqual(retry.filesFailed, []);
		t.is(await fs.readFile(path.join(tempDir, 'src/notes'), 'utf-8'), 'unsaved');
		t.is(
			await fs.readFile(path.join(tempDir, 'ok.ts'), 'utf-8'),
			'user-edit-after-restore',
		);
		t.deepEqual(await manager.list(), []);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('TimelineManager retains a failed created-file delete and its prompt marker for retry', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'session-created-retry');

		const prompt = await manager.capture({
			toolCallId: 'prompt-m1',
			toolName: 'prompt',
			title: 'create file',
			truncateToMessageIndex: 0,
			turnId: 'turn-1',
			promptText: 'create file',
			messageId: 'm1',
			files: new Map(),
		});
		const tool = await manager.capture({
			toolCallId: 'c1',
			toolName: 'write_file',
			title: 'write_file: created-item',
			truncateToMessageIndex: 1,
			turnId: 'turn-1',
			files: await manager.snapshotPaths(['created-item']),
		});
		await writeFile(tempDir, 'created-item', 'agent-created');
		await manager.recordAfter(tool!.id);

		// Swap the file for a directory so fs.unlink fails (even as root).
		await fs.rm(path.join(tempDir, 'created-item'));
		await fs.mkdir(path.join(tempDir, 'created-item'));

		const first = await manager.revertTo(prompt!.id);
		t.deepEqual(first.filesRestored, []);
		t.deepEqual(first.filesFailed, ['created-item']);

		const remaining = await manager.list();
		t.deepEqual(
			remaining.map(item => item.id),
			[prompt!.id, tool!.id],
		);
		t.deepEqual(remaining[1].createdFiles, ['created-item']);

		// Restore the regular file so retry can unlink it cleanly.
		await fs.rm(path.join(tempDir, 'created-item'), {recursive: true});
		await writeFile(tempDir, 'created-item', 'agent-created');

		const retry = await manager.revertKeepingChanges(prompt!.id);
		t.deepEqual(retry.filesRestored, ['created-item']);
		t.deepEqual(retry.filesFailed, []);
		t.false(existsSync(path.join(tempDir, 'created-item')));
		t.deepEqual(await manager.list(), []);
	} finally {
		await cleanupTempDir(tempDir);
	}
});
