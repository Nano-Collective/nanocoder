import {execFileSync} from 'child_process';
import * as path from 'path';
import test from 'ava';
import * as fs from 'fs/promises';
import type {Message} from '@/types/core';
import {
	buildRewindPoints,
	copyTimelineForFork,
	listRewindPoints,
	messagesAfterRewind,
	planRewind,
	promptTitle,
	recordPromptStart,
	restoreConversation,
	restoreFiles,
} from './rewind';
import {TimelineManager} from './timeline-manager';

console.log('\nrewind.spec.ts');

async function createTempDir(): Promise<string> {
	const tempDir = path.join(
		process.cwd(),
		'.test-temp',
		`rewind-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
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

function git(dir: string, args: string[]): void {
	execFileSync('git', args, {
		cwd: dir,
		stdio: ['pipe', 'pipe', 'pipe'],
	});
}

/** A repo with one commit, so the timeline scan and HEAD reads both work. */
async function createRepo(): Promise<string> {
	const dir = await createTempDir();
	git(dir, ['init']);
	git(dir, ['config', 'user.email', 'test@example.com']);
	git(dir, ['config', 'user.name', 'Test']);
	await writeFile(dir, 'src/a.ts', 'a0');
	await writeFile(dir, 'notes.txt', 'n0');
	git(dir, ['add', '.']);
	git(dir, ['commit', '-m', 'init']);
	return dir;
}

test('buildRewindPoints keeps one point per prompt, newest first', t => {
	const base = {
		timestamp: new Date().toISOString(),
		createdFiles: [],
	};
	const points = buildRewindPoints([
		{
			...base,
			id: 'a',
			seq: 1,
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: src/a.ts',
			truncateToMessageIndex: 2,
			filesChanged: ['src/a.ts'],
		},
		{
			...base,
			id: 'b',
			seq: 2,
			toolCallId: 'prompt-m1',
			toolName: 'prompt',
			title: 'first',
			truncateToMessageIndex: 0,
			filesChanged: [],
			promptText: 'first prompt',
			messageId: 'm1',
		},
		{
			...base,
			id: 'd',
			seq: 3,
			toolCallId: 'tool-1',
			toolName: 'write_file',
			title: 'write_file: src/a.ts',
			truncateToMessageIndex: 2,
			filesChanged: ['src/a.ts'],
		},
		{
			...base,
			id: 'c',
			seq: 4,
			toolCallId: 'prompt-m2',
			toolName: 'prompt',
			title: 'second',
			truncateToMessageIndex: 2,
			filesChanged: [],
			promptText: 'second prompt',
			messageId: 'm2',
		},
	]);

	// Two prompts, not four: tool checkpoints are not rewind points, and a
	// prompt is recorded once instead of at both ends of its turn.
	t.deepEqual(
		points.map(point => point.promptText),
		['second prompt', 'first prompt'],
	);
	// The first prompt's restore set is every change from that point onward,
	// matching what reverting it actually does.
	t.deepEqual(points[1]?.files, ['src/a.ts']);
	t.is(points[1]?.messageIndex, 0);
});

test('buildRewindPoints resolves the message index by stable id after compaction', t => {
	const entries = [
		{
			id: 'p1',
			seq: 1,
			toolCallId: 'prompt-m1',
			toolName: 'prompt',
			title: 'first',
			timestamp: new Date().toISOString(),
			truncateToMessageIndex: 0,
			filesChanged: [],
			createdFiles: [],
			promptText: 'first',
			messageId: 'm1',
		},
		{
			id: 'p2',
			seq: 2,
			toolCallId: 'prompt-m2',
			toolName: 'prompt',
			title: 'second',
			timestamp: new Date().toISOString(),
			truncateToMessageIndex: 2,
			filesChanged: [],
			createdFiles: [],
			promptText: 'second',
			messageId: 'm2',
		},
	];

	// Compaction dropped m1 and renumbered m2 from 2 to 1. The stored index
	// alone would point at the wrong message; the id does not.
	const messages: Message[] = [
		{role: 'user', content: 'summary'},
		{role: 'user', content: 'second', id: 'm2'},
	];
	const points = buildRewindPoints(entries, messages);

	t.is(points.length, 1);
	t.is(points[0]?.promptText, 'second');
	t.is(points[0]?.messageIndex, 1);
});

test('buildRewindPoints drops points whose message compaction removed', t => {
	const point = {
		id: 'p1',
		seq: 1,
		toolCallId: 'prompt-m1',
		toolName: 'prompt',
		title: 'first',
		timestamp: new Date().toISOString(),
		truncateToMessageIndex: 0,
		filesChanged: [],
		createdFiles: [],
		promptText: 'first',
		messageId: 'm1',
	};

	t.deepEqual(buildRewindPoints([point], []), []);
});

test('promptTitle takes one line and stays short', t => {
	t.is(promptTitle('fix the parser\nand the printer'), 'fix the parser');
	const long = 'x'.repeat(200);
	t.true(promptTitle(long).length <= 60);
	t.true(promptTitle(long).endsWith('…'));
});

test('messagesAfterRewind drops the prompt and everything after it', t => {
	const point = {
		entry: {
			id: 'p',
			seq: 1,
			toolCallId: 'prompt-m',
			toolName: 'prompt',
			title: 'p',
			timestamp: new Date().toISOString(),
			truncateToMessageIndex: 2,
			filesChanged: [],
			createdFiles: [],
			promptText: 'p',
			messageId: 'm',
		},
		promptText: 'p',
		messageIndex: 2,
		files: [],
		createdFiles: [],
	};

	t.deepEqual(messagesAfterRewind(['a', 'b', 'c', 'd'], point), ['a', 'b']);
	// A point recorded past the end (timeline from a longer session) must not
	// throw, it just leaves the conversation alone.
	t.deepEqual(messagesAfterRewind(['a'], point), ['a']);
});

test('recordPromptStart records a marker with no files of its own', async t => {
	const captured: unknown[] = [];
	const timeline = {
		capture: async (input: unknown) => {
			captured.push(input);
			return null;
		},
	} as unknown as TimelineManager;

	await recordPromptStart({
		timeline,
		promptText: 'hello',
		messageIndex: 4,
		turnId: 'turn-1',
		messageId: 'm1',
	});

	t.is(captured.length, 1);
	t.deepEqual(captured[0], {
		toolCallId: 'prompt-m1',
		toolName: 'prompt',
		title: 'hello',
		truncateToMessageIndex: 4,
		turnId: 'turn-1',
		promptText: 'hello',
		messageId: 'm1',
		files: new Map(),
	});
});

test.serial(
	'restoreFiles restores only the files the agent touched, even after the user edits them again',
	async t => {
		const repo = await createRepo();
		try {
			const manager = new TimelineManager(repo, 'rewind-start-end');
			const messages: Message[] = [{role: 'user', content: 'first', id: 'm1'}];

			await recordPromptStart({
				timeline: manager,
				promptText: 'first',
				messageIndex: 0,
				turnId: 'turn-1',
				messageId: 'm1',
			});

			// N1: the user edits a file before the prompt runs. It is not part
			// of the agent's turn, so the old prompt-start snapshot would have
			// captured it.
			await writeFile(repo, 'notes.txt', 'N1');

			// The agent edits src/a.ts. This is the per-tool before-image.
			const entry = await manager.capture({
				toolCallId: 'call-1',
				toolName: 'write_file',
				title: 'write_file: src/a.ts',
				truncateToMessageIndex: 1,
				turnId: 'turn-1',
				files: new Map([['src/a.ts', 'a0']]),
			});
			await writeFile(repo, 'src/a.ts', 'a1');
			await manager.recordAfter(entry!.id);

			// N2: the user edits notes.txt again while the turn is running.
			await writeFile(repo, 'notes.txt', 'N2');

			const [point] = await listRewindPoints(manager, messages);
			t.truthy(point);

			const result = await restoreFiles(manager, point!);
			t.deepEqual(result.filesRestored, ['src/a.ts']);
			t.deepEqual(result.filesFailed, []);
			t.is(await fs.readFile(path.join(repo, 'src/a.ts'), 'utf-8'), 'a0');
			// The user's own work is left exactly as they left it.
			t.is(await fs.readFile(path.join(repo, 'notes.txt'), 'utf-8'), 'N2');
		} finally {
			await cleanupTempDir(repo);
		}
	},
);

test.serial('rewind deletes files a tool created and lists them in the plan', async t => {
	const repo = await createRepo();
	try {
		const manager = new TimelineManager(repo, 'rewind-created');
		await recordPromptStart({
			timeline: manager,
			promptText: 'make a file',
			messageIndex: 0,
			turnId: 'turn-1',
			messageId: 'm1',
		});
		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: src/new.ts',
			truncateToMessageIndex: 1,
			turnId: 'turn-1',
			files: new Map([['src/new.ts', null]]),
		});
		await writeFile(repo, 'src/new.ts', 'created');
		await manager.recordAfter(entry!.id);

		const [point] = await listRewindPoints(manager);
		const plan = await planRewind(manager, point!);
		t.deepEqual(plan.remove, ['src/new.ts']);
		t.deepEqual(plan.restore, []);

		const result = await restoreFiles(manager, point!);
		t.deepEqual(result.filesRestored, ['src/new.ts']);
		await t.throwsAsync(fs.access(path.join(repo, 'src/new.ts')));
	} finally {
		await cleanupTempDir(repo);
	}
});

test.serial('a restore refuses to write through a symlink leaving the workspace', async t => {
	const repo = await createRepo();
	const outside = await createTempDir();
	try {
		const target = path.join(outside, 'outside.txt');
		await fs.writeFile(target, 'outside', 'utf-8');
		try {
			await fs.rm(path.join(repo, 'src/a.ts'));
			await fs.symlink(target, path.join(repo, 'src/a.ts'));
		} catch {
			t.pass('symlinks unavailable on this platform');
			return;
		}

		const manager = new TimelineManager(repo, 'rewind-symlink');
		await recordPromptStart({
			timeline: manager,
			promptText: 'edit',
			messageIndex: 0,
			turnId: 'turn-1',
			messageId: 'm1',
		});
		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file: src/a.ts',
			truncateToMessageIndex: 1,
			turnId: 'turn-1',
			files: new Map([['src/a.ts', 'a0']]),
		});
		await manager.recordAfter(entry!.id);

		const [point] = await listRewindPoints(manager);
		const result = await restoreFiles(manager, point!);

		t.deepEqual(result.filesRestored, []);
		t.deepEqual(result.filesFailed, ['src/a.ts']);
		t.is(await fs.readFile(target, 'utf-8'), 'outside');
	} finally {
		await cleanupTempDir(repo);
		await cleanupTempDir(outside);
	}
});

test.serial('a partial restore reports the files it could not write', async t => {
	const repo = await createRepo();
	try {
		const manager = new TimelineManager(repo, 'rewind-partial');
		await recordPromptStart({
			timeline: manager,
			promptText: 'edit',
			messageIndex: 0,
			turnId: 'turn-1',
			messageId: 'm1',
		});
		// `blocked` is a file, so writing blocked/x.ts fails after src/a.ts
		// has already been restored.
		await writeFile(repo, 'blocked', 'not a directory');
		const entry = await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file',
			truncateToMessageIndex: 1,
			turnId: 'turn-1',
			files: new Map([
				['src/a.ts', 'a0'],
				['blocked/x.ts', 'before'],
			]),
		});
		await writeFile(repo, 'src/a.ts', 'a1');
		await manager.recordAfter(entry!.id);

		const [point] = await listRewindPoints(manager);
		const result = await restoreFiles(manager, point!);

		t.deepEqual(result.filesRestored, ['src/a.ts']);
		t.deepEqual(result.filesFailed, ['blocked/x.ts']);
		t.is(await fs.readFile(path.join(repo, 'src/a.ts'), 'utf-8'), 'a0');
	} finally {
		await cleanupTempDir(repo);
	}
});

test.serial('restoreConversation drops the entries from the point onward', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new TimelineManager(tempDir, 'rewind-conversation');
		const messages: Message[] = [
			{role: 'user', content: 'prompt 0', id: 'm0'},
			{role: 'user', content: 'prompt 1', id: 'm3'},
		];

		for (const [index, messageIndex] of [0, 1].entries()) {
			await manager.capture({
				toolCallId: `prompt-${messageIndex}`,
				toolName: 'prompt',
				title: `prompt ${index}`,
				truncateToMessageIndex: messageIndex,
				promptText: `prompt ${index}`,
				messageId: messages[index]!.id,
				files: new Map(),
			});
		}

		const points = await listRewindPoints(manager, messages);
		t.is(points.length, 2);
		const older = points[1]!;

		const index = await restoreConversation(manager, older);
		t.is(index, 0);

		t.deepEqual(await manager.list(), []);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'copyTimelineForFork gives the fork earlier rewind points and before-images',
	async t => {
		const repo = await createRepo();
		try {
			const parent = new TimelineManager(repo, 'fork-timeline-parent');
			const messages: Message[] = [
				{role: 'user', content: 'first', id: 'm1'},
				{role: 'assistant', content: 'edited', id: 'm2'},
				{role: 'user', content: 'second', id: 'm3'},
				{role: 'assistant', content: 'edited again', id: 'm4'},
			];

			await recordPromptStart({
				timeline: parent,
				promptText: 'first',
				messageIndex: 0,
				turnId: 'turn-1',
				messageId: 'm1',
			});
			const entry1 = await parent.capture({
				toolCallId: 'call-1',
				toolName: 'write_file',
				title: 'write_file: src/a.ts',
				truncateToMessageIndex: 1,
				turnId: 'turn-1',
				files: new Map([['src/a.ts', Buffer.from('a0')]]),
			});
			await writeFile(repo, 'src/a.ts', 'a1');
			await parent.recordAfter(entry1!.id);

			await recordPromptStart({
				timeline: parent,
				promptText: 'second',
				messageIndex: 2,
				turnId: 'turn-2',
				messageId: 'm3',
			});
			const entry2 = await parent.capture({
				toolCallId: 'call-2',
				toolName: 'write_file',
				title: 'write_file: src/a.ts',
				truncateToMessageIndex: 3,
				turnId: 'turn-2',
				files: new Map([['src/a.ts', Buffer.from('a1')]]),
			});
			await writeFile(repo, 'src/a.ts', 'a2');
			await parent.recordAfter(entry2!.id);

			const copied = await copyTimelineForFork(
				'fork-timeline-parent',
				'fork-timeline-child',
				repo,
			);
			t.is(copied, 4);

			const fork = new TimelineManager(repo, 'fork-timeline-child');
			const points = await listRewindPoints(fork, messages);
			t.is(points.length, 2);
			const first = points.find(point => point.promptText === 'first');
			t.truthy(first);
			t.is(first?.messageIndex, 0);
			t.deepEqual(first?.files, ['src/a.ts']);

			const result = await restoreFiles(fork, first!);
			t.deepEqual(result.filesRestored, ['src/a.ts']);
			t.is(await fs.readFile(path.join(repo, 'src/a.ts'), 'utf-8'), 'a0');
			t.deepEqual(messagesAfterRewind(messages, first!), []);

			// Rewinding the fork consumes its own entries, not the original's.
			t.is((await parent.list()).length, 4);
			t.is((await listRewindPoints(parent, messages)).length, 2);
		} finally {
			await cleanupTempDir(repo);
		}
	},
);

test.serial('copyTimelineForFork keeps later entries in the fork only', async t => {
	const repo = await createRepo();
	try {
		const parent = new TimelineManager(repo, 'fork-later-parent');
		await recordPromptStart({
			timeline: parent,
			promptText: 'before the fork',
			messageIndex: 0,
			turnId: 'turn-1',
			messageId: 'm1',
		});

		t.is(
			await copyTimelineForFork('fork-later-parent', 'fork-later-child', repo),
			1,
		);

		const fork = new TimelineManager(repo, 'fork-later-child');
		await recordPromptStart({
			timeline: fork,
			promptText: 'after the fork',
			messageIndex: 1,
			turnId: 'turn-2',
			messageId: 'm2',
		});

		t.is((await parent.list()).length, 1);
		t.is((await fork.list()).length, 2);
	} finally {
		await cleanupTempDir(repo);
	}
});

/** One prompt whose tool call wrote `content` to `file`, fully recorded. */
async function agentWrites(
	manager: TimelineManager,
	repo: string,
	file: string,
	content: string | null,
): Promise<void> {
	const files = await manager.snapshotPaths([file]);
	const entry = await manager.capture({
		toolCallId: 'call-1',
		toolName: 'write_file',
		title: 'write_file',
		truncateToMessageIndex: 1,
		turnId: 'turn-1',
		files,
	});
	if (content === null) await fs.rm(path.join(repo, file));
	else await writeFile(repo, file, content);
	await manager.recordAfter(entry!.id);
}

async function startPrompt(
	repo: string,
	session: string,
): Promise<TimelineManager> {
	const manager = new TimelineManager(repo, session);
	await recordPromptStart({
		timeline: manager,
		promptText: 'prompt',
		messageIndex: 0,
		turnId: 'turn-1',
		messageId: 'm1',
	});
	return manager;
}

test.serial('rewind keeps files the user changed after the agent', async t => {
	const repo = await createRepo();
	try {
		const manager = await startPrompt(repo, 'rewind-user-edits');
		await agentWrites(manager, repo, 'src/a.ts', 'agent');
		await agentWrites(manager, repo, 'src/new.ts', 'agent');
		await agentWrites(manager, repo, 'notes.txt', 'agent');
		await writeFile(repo, 'src/a.ts', 'agent plus user');
		await writeFile(repo, 'src/new.ts', 'agent plus user');

		// A second process, as after a restart: the record is on disk.
		const reopened = new TimelineManager(repo, 'rewind-user-edits');
		const [point] = await listRewindPoints(reopened);
		const plan = await planRewind(reopened, point!);
		t.deepEqual(plan, {
			restore: ['notes.txt'],
			remove: [],
			keep: [
				{path: 'src/a.ts', action: 'restore', reason: 'changed'},
				{path: 'src/new.ts', action: 'delete', reason: 'changed'},
			],
		});

		const result = await restoreFiles(reopened, point!);
		t.deepEqual(result.filesRestored, ['notes.txt']);
		t.deepEqual(result.filesKept, ['src/a.ts', 'src/new.ts']);
		const read = (file: string) => fs.readFile(path.join(repo, file), 'utf-8');
		t.is(await read('src/a.ts'), 'agent plus user');
		t.is(await read('src/new.ts'), 'agent plus user');
		t.is(await read('notes.txt'), 'n0');
	} finally {
		await cleanupTempDir(repo);
	}
});

test.serial('rewind overwrites only the changed files the user named', async t => {
	const repo = await createRepo();
	try {
		const manager = await startPrompt(repo, 'rewind-overwrite');
		await agentWrites(manager, repo, 'src/a.ts', 'agent');
		await agentWrites(manager, repo, 'notes.txt', 'agent');
		await writeFile(repo, 'src/a.ts', 'user');
		await writeFile(repo, 'notes.txt', 'user');

		const [point] = await listRewindPoints(manager);
		const result = await restoreFiles(manager, point!, ['src/a.ts']);
		t.deepEqual(result.filesRestored, ['src/a.ts']);
		t.deepEqual(result.filesKept, ['notes.txt']);
		t.is(await fs.readFile(path.join(repo, 'src/a.ts'), 'utf-8'), 'a0');
		t.is(await fs.readFile(path.join(repo, 'notes.txt'), 'utf-8'), 'user');
	} finally {
		await cleanupTempDir(repo);
	}
});

test.serial('rewind notices a user edit between two agent edits', async t => {
	const repo = await createRepo();
	try {
		const manager = await startPrompt(repo, 'rewind-between');
		await agentWrites(manager, repo, 'src/a.ts', 'agent 1');
		await writeFile(repo, 'src/a.ts', 'agent 1 plus user');
		await agentWrites(manager, repo, 'src/a.ts', 'agent 2 plus user');

		const [point] = await listRewindPoints(manager);
		t.deepEqual((await planRewind(manager, point!)).keep, [
			{path: 'src/a.ts', action: 'restore', reason: 'changed'},
		]);
	} finally {
		await cleanupTempDir(repo);
	}
});

test.serial('a file the user recreated after the agent deleted it is kept', async t => {
	const repo = await createRepo();
	try {
		const manager = await startPrompt(repo, 'rewind-recreated');
		await agentWrites(manager, repo, 'notes.txt', null);
		const [point] = await listRewindPoints(manager);
		t.deepEqual((await planRewind(manager, point!)).restore, ['notes.txt']);

		await writeFile(repo, 'notes.txt', 'user');
		t.deepEqual((await planRewind(manager, point!)).keep, [
			{path: 'notes.txt', action: 'restore', reason: 'changed'},
		]);
	} finally {
		await cleanupTempDir(repo);
	}
});

// Checkpoints written before the after-state was recorded, or whose tool call
// never finished: nothing says whether the bytes on disk are the agent's.
test.serial('a checkpoint without an after-state is not trusted', async t => {
	const repo = await createRepo();
	try {
		const manager = await startPrompt(repo, 'rewind-legacy');
		await manager.capture({
			toolCallId: 'call-1',
			toolName: 'write_file',
			title: 'write_file',
			truncateToMessageIndex: 1,
			turnId: 'turn-1',
			files: new Map([
				['src/a.ts', Buffer.from('a0')],
				['nope.txt', null],
				['gone.txt', null],
			]),
		});
		await writeFile(repo, 'src/a.ts', 'whose?');
		await writeFile(repo, 'nope.txt', 'whose?');

		const [point] = await listRewindPoints(manager);
		const plan = await planRewind(manager, point!);
		t.deepEqual(plan.keep, [
			{path: 'src/a.ts', action: 'restore', reason: 'unknown'},
			{path: 'nope.txt', action: 'delete', reason: 'unknown'},
		]);
		// Already the way the rewind would leave it, so nothing can be lost.
		t.deepEqual(plan.remove, ['gone.txt']);

		await restoreFiles(manager, point!);
		t.is(await fs.readFile(path.join(repo, 'nope.txt'), 'utf-8'), 'whose?');
	} finally {
		await cleanupTempDir(repo);
	}
});

test.serial('rewind gives a deleted script its executable bit back', async t => {
	if (process.platform === 'win32') {
		t.pass('no executable bit on Windows');
		return;
	}
	const repo = await createRepo();
	try {
		await fs.writeFile(path.join(repo, 'run.sh'), '#!/bin/sh', {mode: 0o755});
		const manager = await startPrompt(repo, 'rewind-mode');
		await agentWrites(manager, repo, 'run.sh', null);
		const [point] = await listRewindPoints(manager);
		await restoreFiles(manager, point!);
		const {mode} = await fs.stat(path.join(repo, 'run.sh'));
		t.true((mode & 0o100) !== 0);
	} finally {
		await cleanupTempDir(repo);
	}
});

test.serial('an edit through a symlink is recorded on the file behind it', async t => {
	const repo = await createRepo();
	try {
		try {
			await fs.symlink('a.ts', path.join(repo, 'src/link.ts'));
		} catch {
			t.pass('symlinks unavailable on this platform');
			return;
		}
		const manager = await startPrompt(repo, 'rewind-link');
		await agentWrites(manager, repo, 'src/link.ts', 'agent');
		const [point] = await listRewindPoints(manager);
		const result = await restoreFiles(manager, point!);
		t.deepEqual(result.filesRestored, ['src/a.ts']);
		t.is(await fs.readFile(path.join(repo, 'src/a.ts'), 'utf-8'), 'a0');
		t.true((await fs.lstat(path.join(repo, 'src/link.ts'))).isSymbolicLink());
	} finally {
		await cleanupTempDir(repo);
	}
});

test.serial(
	'copyTimelineForFork throws and publishes nothing when a before-image is missing',
	async t => {
		const repo = await createRepo();
		try {
			const parent = new TimelineManager(repo, 'fork-missing-parent');
			await recordPromptStart({
				timeline: parent,
				promptText: 'first',
				messageIndex: 0,
				turnId: 'turn-1',
				messageId: 'm1',
			});
			const entry = await parent.capture({
				toolCallId: 'call-1',
				toolName: 'write_file',
				title: 'write_file: src/a.ts',
				truncateToMessageIndex: 1,
				turnId: 'turn-1',
				files: new Map([['src/a.ts', Buffer.from('a0')]]),
			});
			await writeFile(repo, 'src/a.ts', 'a1');
			await parent.recordAfter(entry!.id);

			// Lose the saved before-images but keep the index.
			await fs.rm(
				path.join(
					repo,
					'.nanocoder/timeline/fork-missing-parent/entries',
					entry!.id,
					'files',
				),
				{recursive: true, force: true},
			);

			await t.throwsAsync(
				copyTimelineForFork('fork-missing-parent', 'fork-missing-child', repo),
				{message: /Before-image for 'src\/a\.ts' is missing/},
			);

			const fork = new TimelineManager(repo, 'fork-missing-child');
			t.deepEqual(await fork.list(), []);
		} finally {
			await cleanupTempDir(repo);
		}
	},
);
