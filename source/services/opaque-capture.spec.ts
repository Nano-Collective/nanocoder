import {execFileSync} from 'child_process';
import {existsSync} from 'node:fs';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import * as path from 'node:path';
import test from 'ava';
import {beginTimelineCapture, finishTimelineCapture} from '@/acp/acp-timeline';
import {
	planRewind,
	recordPromptStart,
	restoreFiles,
	listRewindPoints,
} from '@/services/rewind';
import {TimelineManager} from '@/services/timeline-manager';
import type {ToolCall} from '@/types/core';
import {setMessageQueueSink} from '@/utils/message-queue-core';
import {
	OpaqueWorkspaceCapture,
	warnOpaqueCaptureSkipped,
} from './opaque-capture';

async function createTempDir(prefix = 'opaque-test'): Promise<string> {
	const tempDir = path.join(
		process.cwd(),
		'.test-temp',
		`${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	await fs.mkdir(tempDir, {recursive: true});
	return tempDir;
}

async function createOutsideRepoDir(): Promise<string> {
	return fs.mkdtemp(path.join(tmpdir(), 'nanocoder-opaque-'));
}

async function cleanupTempDir(dir: string): Promise<void> {
	try {
		await fs.rm(dir, {recursive: true, force: true});
	} catch {
		// Ignore cleanup errors
	}
}

async function writeFileAt(
	dir: string,
	relativePath: string,
	content: string | Buffer,
): Promise<void> {
	const fullPath = path.join(dir, relativePath);
	await fs.mkdir(path.dirname(fullPath), {recursive: true});
	await fs.writeFile(fullPath, content);
}

/**
 * Neutralise the contributor's global git config (excludesFile / templateDir)
 * so the fixture's file list is deterministic; see file-snapshot.spec.ts.
 */
function initGitRepo(cwd: string): void {
	execFileSync('git', ['init'], {
		cwd,
		stdio: 'pipe',
		env: {...process.env, GIT_CONFIG_GLOBAL: '/dev/null'},
	});
	execFileSync('git', ['config', 'core.excludesFile', '/dev/null'], {
		cwd,
		stdio: 'pipe',
	});
}

function git(cwd: string, args: string[]): string {
	return execFileSync('git', args, {
		cwd,
		stdio: 'pipe',
		encoding: 'utf-8',
	});
}

function commitAll(cwd: string, message = 'commit'): void {
	git(cwd, ['add', '.']);
	git(cwd, [
		'-c',
		'user.name=Test',
		'-c',
		'user.email=test@example.com',
		'-c',
		'core.hooksPath=',
		'commit',
		'--no-gpg-sign',
		'-qm',
		message,
	]);
}

const normalToolManager = {
	isReadOnly: () => false,
} as any;

function bashCall(command: string): ToolCall {
	return {
		id: 'call-bash',
		function: {name: 'execute_bash', arguments: {command}},
	} as ToolCall;
}

test.serial('opaque capture - git: modified tracked file keeps its before-image', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		await writeFileAt(dir, 'file.txt', 'v1');
		commitAll(dir);

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		await writeFileAt(dir, 'file.txt', 'v2');
		const finished = await capture.finish(began.baseline);

		t.is(finished.skipReason, undefined);
		t.is(finished.files.get('file.txt')?.toString('utf-8'), 'v1');
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: a file created by the call is recorded as created', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		await writeFileAt(dir, 'tracked.txt', 'v1');
		commitAll(dir);

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		await writeFileAt(dir, 'brand-new.txt', 'created');
		const finished = await capture.finish(began.baseline);

		t.true(finished.files.has('brand-new.txt'));
		t.is(finished.files.get('brand-new.txt'), null);
		t.false(finished.files.has('tracked.txt'));
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: an unchanged dirty file is not checkpointed', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		await writeFileAt(dir, 'notes.txt', 'v1');
		commitAll(dir);
		await writeFileAt(dir, 'notes.txt', 'user edit');

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		const finished = await capture.finish(began.baseline);
		t.is(finished.files.size, 0);
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: a dirty file changed by the call keeps its working copy before-image', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		await writeFileAt(dir, 'notes.txt', 'v1');
		commitAll(dir);
		await writeFileAt(dir, 'notes.txt', 'user edit');

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		await writeFileAt(dir, 'notes.txt', 'agent edit');
		const finished = await capture.finish(began.baseline);

		// The working copy before the call, not HEAD: a rewind must keep the
		// user's own edit.
		t.is(finished.files.get('notes.txt')?.toString('utf-8'), 'user edit');
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: a committed dirty file is not checkpointed', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		await writeFileAt(dir, 'notes.txt', 'v1');
		commitAll(dir);
		await writeFileAt(dir, 'notes.txt', 'user edit');

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		commitAll(dir, 'wip');
		const finished = await capture.finish(began.baseline);

		t.is(finished.files.size, 0);
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: a soft reset does not restore unchanged files from HEAD', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		await writeFileAt(dir, 'notes.txt', 'parent');
		commitAll(dir, 'parent');
		await writeFileAt(dir, 'notes.txt', 'child');
		commitAll(dir, 'child');

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		git(dir, ['reset', '--soft', 'HEAD~1']);
		const finished = await capture.finish(began.baseline);

		// HEAD moved, so it no longer describes the state before the call.
		t.is(finished.files.size, 0);
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: a modified tracked binary is skipped, not marked created', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]);
		await writeFileAt(dir, 'logo.png', png);
		commitAll(dir);

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		await writeFileAt(dir, 'logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]));
		const finished = await capture.finish(began.baseline);

		t.false(finished.files.has('logo.png'));
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: unchanged non-UTF-8 dirty file is not checkpointed', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
		await writeFileAt(dir, 'legacy.txt', 'v1');
		commitAll(dir);
		await writeFileAt(dir, 'legacy.txt', latin1);

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		const finished = await capture.finish(began.baseline);
		t.is(finished.files.size, 0);
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: changed non-UTF-8 dirty file keeps exact bytes', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		const before = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
		await writeFileAt(dir, 'legacy.txt', 'v1');
		commitAll(dir);
		await writeFileAt(dir, 'legacy.txt', before);

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		await writeFileAt(dir, 'legacy.txt', Buffer.from([0x63, 0x61, 0x66, 0xe8, 0x0a]));
		const finished = await capture.finish(began.baseline);

		t.is(finished.files.get('legacy.txt')?.toString('hex'), before.toString('hex'));
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: file count cap skips before and after scans', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		await writeFileAt(dir, 'file.txt', 'v1');
		commitAll(dir);

		// Before scan exceeds the cap.
		await writeFileAt(dir, 'dirty-a.txt', 'a');
		await writeFileAt(dir, 'dirty-b.txt', 'b');
		const capture = new OpaqueWorkspaceCapture(dir, {maxFiles: 1});
		const skippedBefore = await capture.begin();
		t.is(skippedBefore.kind, 'skipped');
		if (skippedBefore.kind === 'skipped') {
			t.is(skippedBefore.reason, 'too-many-files');
			t.is(skippedBefore.fileCount, 2);
		}

		await fs.rm(path.join(dir, 'dirty-a.txt'));
		await fs.rm(path.join(dir, 'dirty-b.txt'));
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		await writeFileAt(dir, 'new-a.txt', 'a');
		await writeFileAt(dir, 'new-b.txt', 'b');
		const finished = await capture.finish(began.baseline);
		t.is(finished.skipReason, 'too-many-files');
		t.is(finished.files.size, 0);
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - git: byte budget bounds before-images and HEAD reads', async t => {
	const dir = await createTempDir();
	try {
		initGitRepo(dir);
		await writeFileAt(dir, 'file.txt', '0123456789abcdef');
		commitAll(dir);
		const capture = new OpaqueWorkspaceCapture(dir, {maxBytes: 8});

		// Clean repository: the before scan has nothing to read.
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		// The FILE is tracked in HEAD and larger than the remaining budget.
		await writeFileAt(dir, 'file.txt', 'changed');
		const finished = await capture.finish(began.baseline);
		t.is(finished.skipReason, 'too-large');
		t.is(finished.files.size, 0);
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - timeout of zero skips with the timeout reason', async t => {
	const dir = await createTempDir();
	try {
		const capture = new OpaqueWorkspaceCapture(dir, {timeoutMs: 0});
		const began = await capture.begin();
		t.is(began.kind, 'skipped');
		if (began.kind === 'skipped') {
			t.is(began.reason, 'timeout');
		}
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - non-git scan tracks edits, created and deleted files', async t => {
	const dir = await createOutsideRepoDir();
	try {
		await writeFileAt(dir, 'src/a.txt', 'old');
		await writeFileAt(dir, 'remove.txt', 'bye');
		await writeFileAt(dir, 'ignored.txt', 'before');
		await writeFileAt(dir, 'secret.txt', 'hidden from listings');
		await writeFileAt(dir, '.gitignore', 'ignored.txt\n');
		await writeFileAt(dir, '.nanocoderignore', 'secret.txt\n');

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;
		t.is(began.baseline.mode, 'workspace');

		await writeFileAt(dir, 'src/a.txt', 'new');
		await writeFileAt(dir, 'src/b.txt', 'created');
		await fs.rm(path.join(dir, 'remove.txt'));
		await writeFileAt(dir, 'ignored.txt', 'after');
		await writeFileAt(dir, 'secret.txt', 'changed');
		await writeFileAt(dir, '.nanocoder/timeline/session/state.json', '{}');

		const finished = await capture.finish(began.baseline);

		t.is(finished.files.get('src/a.txt')?.toString('utf-8'), 'old');
		t.is(finished.files.get('src/b.txt'), null);
		t.is(finished.files.get('remove.txt')?.toString('utf-8'), 'bye');
		// .nanocoderignore is not a snapshot boundary; .gitignore is.
		t.is(finished.files.get('secret.txt')?.toString('utf-8'), 'hidden from listings');
		t.false(finished.files.has('ignored.txt'));
		// Nanocoder runtime state is never captured.
		t.false([...finished.files.keys()].some(key => key.startsWith('.nanocoder/')));
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - non-git scan respects nested .gitignore files', async t => {
	const dir = await createOutsideRepoDir();
	try {
		await writeFileAt(dir, 'src/.gitignore', 'secret.tmp\n');
		await writeFileAt(dir, 'src/a.txt', 'old');

		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		await writeFileAt(dir, 'src/secret.tmp', 'ignored');
		await writeFileAt(dir, 'src/visible.tmp', 'tracked');
		const finished = await capture.finish(began.baseline);

		t.is(finished.files.get('src/visible.tmp'), null);
		t.false(finished.files.has('src/secret.tmp'));
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - non-git scan caps files and bytes', async t => {
	const dir = await createOutsideRepoDir();
	try {
		await writeFileAt(dir, 'a.txt', 'a');
		await writeFileAt(dir, 'b.txt', 'b');

		const tooMany = new OpaqueWorkspaceCapture(dir, {maxFiles: 1});
		const skippedFiles = await tooMany.begin();
		t.is(skippedFiles.kind, 'skipped');
		if (skippedFiles.kind === 'skipped') {
			t.is(skippedFiles.reason, 'too-many-files');
		}

		const tooLarge = new OpaqueWorkspaceCapture(dir, {maxBytes: 1});
		const skippedBytes = await tooLarge.begin();
		t.is(skippedBytes.kind, 'skipped');
		if (skippedBytes.kind === 'skipped') {
			t.is(skippedBytes.reason, 'too-large');
		}
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('opaque capture - non-git scan skips binary before-images instead of marking them created', async t => {
	const dir = await createOutsideRepoDir();
	try {
		await writeFileAt(dir, 'image.bin', Buffer.from([0x00, 0x01]));
		const capture = new OpaqueWorkspaceCapture(dir);
		const began = await capture.begin();
		t.is(began.kind, 'ready');
		if (began.kind !== 'ready') return;

		await writeFileAt(dir, 'image.bin', Buffer.from([0x00, 0x02]));
		const finished = await capture.finish(began.baseline);

		t.false(finished.files.has('image.bin'));
	} finally {
		await cleanupTempDir(dir);
	}
});

test.serial('a skipped bash capture warns that changes are not tracked', t => {
	const messages: Array<{type: string; message: string}> = [];
	setMessageQueueSink((type, message) => {
		messages.push({type, message});
	});
	try {
		warnOpaqueCaptureSkipped('execute_bash', 'too-many-files', {
			fileCount: 6000,
		});
	} finally {
		setMessageQueueSink(null);
	}

	t.is(messages.length, 1);
	t.is(messages[0]?.type, 'warning');
	t.regex(
		messages[0]?.message ?? '',
		/Bash changes not tracked: too many files in the workspace/,
	);
});

test.serial(
	'/rewind: bash edits and created files are restored and deleted',
	async t => {
		const dir = await createTempDir('rewind-opaque');
		try {
			initGitRepo(dir);
			await writeFileAt(dir, 'file.txt', 'v1');
			commitAll(dir);
			const timeline = new TimelineManager(dir, 'session-opaque');

			try {
				await recordPromptStart({
					timeline,
					promptText: 'edit via bash',
					messageIndex: 0,
					turnId: 'turn-1',
					messageId: 'message-1',
				});

				const capture = await beginTimelineCapture(
					{timeline},
					normalToolManager,
					bashCall('sed -i s/v1/v2/ file.txt && echo new > new.txt'),
					1,
					'execute_bash',
					'turn-1',
				);
				t.not(capture, null);

				await writeFileAt(dir, 'file.txt', 'v2');
				await writeFileAt(dir, 'new.txt', 'created');
				await finishTimelineCapture({timeline}, capture);

				const points = await listRewindPoints(timeline);
				t.is(points.length, 1);
				t.deepEqual(points[0].files, ['file.txt']);
				t.deepEqual(points[0].createdFiles, ['new.txt']);

				const plan = await planRewind(timeline, points[0]);
				t.deepEqual(plan, {restore: ['file.txt'], remove: ['new.txt']});

				const result = await restoreFiles(timeline, points[0]);
				t.deepEqual(result.filesFailed, []);
				t.is(await fs.readFile(path.join(dir, 'file.txt'), 'utf-8'), 'v1');
				t.false(existsSync(path.join(dir, 'new.txt')));
			} finally {
				await timeline.dispose();
			}
		} finally {
			await cleanupTempDir(dir);
		}
	},
);
