import {existsSync} from 'fs';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import * as path from 'path';
import test from 'ava';
import * as fs from 'fs/promises';
import {MAX_CHECKPOINT_FILES} from '@/constants';
import {describeCheckpointGaps} from '@/services/checkpoint-utils';
import {
	resetSessionCwd,
	setProjectRoot,
	setSessionCwd,
} from '@/services/session-cwd';
import type {Message} from '@/types/core';
import {appendTurnContext} from '@/utils/turn-context';
import {CheckpointManager} from './checkpoint-manager';
// Helper to create a temporary directory for tests
async function createTempDir(): Promise<string> {
	const tempDir = path.join(
		process.cwd(),
		'.test-temp',
		`checkpoint-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	await fs.mkdir(tempDir, {recursive: true});
	return tempDir;
}

// Helper to clean up temp directory
async function cleanupTempDir(dir: string): Promise<void> {
	try {
		await fs.rm(dir, {recursive: true, force: true});
	} catch {
		// Ignore cleanup errors
	}
}

test.serial(
	'CheckpointManager restores uncommitted edits from a repository subfolder',
	async t => {
		const tempDir = await createTempDir();
		try {
			execFileSync('git', ['init', '-q'], {cwd: tempDir});
			const workspace = path.join(tempDir, 'packages/app');
			await fs.mkdir(workspace, {recursive: true});
			const file = path.join(workspace, 'index.ts');
			await fs.writeFile(file, 'original');
			execFileSync('git', ['add', '.'], {cwd: tempDir});
			execFileSync(
				'git',
				[
					'-c',
					'user.name=Test',
					'-c',
					'user.email=test@example.com',
					'-c',
					'core.hooksPath=',
					'commit',
					'--no-gpg-sign',
					'-qm',
					'initial',
				],
				{cwd: tempDir},
			);
			await fs.writeFile(file, 'user work in progress');
			const manager = new CheckpointManager(workspace);
			const metadata = await manager.saveCheckpoint(
				'before-agent',
				[],
				'provider',
				'model',
			);
			t.true(metadata.filesChanged.includes('index.ts'));
			t.false(
				metadata.filesMissing?.includes('packages/app/index.ts') ?? false,
			);
			await fs.writeFile(file, 'agent broke it');
			const checkpoint = await manager.loadCheckpoint('before-agent');
			t.deepEqual(await manager.restoreFiles(checkpoint), []);
			t.is(await fs.readFile(file, 'utf-8'), 'user work in progress');
			t.false(existsSync(path.join(workspace, 'packages')));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

// Helper to create mock messages
function createMockMessages(count: number): Message[] {
	const messages: Message[] = [];
	for (let i = 0; i < count; i++) {
		messages.push({
			role: i % 2 === 0 ? 'user' : 'assistant',
			content: `Message ${i + 1}`,
		});
	}
	return messages;
}

test.serial(
	'CheckpointManager creates checkpoints directory on save',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			await manager.saveCheckpoint(
				'test-checkpoint',
				messages,
				'TestProvider',
				'test-model',
			);

			const checkpointsDir = path.join(tempDir, '.nanocoder', 'checkpoints');
			t.true(existsSync(checkpointsDir));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager saves checkpoint with provided name',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			const metadata = await manager.saveCheckpoint(
				'my-checkpoint',
				messages,
				'TestProvider',
				'test-model',
			);

			t.is(metadata.name, 'my-checkpoint');
			t.true(manager.checkpointExists('my-checkpoint'));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager generates timestamp-based name when not provided',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			const metadata = await manager.saveCheckpoint(
				undefined,
				messages,
				'TestProvider',
				'test-model',
			);

			t.true(metadata.name.startsWith('checkpoint-'));
			t.true(manager.checkpointExists(metadata.name));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial('CheckpointManager saves correct metadata', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new CheckpointManager(tempDir);
		const messages = createMockMessages(4);

		const metadata = await manager.saveCheckpoint(
			'test',
			messages,
			'MyProvider',
			'my-model',
		);

		t.is(metadata.messageCount, 4);
		t.is(metadata.provider.name, 'MyProvider');
		t.is(metadata.provider.model, 'my-model');
		t.truthy(metadata.timestamp);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'CheckpointManager throws error for duplicate checkpoint name',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			await manager.saveCheckpoint('duplicate', messages, 'Provider', 'model');

			await t.throwsAsync(
				async () => {
					await manager.saveCheckpoint(
						'duplicate',
						messages,
						'Provider',
						'model',
					);
				},
				{message: /already exists/},
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager throws error for invalid checkpoint name',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			await t.throwsAsync(
				async () => {
					await manager.saveCheckpoint(
						'invalid/name',
						messages,
						'Provider',
						'model',
					);
				},
				{message: /invalid characters/},
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial('CheckpointManager loads saved checkpoint', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new CheckpointManager(tempDir);
		const messages = createMockMessages(3);

		await manager.saveCheckpoint('loadable', messages, 'Provider', 'model');
		const loaded = await manager.loadCheckpoint('loadable');

		t.is(loaded.metadata.name, 'loadable');
		t.is(loaded.conversation.messages.length, 3);
		t.is(loaded.conversation.messages[0].content, 'Message 1');
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'CheckpointManager throws error loading non-existent checkpoint',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);

			await t.throwsAsync(
				async () => {
					await manager.loadCheckpoint('non-existent');
				},
				{message: /does not exist/},
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial('CheckpointManager lists checkpoints', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new CheckpointManager(tempDir);
		const messages = createMockMessages(2);

		await manager.saveCheckpoint('checkpoint-1', messages, 'Provider', 'model');
		await manager.saveCheckpoint('checkpoint-2', messages, 'Provider', 'model');
		await manager.saveCheckpoint('checkpoint-3', messages, 'Provider', 'model');

		const list = await manager.listCheckpoints();

		t.is(list.length, 3);
		const names = list.map(c => c.name);
		t.true(names.includes('checkpoint-1'));
		t.true(names.includes('checkpoint-2'));
		t.true(names.includes('checkpoint-3'));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'CheckpointManager lists checkpoints sorted by timestamp (newest first)',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			await manager.saveCheckpoint('oldest', messages, 'Provider', 'model');
			await new Promise(resolve => setTimeout(resolve, 10)); // Small delay
			await manager.saveCheckpoint('middle', messages, 'Provider', 'model');
			await new Promise(resolve => setTimeout(resolve, 10));
			await manager.saveCheckpoint('newest', messages, 'Provider', 'model');

			const list = await manager.listCheckpoints();

			t.is(list[0].name, 'newest');
			t.is(list[2].name, 'oldest');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager returns empty list when no checkpoints',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const list = await manager.listCheckpoints();

			t.is(list.length, 0);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial('CheckpointManager deletes checkpoint', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new CheckpointManager(tempDir);
		const messages = createMockMessages(2);

		await manager.saveCheckpoint('to-delete', messages, 'Provider', 'model');
		t.true(manager.checkpointExists('to-delete'));

		await manager.deleteCheckpoint('to-delete');
		t.false(manager.checkpointExists('to-delete'));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'CheckpointManager throws error deleting non-existent checkpoint',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);

			await t.throwsAsync(
				async () => {
					await manager.deleteCheckpoint('non-existent');
				},
				{message: /does not exist/},
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager rejects path traversal in delete',
	async t => {
		const tempDir = await createTempDir();
		// A file outside the checkpoints dir that a traversal name would target.
		const outside = path.join(tempDir, 'outside');
		await fs.mkdir(outside, {recursive: true});
		try {
			const manager = new CheckpointManager(tempDir);

			await t.throwsAsync(
				async () => {
					await manager.deleteCheckpoint('../../outside');
				},
				{message: /Invalid checkpoint name|invalid characters/},
			);

			// The escape target must still be there.
			t.true(existsSync(outside));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial('CheckpointManager rejects path traversal in load', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new CheckpointManager(tempDir);

		await t.throwsAsync(
			async () => {
				await manager.loadCheckpoint('../../../etc');
			},
			{message: /Invalid checkpoint name|invalid characters/},
		);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial('CheckpointManager validates checkpoint integrity', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new CheckpointManager(tempDir);
		const messages = createMockMessages(2);

		await manager.saveCheckpoint('valid', messages, 'Provider', 'model');
		const validation = await manager.validateCheckpoint('valid');

		t.true(validation.valid);
		t.is(validation.errors.length, 0);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'CheckpointManager detects invalid checkpoint (missing metadata)',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);

			// Create a checkpoint directory without metadata
			const checkpointDir = path.join(
				tempDir,
				'.nanocoder',
				'checkpoints',
				'broken',
			);
			await fs.mkdir(checkpointDir, {recursive: true});

			const validation = await manager.validateCheckpoint('broken');

			t.false(validation.valid);
			t.true(validation.errors.some(e => e.includes('metadata')));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager checkpointExists returns true for existing checkpoint',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			await manager.saveCheckpoint('exists', messages, 'Provider', 'model');

			t.true(manager.checkpointExists('exists'));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager checkpointExists returns false for non-existing checkpoint',
	async t => {
		const tempDir = await createTempDir();
		try {
		const manager = new CheckpointManager(tempDir);

		t.false(manager.checkpointExists('does-not-exist'));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager getCheckpointMetadata returns metadata',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(5);

			await manager.saveCheckpoint(
				'meta-test',
				messages,
				'MetaProvider',
				'meta-model',
			);
			const metadata = await manager.getCheckpointMetadata('meta-test');

			t.is(metadata.name, 'meta-test');
			t.is(metadata.messageCount, 5);
			t.is(metadata.provider.name, 'MetaProvider');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager getCheckpointMetadata throws error for non-existent checkpoint',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);

			await t.throwsAsync(
				async () => {
					await manager.getCheckpointMetadata('does-not-exist');
				},
				{message: /does not exist/},
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager generates description from first user message',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages: Message[] = [
				{role: 'user', content: 'This is my first message'},
				{role: 'assistant', content: 'Hello!'},
			];

			const metadata = await manager.saveCheckpoint(
				'desc-test',
				messages,
				'Provider',
				'model',
			);

			t.is(metadata.description, 'This is my first message');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial('CheckpointManager truncates long descriptions', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new CheckpointManager(tempDir);
		const longMessage = 'A'.repeat(150);
		const messages: Message[] = [{role: 'user', content: longMessage}];

		const metadata = await manager.saveCheckpoint(
			'long-desc',
			messages,
			'Provider',
			'model',
		);

		t.true(metadata.description!.length <= 103); // 100 chars + "..."
		t.true(metadata.description!.endsWith('...'));
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'CheckpointManager handles empty messages for description',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages: Message[] = [
				{role: 'assistant', content: 'No user messages'},
			];

			const metadata = await manager.saveCheckpoint(
				'no-user',
				messages,
				'Provider',
				'model',
			);

			t.is(metadata.description, 'Empty conversation');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager loadCheckpoint with validateIntegrity option',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			await manager.saveCheckpoint(
				'validate-test',
				messages,
				'Provider',
				'model',
			);
			const loaded = await manager.loadCheckpoint('validate-test', {
				validateIntegrity: true,
			});

			t.truthy(loaded);
			t.is(loaded.metadata.name, 'validate-test');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial('CheckpointManager list includes size information', async t => {
	const tempDir = await createTempDir();
	try {
		const manager = new CheckpointManager(tempDir);
		const messages = createMockMessages(2);

		await manager.saveCheckpoint('size-test', messages, 'Provider', 'model');
		const list = await manager.listCheckpoints();

		t.truthy(list[0].sizeBytes);
		t.true(list[0].sizeBytes! > 0);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

test.serial(
	'CheckpointManager extends checkpoint with new file snapshots',
	async t => {
		const tempDir = await createTempDir();

		try {
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			await fs.writeFile(
				path.join(tempDir, 'first.ts'),
				'first original',
				'utf-8',
			);

			await manager.saveCheckpoint(
				'extend-test',
				messages,
				'Provider',
				'model',
				['first.ts'],
			);

			await fs.writeFile(
				path.join(tempDir, 'first.ts'),
				'first changed',
				'utf-8',
			);

			await fs.writeFile(
				path.join(tempDir, 'second.ts'),
				'second original',
				'utf-8',
			);

			await manager.extendCheckpoint(
				'extend-test',
				['first.ts', 'second.ts'],
			);

			const firstSnapshot = await fs.readFile(
				path.join(
					tempDir,
					'.nanocoder',
					'checkpoints',
					'extend-test',
					'files',
					'first.ts',
				),
				'utf-8',
			);

			const secondSnapshot = await fs.readFile(
				path.join(
					tempDir,
					'.nanocoder',
					'checkpoints',
					'extend-test',
					'files',
					'second.ts',
				),
				'utf-8',
			);

			    t.is(firstSnapshot, 'first original');
			    t.is(secondSnapshot, 'second original');
      } finally {
        await cleanupTempDir(tempDir);
      }
	},
);
// The copy written under files/ is where the bytes were previously destroyed:
// once it is corrupt at rest, the original cannot be recovered from the
// checkpoint at all, whatever restore later does. This pins that copy as well
// as the read back out of it.
const BINARY_FIXTURE = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
	0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, // IHDR length + type
	0xff, 0xfe, 0xc0, 0x80, // lone/overlong bytes: never valid UTF-8
]);

test.serial(
	'CheckpointManager round-trips a binary file byte-for-byte',
	async t => {
		const tempDir = await createTempDir();
		try {
			const relativePath = 'assets/logo.png';
			const target = path.join(tempDir, relativePath);
			await fs.mkdir(path.dirname(target), {recursive: true});
			await fs.writeFile(target, BINARY_FIXTURE);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'binary-checkpoint',
				createMockMessages(2),
				'TestProvider',
				'test-model',
				[relativePath],
			);

			const stored = path.join(
				tempDir,
				'.nanocoder',
				'checkpoints',
				'binary-checkpoint',
				'files',
				relativePath,
			);
			t.deepEqual(await fs.readFile(stored), BINARY_FIXTURE);

			await fs.writeFile(target, Buffer.from('clobbered'));

			const checkpointData = await manager.loadCheckpoint(
				'binary-checkpoint',
			);
			t.deepEqual(
				checkpointData.fileSnapshots.get(relativePath),
				BINARY_FIXTURE,
			);

			await manager.restoreFiles(checkpointData);
			t.deepEqual(await fs.readFile(target), BINARY_FIXTURE);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

// restoreFiles owns the gap report so a restore path cannot forget to ask for
// it. There are three callers today; the fourth gets it for free.
test.serial('CheckpointManager restoreFiles returns the gaps it found', async t => {
	const tempDir = await createTempDir();
	try {
		await fs.writeFile(path.join(tempDir, 'kept.txt'), 'kept');
		await fs.mkdir(path.join(tempDir, 'unreadable.txt'), {recursive: true});

		const manager = new CheckpointManager(tempDir);
		await manager.saveCheckpoint(
			'gappy',
			createMockMessages(2),
			'TestProvider',
			'test-model',
			['kept.txt', 'unreadable.txt'],
		);

		const loaded = await manager.loadCheckpoint('gappy');
		const gaps = await manager.restoreFiles(loaded);

		t.is(gaps.length, 1);
		t.regex(gaps[0]!, /unreadable\.txt/);
	} finally {
		await cleanupTempDir(tempDir);
	}
});

// A checkpoint whose every file was skipped has no snapshots to write back, but
// it is exactly the case that most needs reporting.
test.serial(
	'CheckpointManager restoreFiles reports gaps with nothing to write back',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'empty',
				createMockMessages(2),
				'TestProvider',
				'test-model',
				[],
			);

			const loaded = await manager.loadCheckpoint('empty');
			loaded.metadata.truncatedFileCount = 4;

			const gaps = await manager.restoreFiles(loaded);

			t.is(gaps.length, 1);
			t.regex(gaps[0]!, /4 further modified file/);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

// An incomplete capture has to outlive the process that made it: the warning at
// save time is gone by the time anyone restores, so the gap goes in metadata.
// Deleting a file and then checkpointing is routine, especially with the
// daemon's automatic pre-trigger checkpoint. It must not leave a warning behind
// on every later restore.
test.serial(
	'CheckpointManager does not record a deleted file as a gap',
	async t => {
		const tempDir = await createTempDir();
		try {
			await fs.writeFile(path.join(tempDir, 'kept.txt'), 'kept');

			const manager = new CheckpointManager(tempDir);
			const metadata = await manager.saveCheckpoint(
				'with-deletion',
				createMockMessages(2),
				'TestProvider',
				'test-model',
				['kept.txt', 'deleted.txt'],
			);

			t.deepEqual(metadata.filesChanged, ['kept.txt']);
			t.is(metadata.skippedFiles, undefined);

			const restored = await manager.loadCheckpoint('with-deletion');
			t.deepEqual(await manager.restoreFiles(restored), []);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager records files it could not capture',
	async t => {
		const tempDir = await createTempDir();
		try {
			const kept = path.join(tempDir, 'kept.txt');
			await fs.writeFile(kept, 'kept');
			// A real read failure, not a missing file: a directory where a file is
			// expected gives EISDIR everywhere, and Windows cannot chmod away read.
			await fs.mkdir(path.join(tempDir, 'locked.txt'), {recursive: true});

			const manager = new CheckpointManager(tempDir);
			const metadata = await manager.saveCheckpoint(
				'partial',
				createMockMessages(2),
				'TestProvider',
				'test-model',
				['kept.txt', 'locked.txt'],
			);

			t.deepEqual(metadata.filesChanged, ['kept.txt']);
			t.is(metadata.skippedFiles?.length, 1);
			t.is(metadata.skippedFiles?.[0]?.path, 'locked.txt');

			// It has to survive the round-trip to disk, not just the return value.
			const reloaded = await manager.getCheckpointMetadata('partial');
			t.is(reloaded.skippedFiles?.[0]?.path, 'locked.txt');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager leaves the gap fields off a complete checkpoint',
	async t => {
		const tempDir = await createTempDir();
		try {
			await fs.writeFile(path.join(tempDir, 'kept.txt'), 'kept');

			const manager = new CheckpointManager(tempDir);
			const metadata = await manager.saveCheckpoint(
				'complete',
				createMockMessages(2),
				'TestProvider',
				'test-model',
				['kept.txt'],
			);

			t.is(metadata.skippedFiles, undefined);
			t.is(metadata.truncatedFileCount, undefined);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

// The third way a restore comes up short: the file was captured fine, but the
// stored copy is gone by the time anyone loads it. loadCheckpoint logs and
// carries on, so the shortfall is only visible against metadata.filesChanged.
test.serial(
	'CheckpointManager load reports snapshots it could not read back',
	async t => {
		const tempDir = await createTempDir();
		try {
			await fs.writeFile(path.join(tempDir, 'kept.txt'), 'kept');
			await fs.writeFile(path.join(tempDir, 'lost.txt'), 'lost');

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'lossy',
				createMockMessages(2),
				'TestProvider',
				'test-model',
				['kept.txt', 'lost.txt'],
			);

			// Something removed the stored copy after the fact.
			await fs.rm(
				path.join(tempDir, '.nanocoder', 'checkpoints', 'lossy', 'files', 'lost.txt'),
			);

			const checkpointData = await manager.loadCheckpoint('lossy');

			t.deepEqual(checkpointData.metadata.filesChanged, [
				'kept.txt',
				'lost.txt',
			]);
			t.is(checkpointData.fileSnapshots.size, 1);

			const gaps = describeCheckpointGaps(checkpointData);
			t.is(gaps.length, 1);
			t.regex(gaps[0]!, /lost\.txt/);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

// Revert has to undo file *creation*, not only file edits. filesChanged only
// ever holds paths that existed at capture, so a turn that creates a file has
// nothing to write back — the delete driven by filesMissing is the only thing
// standing between "revert" and leaving the new file on disk.
test.serial(
	'CheckpointManager restore deletes a file that did not exist at capture',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const created = 'created-by-agent.ts';

			t.false(existsSync(path.join(tempDir, created)));

			const metadata = await manager.saveCheckpoint(
				'arch-create',
				createMockMessages(2),
				'test-provider',
				'test-model',
				[created],
			);

			t.deepEqual(metadata.filesChanged, []);
			t.deepEqual(metadata.filesMissing, [created]);

			// The agent writes the file during the turn.
			await fs.writeFile(path.join(tempDir, created), 'export const x = 1;\n');
			t.true(existsSync(path.join(tempDir, created)));

			const data = await manager.loadCheckpoint('arch-create');
			await manager.restoreFiles(data);

			t.false(
				existsSync(path.join(tempDir, created)),
				'revert must remove a file the turn created',
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

// Mixed turn: the delete must not cost the edited file its restore, and the
// early return on an empty snapshot map must not skip the delete.
test.serial(
	'CheckpointManager restore both rewrites an edited file and removes a created one',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const edited = 'edited.ts';
			const created = 'created.ts';

			await fs.writeFile(path.join(tempDir, edited), 'original\n');

			await manager.saveCheckpoint(
				'arch-mixed',
				createMockMessages(2),
				'test-provider',
				'test-model',
				[edited, created],
			);

			await fs.writeFile(path.join(tempDir, edited), 'clobbered\n');
			await fs.writeFile(path.join(tempDir, created), 'new\n');

			const data = await manager.loadCheckpoint('arch-mixed');
			await manager.restoreFiles(data);

			t.is(
				await fs.readFile(path.join(tempDir, edited), 'utf-8'),
				'original\n',
				'edited file restored',
			);
			t.false(
				existsSync(path.join(tempDir, created)),
				'created file removed',
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

// A revert that runs twice, or against a file the user already deleted, is not
// an error — the caller wants the path absent and it is.
test.serial(
	'CheckpointManager restore is idempotent when the created file is already gone',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const created = 'never-written.ts';

			await manager.saveCheckpoint(
				'arch-idem',
				createMockMessages(2),
				'test-provider',
				'test-model',
				[created],
			);

			const data = await manager.loadCheckpoint('arch-idem');
			await manager.restoreFiles(data);
			await manager.restoreFiles(data);

			t.false(existsSync(path.join(tempDir, created)));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'getChangesSince reports only paths that differ from the checkpoint',
	async t => {
		const tempDir = await createTempDir();
		try {
			await fs.writeFile(path.join(tempDir, 'edited.txt'), 'before');
			await fs.writeFile(path.join(tempDir, 'untouched.txt'), 'same');
			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'changes',
				createMockMessages(1),
				'Provider',
				'model',
				['edited.txt', 'untouched.txt', 'created.txt', 'never-created.txt'],
			);

			// A turn that edits one file, creates one, and whose other two
			// mutations failed or were no-ops.
			await fs.writeFile(path.join(tempDir, 'edited.txt'), 'after');
			await fs.writeFile(path.join(tempDir, 'created.txt'), 'new');

			t.deepEqual(await manager.getChangesSince('changes'), {
				filesChanged: ['edited.txt'],
				filesMissing: ['created.txt'],
			});
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager prevents checkpoint secrets from being staged by git add -A',
	async t => {
		const tempDir = await createTempDir();

		try {
			const git = (args: string[]): string =>
				execFileSync('git', args, {
					cwd: tempDir,
					encoding: 'utf8',
				});

			git(['init', '-q']);

			// User configuration files should remain trackable.
			const commandPath = path.join(
				tempDir,
				'.nanocoder',
				'commands',
				'review.md',
			);

			await fs.mkdir(path.dirname(commandPath), {
				recursive: true,
			});
			await fs.writeFile(commandPath, '# Review command\n');

			// Save a conversation containing a test secret.
			const manager = new CheckpointManager(tempDir);

			await manager.saveCheckpoint(
				'before-refactor',
				[
					{
						role: 'user',
						content: 'my API key is sk-test-SECRET-IN-CHAT',
					},
				],
				'TestProvider',
				'test-model',
				[],
			);

			const conversationPath = path.join(
				tempDir,
				'.nanocoder',
				'checkpoints',
				'before-refactor',
				'conversation.json',
			);

			// Confirm the test secret was actually saved.
			const conversation = await fs.readFile(
				conversationPath,
				'utf8',
			);

			t.true(conversation.includes('sk-test-SECRET-IN-CHAT'));

			// Reproduce the original issue.
			git(['add', '-A']);

			// List staged files.
			const staged = git([
				'diff',
				'--cached',
				'--name-only',
			])
				.trim()
				.split(/\r?\n/);

			// Runtime files must not be staged.
			t.false(
				staged.some(file =>
					file.startsWith('.nanocoder/checkpoints/'),
				),
				'Checkpoint files must not be staged',
			);

			// User configuration must remain committable.
			t.true(
				staged.includes('.nanocoder/commands/review.md'),
				'Custom commands should remain trackable',
			);

			t.false(
				staged.includes('.nanocoder/.gitignore'),
				'Generated .gitignore should ignore itself',
			);

			// Verify Git's ignore rules directly.
			const ignored = git([
				'check-ignore',
				'-v',
				'.nanocoder/checkpoints/before-refactor/conversation.json',
			]);

			t.true(ignored.includes('/checkpoints/'));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

// The per-turn context block (#1574) is stored in the user's message and is
// long enough to fill the 100-char description window on its own, which would
// leave every checkpoint in `/checkpoint list` described by recalled memories
// rather than by what the user asked for.
test.serial(
	'CheckpointManager describes a checkpoint by the typed message, not its context block',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			const messages: Message[] = [
				{
					role: 'user',
					content: appendTurnContext('Refactor the auth module', [
						'## Project Context\n\n- Auth uses Clerk; sessions are JWTs.',
					]),
				},
				{role: 'assistant', content: 'Done.'},
			];

			const metadata = await manager.saveCheckpoint(
				'context-desc-test',
				messages,
				'Provider',
				'model',
			);

			t.is(metadata.description, 'Refactor the auth module');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager.extendCheckpoint does not overwrite original snapshot across relative, dot-relative, and absolute path spellings',
	async t => {
		const tempDir = await createTempDir();
		try {
			const fileA = path.join(tempDir, 'src', 'a.ts');
			const fileB = path.join(tempDir, 'src', 'b.ts');
			await fs.mkdir(path.dirname(fileA), {recursive: true});
			await fs.writeFile(fileA, 'ORIGINAL A\n', 'utf-8');
			await fs.writeFile(fileB, 'ORIGINAL B\n', 'utf-8');

			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			await manager.saveCheckpoint(
				'architect-turn',
				messages,
				'Provider',
				'model',
				['src/a.ts'],
			);

			await fs.writeFile(fileA, 'EDIT 1\n', 'utf-8');

			const extended = await manager.extendCheckpoint('architect-turn', [
				'./src/a.ts',
				fileA,
				'src/b.ts',
				'./src/b.ts',
			]);

			await fs.writeFile(fileA, 'EDIT 2\n', 'utf-8');
			await fs.writeFile(fileB, 'EDIT B\n', 'utf-8');

			t.deepEqual(extended.filesChanged, ['src/a.ts', 'src/b.ts']);

			const loaded = await manager.loadCheckpoint('architect-turn');
			const gaps = await manager.restoreFiles(loaded);

			t.deepEqual(gaps, []);
			t.is(await fs.readFile(fileA, 'utf-8'), 'ORIGINAL A\n');
			t.is(await fs.readFile(fileB, 'utf-8'), 'ORIGINAL B\n');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager restore undoes edits and deletions to clean tracked files and deletes files created after save',
	async t => {
		const tempDir = await createTempDir();
		try {
			const git = (args: string[]): string =>
				execFileSync('git', args, {
					cwd: tempDir,
					encoding: 'utf8',
				});

			git(['init', '-q']);
			git(['config', 'user.name', 'Test User']);
			git(['config', 'user.email', 'test@example.com']);

			const appPath = path.join(tempDir, 'app.ts');
			const deletedLaterPath = path.join(tempDir, 'deleted-later.ts');
			await fs.writeFile(appPath, 'working version\n', 'utf8');
			await fs.writeFile(deletedLaterPath, 'still here\n', 'utf8');
			git(['add', 'app.ts', 'deleted-later.ts']);
			git(['commit', '-q', '-m', 'initial']);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'before-refactor',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			// Clean tracked edit, clean tracked deletion, and post-checkpoint files
			await fs.writeFile(appPath, 'agent refactor that broke things\n', 'utf8');
			await fs.rm(deletedLaterPath);
			const newPath = path.join(tempDir, 'new.ts');
			const nestedNewPath = path.join(tempDir, 'sub', 'added.ts');
			await fs.writeFile(newPath, 'export const added = 1;\n', 'utf8');
			await fs.mkdir(path.dirname(nestedNewPath), {recursive: true});
			await fs.writeFile(nestedNewPath, 'export const nested = 2;\n', 'utf8');

			const data = await manager.loadCheckpoint('before-refactor', {
				validateIntegrity: true,
			});
			const gaps = await manager.restoreFiles(data);

			t.deepEqual(gaps, []);
			t.is(await fs.readFile(appPath, 'utf8'), 'working version\n');
			t.is(await fs.readFile(deletedLaterPath, 'utf8'), 'still here\n');
			t.false(existsSync(newPath));
			t.false(existsSync(nestedNewPath));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager resolves paths against session cwd after cd without duplicating snapshots',
	async t => {
		const tempDir = await createTempDir();
		try {
			const srcDir = path.join(tempDir, 'src');
			const fileA = path.join(srcDir, 'a.ts');
			const fileC = path.join(srcDir, 'c.ts');
			await fs.mkdir(srcDir, {recursive: true});
			await fs.writeFile(fileA, 'ORIGINAL A\n', 'utf-8');
			await fs.writeFile(fileC, 'ORIGINAL C\n', 'utf-8');

			setProjectRoot(tempDir);
			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			await manager.saveCheckpoint(
				'cd-architect-turn',
				messages,
				'Provider',
				'model',
				['src/a.ts'],
			);

			await fs.writeFile(fileA, 'EDIT 1\n', 'utf-8');

			// Simulate `cd src` in bash before the next tool step.
			setSessionCwd(srcDir);

			const extended = await manager.extendCheckpoint('cd-architect-turn', [
				'a.ts',
				'c.ts',
			]);

			await fs.writeFile(fileA, 'EDIT 2\n', 'utf-8');
			await fs.writeFile(fileC, 'EDIT C\n', 'utf-8');

			t.deepEqual(extended.filesChanged, ['src/a.ts', 'src/c.ts']);

			const loaded = await manager.loadCheckpoint('cd-architect-turn');
			await manager.restoreFiles(loaded);

			t.is(await fs.readFile(fileA, 'utf-8'), 'ORIGINAL A\n');
			t.is(await fs.readFile(fileC, 'utf-8'), 'ORIGINAL C\n');
		} finally {
			resetSessionCwd();
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager restore preserves dirty/untracked files, clean binaries, filesMissing, and ignores post-save commits',
	async t => {
		const tempDir = await createTempDir();
		try {
			const git = (args: string[]): string =>
				execFileSync('git', args, {
					cwd: tempDir,
					encoding: 'utf8',
				});

			git(['init', '-q']);
			git(['config', 'user.name', 'Test User']);
			git(['config', 'user.email', 'test@example.com']);

			await fs.writeFile(path.join(tempDir, '.gitignore'), '*.ignored\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'clean.ts'), 'clean v1\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'dirty.ts'), 'committed v1\n', 'utf8');
			await fs.writeFile(
				path.join(tempDir, 'deleted-before.ts'),
				'delete before cp\n',
				'utf8',
			);
			await fs.writeFile(path.join(tempDir, 'logo.png'), BINARY_FIXTURE);
			git(['add', '.']);
			git(['commit', '-q', '-m', 'baseline']);

			// Working tree edits active when checkpoint is taken:
			await fs.writeFile(path.join(tempDir, 'dirty.ts'), 'dirty at cp\n', 'utf8');
			await fs.writeFile(
				path.join(tempDir, 'untracked.ts'),
				'untracked at cp\n',
				'utf8',
			);
			await fs.rm(path.join(tempDir, 'deleted-before.ts'));

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'mixed-git',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			// Mutate everything afterwards, commit part of it, delete a clean file, and create ignored output.
			await fs.writeFile(path.join(tempDir, 'dirty.ts'), 'dirty after\n', 'utf8');
			await fs.writeFile(
				path.join(tempDir, 'untracked.ts'),
				'untracked after\n',
				'utf8',
			);
			await fs.writeFile(
				path.join(tempDir, 'deleted-before.ts'),
				'resurrected\n',
				'utf8',
			);
			await fs.writeFile(
				path.join(tempDir, 'logo.png'),
				Buffer.from('corrupted binary'),
			);
			await fs.rm(path.join(tempDir, 'clean.ts'));
			await fs.writeFile(
				path.join(tempDir, 'committed-later.ts'),
				'later commit\n',
				'utf8',
			);
			await fs.writeFile(
				path.join(tempDir, 'keep.ignored'),
				'leave ignored alone\n',
				'utf8',
			);
			git(['add', 'committed-later.ts', 'dirty.ts']);
			git(['commit', '-q', '-m', 'post-checkpoint commit']);

			const data = await manager.loadCheckpoint('mixed-git', {
				validateIntegrity: true,
			});
			const gaps = await manager.restoreFiles(data);

			t.deepEqual(gaps, []);
			t.is(await fs.readFile(path.join(tempDir, 'dirty.ts'), 'utf8'), 'dirty at cp\n');
			t.is(
				await fs.readFile(path.join(tempDir, 'untracked.ts'), 'utf8'),
				'untracked at cp\n',
			);
			t.false(existsSync(path.join(tempDir, 'deleted-before.ts')));
			t.deepEqual(await fs.readFile(path.join(tempDir, 'logo.png')), BINARY_FIXTURE);
			t.is(await fs.readFile(path.join(tempDir, 'clean.ts'), 'utf8'), 'clean v1\n');
			t.false(existsSync(path.join(tempDir, 'committed-later.ts')));
			t.is(
				await fs.readFile(path.join(tempDir, 'keep.ignored'), 'utf8'),
				'leave ignored alone\n',
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager matches physical sessionCwd paths when workspaceRoot is accessed via a symlink',
	async t => {
		const tempDir = await createTempDir();
		try {
			const realRoot = path.join(tempDir, 'real-repo');
			const linkRoot = path.join(tempDir, 'link-repo');
			const realSrcDir = path.join(realRoot, 'src');
			const fileA = path.join(realSrcDir, 'a.ts');
			await fs.mkdir(realSrcDir, {recursive: true});
			await fs.writeFile(fileA, 'ORIGINAL\n', 'utf-8');
			await fs.symlink(realRoot, linkRoot, 'dir');

			const manager = new CheckpointManager(linkRoot);
			const messages = createMockMessages(2);

			await manager.saveCheckpoint(
				'symlink-turn',
				messages,
				'Provider',
				'model',
				['src/a.ts'],
			);

			await fs.writeFile(fileA, 'EDIT 1\n', 'utf-8');

			const extended = await manager.extendCheckpoint(
				'symlink-turn',
				['a.ts', path.join(realSrcDir, 'a.ts')],
				realSrcDir,
			);

			await fs.writeFile(fileA, 'EDIT 2\n', 'utf-8');

			t.deepEqual(extended.filesChanged, ['src/a.ts']);
			t.deepEqual(extended.skippedFiles ?? [], []);

			const loaded = await manager.loadCheckpoint('symlink-turn');
			await manager.restoreFiles(loaded);

			t.is(await fs.readFile(fileA, 'utf-8'), 'ORIGINAL\n');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager restore removes files created after save in an unborn git repo',
	async t => {
		const tempDir = await createTempDir();
		try {
			const git = (args: string[]): string =>
				execFileSync('git', args, {
					cwd: tempDir,
					encoding: 'utf8',
				});

			git(['init', '-q']);
			git(['config', 'user.name', 'Test User']);
			git(['config', 'user.email', 'test@example.com']);

			await fs.writeFile(path.join(tempDir, 'staged.ts'), 'v1\n', 'utf8');
			git(['add', 'staged.ts']);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'unborn-cp',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			await fs.writeFile(path.join(tempDir, 'staged.ts'), 'v2\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'later-untracked.ts'), 'remove me\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'later-committed.ts'), 'remove too\n', 'utf8');
			git(['add', 'later-committed.ts']);
			git(['commit', '-q', '-m', 'first commit after cp']);

			const data = await manager.loadCheckpoint('unborn-cp');
			const gaps = await manager.restoreFiles(data);

			t.deepEqual(gaps, []);
			t.is(await fs.readFile(path.join(tempDir, 'staged.ts'), 'utf8'), 'v1\n');
			t.false(existsSync(path.join(tempDir, 'later-untracked.ts')));
			t.false(existsSync(path.join(tempDir, 'later-committed.ts')));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager.extendCheckpoint does not snapshot a newly created file from filesMissing under another spelling',
	async t => {
		const tempDir = await createTempDir();
		try {
			const newFile = path.join(tempDir, 'src', 'new.ts');
			await fs.mkdir(path.dirname(newFile), {recursive: true});

			const manager = new CheckpointManager(tempDir);
			const messages = createMockMessages(2);

			const initial = await manager.saveCheckpoint(
				'missing-file-turn',
				messages,
				'Provider',
				'model',
				['./src/new.ts'],
			);
			t.deepEqual(initial.filesMissing, ['src/new.ts']);

			// Step 1 creates the file; step 2 edits it using a plain relative path.
			await fs.writeFile(newFile, 'CREATED\n', 'utf-8');
			const extended = await manager.extendCheckpoint('missing-file-turn', [
				'src/new.ts',
			]);
			await fs.writeFile(newFile, 'EDITED\n', 'utf-8');

			t.deepEqual(extended.filesChanged, []);
			t.deepEqual(extended.filesMissing, ['src/new.ts']);

			const loaded = await manager.loadCheckpoint('missing-file-turn');
			await manager.restoreFiles(loaded);

			t.false(existsSync(newFile));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager reports a gap instead of clobbering uncommitted files when truncated or commit is missing',
	async t => {
		const tempDir = await createTempDir();
		try {
			const git = (args: string[]): string =>
				execFileSync('git', args, {
					cwd: tempDir,
					encoding: 'utf8',
				});

			git(['init', '-q']);
			git(['config', 'user.name', 'Test User']);
			git(['config', 'user.email', 'test@example.com']);

			await fs.writeFile(path.join(tempDir, 'app.ts'), 'v1\n', 'utf8');
			git(['add', 'app.ts']);
			git(['commit', '-q', '-m', 'initial']);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'missing-commit',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			await fs.writeFile(path.join(tempDir, 'app.ts'), 'edited\n', 'utf8');
			const loaded = await manager.loadCheckpoint('missing-commit');
			// Simulate a pruned/non-existent commit hash
			loaded.metadata.gitCommitHash = '0000000000000000000000000000000000000000';

			const gaps = await manager.restoreFiles(loaded);
			t.is(gaps.length, 1);
			t.regex(gaps[0]!, /0000000.*could not be found/i);
			t.is(await fs.readFile(path.join(tempDir, 'app.ts'), 'utf8'), 'edited\n');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager prunes the oldest checkpoints of one provider and prefix',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint('my-checkpoint', [], 'TestProvider', 'm');
			for (let i = 1; i <= 5; i++) {
				await manager.saveCheckpoint(`trigger-${i}`, [], 'trigger', `run ${i}`);
			}

			const deleted = await manager.pruneCheckpoints('trigger', 'trigger-', 2);

			t.deepEqual(deleted.sort(), ['trigger-1', 'trigger-2', 'trigger-3']);
			const left = (await manager.listCheckpoints()).map(c => c.name).sort();
			t.deepEqual(left, ['my-checkpoint', 'trigger-4', 'trigger-5']);
			// Pruning again keeps the same newest ones.
			t.deepEqual(await manager.pruneCheckpoints('trigger', 'trigger-', 2), []);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager restore recovers tracked file during an unmerged conflict (status U)',
	async t => {
		const tempDir = await createTempDir();
		try {
			const git = (args: string[]): string =>
				execFileSync('git', args, {
					cwd: tempDir,
					encoding: 'utf8',
				});

			git(['init', '-q']);
			git(['config', 'user.name', 'Test User']);
			git(['config', 'user.email', 'test@example.com']);

			await fs.writeFile(path.join(tempDir, 'shared.ts'), 'base\n', 'utf8');
			git(['add', 'shared.ts']);
			git(['commit', '-q', '-m', 'base']);

			git(['checkout', '-q', '-b', 'side']);
			await fs.writeFile(path.join(tempDir, 'shared.ts'), 'side\n', 'utf8');
			git(['commit', '-q', '-am', 'side']);

			git(['checkout', '-q', '-']);
			await fs.writeFile(path.join(tempDir, 'shared.ts'), 'ours\n', 'utf8');
			git(['commit', '-q', '-am', 'ours']);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'before-merge',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			// Create a merge conflict on shared.ts
			try {
				git(['merge', 'side']);
			} catch {
				// Expected conflict exit code
			}

			const data = await manager.loadCheckpoint('before-merge');
			const gaps = await manager.restoreFiles(data);

			t.deepEqual(gaps, []);
			t.is(await fs.readFile(path.join(tempDir, 'shared.ts'), 'utf8'), 'ours\n');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager does not prune a checkpoint that matches only the provider or only the prefix',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			// A user whose own provider is called `trigger` saves a checkpoint.
			await manager.saveCheckpoint('my-important', [], 'trigger', 'm');
			// A user names a checkpoint with the prefix under another provider.
			await manager.saveCheckpoint('trigger-mine', [], 'ollama', 'm');
			for (let i = 1; i <= 3; i++) {
				await manager.saveCheckpoint(`trigger-${i}`, [], 'trigger', `run ${i}`);
			}

			const deleted = await manager.pruneCheckpoints('trigger', 'trigger-', 1);

			t.deepEqual(deleted.sort(), ['trigger-1', 'trigger-2']);
			const left = (await manager.listCheckpoints()).map(c => c.name).sort();
			t.deepEqual(left, ['my-important', 'trigger-3', 'trigger-mine']);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager works in a subdirectory of a git repository without touching parent files',
	async t => {
		const tempDir = await createTempDir();
		try {
			const git = (args: string[]): string =>
				execFileSync('git', args, {
					cwd: tempDir,
					encoding: 'utf8',
				});

			git(['init', '-q']);
			git(['config', 'user.name', 'Test User']);
			git(['config', 'user.email', 'test@example.com']);

			const pkgDir = path.join(tempDir, 'pkg');
			await fs.mkdir(pkgDir, {recursive: true});
			await fs.writeFile(path.join(tempDir, 'root.ts'), 'root v1\n', 'utf8');
			await fs.writeFile(path.join(pkgDir, 'mod.ts'), 'pkg v1\n', 'utf8');
			git(['add', '.']);
			git(['commit', '-q', '-m', 'initial']);

			const manager = new CheckpointManager(pkgDir);
			await manager.saveCheckpoint(
				'pkg-cp',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			await fs.writeFile(path.join(tempDir, 'root.ts'), 'root v2\n', 'utf8');
			await fs.writeFile(path.join(pkgDir, 'mod.ts'), 'pkg v2\n', 'utf8');
			await fs.writeFile(path.join(pkgDir, 'created.ts'), 'new\n', 'utf8');

			const data = await manager.loadCheckpoint('pkg-cp');
			const gaps = await manager.restoreFiles(data);

			t.deepEqual(gaps, []);
			t.is(await fs.readFile(path.join(pkgDir, 'mod.ts'), 'utf8'), 'pkg v1\n');
			t.false(existsSync(path.join(pkgDir, 'created.ts')));
			t.is(await fs.readFile(path.join(tempDir, 'root.ts'), 'utf8'), 'root v2\n');
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

const saveArgs = [createMockMessages(1), 'TestProvider', 'test-model'] as const;

function initRepo(dir: string): void {
	for (const args of [
		['init', '-q'],
		['config', 'user.email', 'test@example.com'],
		['config', 'user.name', 'Test'],
		['add', '-A'],
		['commit', '-q', '--allow-empty', '-m', 'init'],
	]) {
		execFileSync('git', args, {cwd: dir, stdio: 'ignore'});
	}
}

test.serial(
	'CheckpointManager reports symlinks as not captured and restores the rest',
	async t => {
		const dir = await createTempDir();
		try {
			await fs.writeFile(path.join(dir, 'a.txt'), 'a0');
			initRepo(dir);
			await fs.writeFile(path.join(dir, 'a.txt'), 'a1');
			try {
				await fs.symlink('a.txt', path.join(dir, 'link'));
				await fs.symlink('nowhere', path.join(dir, 'dangling'));
			} catch {
				t.pass('symlinks unavailable on this platform');
				return;
			}

			const manager = new CheckpointManager(dir);
			const metadata = await manager.saveCheckpoint('links', ...saveArgs);
			t.deepEqual(metadata.filesChanged, ['a.txt']);
			t.deepEqual(metadata.filesMissing, []);

			await fs.writeFile(path.join(dir, 'a.txt'), 'a2');
			const gaps = await manager.restoreFiles(
				await manager.loadCheckpoint('links'),
			);
			t.is(gaps.length, 1);
			t.regex(gaps[0]!, /link \(Symbolic link\)/);
			t.is(await fs.readFile(path.join(dir, 'a.txt'), 'utf-8'), 'a1');
			t.true((await fs.lstat(path.join(dir, 'dangling'))).isSymbolicLink());
		} finally {
			await cleanupTempDir(dir);
		}
	},
);

test.serial(
	'CheckpointManager truncated scan does not clobber dirty files beyond MAX_CHECKPOINT_FILES and non-git workspaces report gaps',
	async t => {
		const gitDir = await createTempDir();
		const nonGitDir = await fs.mkdtemp(path.join(tmpdir(), 'nanocoder-nongit-'));
		try {
			const git = (args: string[]): string =>
				execFileSync('git', args, {
					cwd: gitDir,
					encoding: 'utf8',
				});

			git(['init', '-q']);
			git(['config', 'user.name', 'Test User']);
			git(['config', 'user.email', 'test@example.com']);

			const totalFiles = MAX_CHECKPOINT_FILES + 3;
			for (let i = 0; i < totalFiles; i++) {
				await fs.writeFile(
					path.join(gitDir, `file-${String(i).padStart(2, '0')}.txt`),
					'committed\n',
					'utf8',
				);
			}
			git(['add', '.']);
			git(['commit', '-q', '-m', 'many files']);

			// Modify every file before checkpoint so scan hits MAX_CHECKPOINT_FILES
			for (let i = 0; i < totalFiles; i++) {
				await fs.writeFile(
					path.join(gitDir, `file-${String(i).padStart(2, '0')}.txt`),
					'uncommitted work\n',
					'utf8',
				);
			}

			const gitManager = new CheckpointManager(gitDir);
			const meta = await gitManager.saveCheckpoint(
				'truncated-cp',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);
			t.is(meta.workspaceTracking, 'truncated');

			const loadedGit = await gitManager.loadCheckpoint('truncated-cp');
			const truncGaps = await gitManager.restoreFiles(loadedGit);
			t.true(truncGaps.length >= 1);
			// Every dirty file beyond the cap must keep its uncommitted content.
			for (let i = 0; i < totalFiles; i++) {
				t.is(
					await fs.readFile(
						path.join(gitDir, `file-${String(i).padStart(2, '0')}.txt`),
						'utf8',
					),
					'uncommitted work\n',
				);
			}

			const nonGitManager = new CheckpointManager(nonGitDir);
			const nonGitMeta = await nonGitManager.saveCheckpoint(
				'nongit-cp',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);
			t.is(nonGitMeta.workspaceTracking, 'unavailable');
			const loadedNonGit = await nonGitManager.loadCheckpoint('nongit-cp');
			const nonGitGaps = await nonGitManager.restoreFiles(loadedNonGit);
			t.is(nonGitGaps.length, 1);
			t.regex(nonGitGaps[0]!, /Git was not available/);
		} finally {
			await cleanupTempDir(gitDir);
			await cleanupTempDir(nonGitDir);
		}
	},
);

async function createGitWorkspace(): Promise<{
	tempDir: string;
	git: (args: string[]) => string;
}> {
	const tempDir = await createTempDir();
	const git = (args: string[]): string =>
		execFileSync('git', args, {
			cwd: tempDir,
			encoding: 'utf8',
		});
	git(['init', '-q']);
	git(['config', 'user.name', 'Test User']);
	git(['config', 'user.email', 'test@example.com']);
	return {tempDir, git};
}

test.serial(
	'CheckpointManager rejects tampered metadata paths escaping checkpoint/workspace',
	async t => {
		const tempDir = await createTempDir();
		try {
			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'tampered-cp',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			const metadataPath = path.join(
				tempDir,
				'.nanocoder',
				'checkpoints',
				'tampered-cp',
				'metadata.json',
			);
			const meta = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
			meta.filesChanged = ['../outside.txt', '.'];
			await fs.writeFile(metadataPath, JSON.stringify(meta, null, 2), 'utf8');

			const validation = await manager.validateCheckpoint('tampered-cp');
			t.true(validation.valid);
			t.true(validation.warnings?.some(w => w.includes('filesChanged')) ?? false);

			const loaded = await manager.loadCheckpoint('tampered-cp');
			t.is(loaded.fileSnapshots.size, 0);

			loaded.metadata.filesMissing = ['../outside-delete.txt'];
			const gaps = await manager.restoreFiles(loaded);
			t.true(gaps.some(g => g.includes('outside-delete.txt')));
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager restores a deleted script as executable',
	async t => {
		if (process.platform === 'win32') {
			t.pass('no executable bit on Windows');
			return;
		}
		const dir = await createTempDir();
		try {
			const script = path.join(dir, 'run.sh');
			await fs.writeFile(script, '#!/bin/sh', {mode: 0o755});
			const manager = new CheckpointManager(dir);
			await manager.saveCheckpoint('mode', ...saveArgs, ['run.sh']);
			await fs.rm(script);
			await manager.restoreFiles(await manager.loadCheckpoint('mode'));
			t.true(((await fs.stat(script)).mode & 0o100) !== 0);
		} finally {
			await cleanupTempDir(dir);
		}
	},
);

test.serial(
	'CheckpointManager deletes nothing when the restore cannot go ahead',
	async t => {
		const dir = await createTempDir();
		try {
			await fs.mkdir(path.join(dir, 'a'));
			await fs.writeFile(path.join(dir, 'a/x.txt'), 'x');
			const manager = new CheckpointManager(dir);
			await manager.saveCheckpoint('shape', ...saveArgs, [
				'a/x.txt',
				'later.txt',
			]);
			await fs.rm(path.join(dir, 'a'), {recursive: true});
			await fs.writeFile(path.join(dir, 'a'), 'a file now');
			await fs.writeFile(path.join(dir, 'later.txt'), 'user work');

			const loaded = await manager.loadCheckpoint('shape');
			t.deepEqual(manager.filesToDelete(loaded), ['later.txt']);
			await t.throwsAsync(manager.restoreFiles(loaded), {
				message: /is not a directory/,
			});
			t.is(await fs.readFile(path.join(dir, 'later.txt'), 'utf-8'), 'user work');
		} finally {
			await cleanupTempDir(dir);
		}
	},
);

test.serial(
	'CheckpointManager validateRestorePath failure prevents deleting post-checkpoint files',
	async t => {
		const {tempDir, git} = await createGitWorkspace();
		try {
			await fs.writeFile(path.join(tempDir, 'app.ts'), 'v1\n', 'utf8');
			git(['add', 'app.ts']);
			git(['commit', '-q', '-m', 'init']);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'validate-first',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			const created = path.join(tempDir, 'keep-me-on-error.ts');
			await fs.writeFile(created, 'new work\n', 'utf8');

			const loaded = await manager.loadCheckpoint('validate-first');
			loaded.fileSnapshots.set('../escape.txt', Buffer.from('nope'));

			await t.throwsAsync(manager.restoreWorkspaceFiles(loaded), {
				message: /Cannot restore files/,
			});
			t.true(
				existsSync(created),
				'post-checkpoint files must not be deleted when restore validation fails',
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager preserves Architect explicit scope, legacy metadata, missing commit hash gap, and restore counts',
	async t => {
		const {tempDir, git} = await createGitWorkspace();
		try {
			await fs.writeFile(path.join(tempDir, 'clean.ts'), 'clean v1\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'scoped.ts'), 'scoped v1\n', 'utf8');
			git(['add', '.']);
			git(['commit', '-q', '-m', 'init']);

			const manager = new CheckpointManager(tempDir);
			// Explicit modifiedFiles (Architect mode) must leave workspaceTracking unset
			const explicitMeta = await manager.saveCheckpoint(
				'explicit-scope',
				createMockMessages(2),
				'TestProvider',
				'test-model',
				['scoped.ts'],
			);
			t.is(explicitMeta.workspaceTracking, undefined);
			t.is(explicitMeta.gitCommitHash, undefined);

			await fs.writeFile(path.join(tempDir, 'clean.ts'), 'clean user edit\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'scoped.ts'), 'scoped edit\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'unrelated.ts'), 'keep\n', 'utf8');

			const explicitLoaded = await manager.loadCheckpoint('explicit-scope');
			const explicitResult = await manager.restoreWorkspaceFiles(explicitLoaded);
			t.deepEqual(explicitResult, {
				gaps: [],
				restoredCount: 1,
				removedCount: 0,
				deletedPaths: [],
			});
			t.is(await fs.readFile(path.join(tempDir, 'scoped.ts'), 'utf8'), 'scoped v1\n');
			t.is(await fs.readFile(path.join(tempDir, 'clean.ts'), 'utf8'), 'clean user edit\n');
			t.true(existsSync(path.join(tempDir, 'unrelated.ts')));

			// Restore with missing gitCommitHash on git-head metadata reports a gap
			await manager.saveCheckpoint(
				'missing-hash',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);
			const missingHashLoaded = await manager.loadCheckpoint('missing-hash');
			delete missingHashLoaded.metadata.gitCommitHash;
			const missingHashGaps = await manager.restoreFiles(missingHashLoaded);
			t.true(
				missingHashGaps.some(g => g.includes('missing its recorded git commit hash')),
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager restores tracked gitignored files, skips nested repos cleanly, and honors gitattributes eol filters',
	async t => {
		const {tempDir, git} = await createGitWorkspace();
		try {
			await fs.writeFile(
				path.join(tempDir, '.gitattributes'),
				'crlf.txt text eol=crlf\n',
				'utf8',
			);
			await fs.writeFile(path.join(tempDir, '.gitignore'), 'tracked.ignored\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'tracked.ignored'), 'ignored v1\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'crlf.txt'), 'line1\r\nline2\r\n', 'utf8');
			git(['add', '-f', '.gitattributes', '.gitignore', 'tracked.ignored', 'crlf.txt']);
			git(['commit', '-q', '-m', 'init']);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'filters-and-nested',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			await fs.writeFile(path.join(tempDir, 'tracked.ignored'), 'ignored v2\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'crlf.txt'), 'changed\r\n', 'utf8');
			await fs.writeFile(path.join(tempDir, 'created.ts'), 'temp\n', 'utf8');

			// Nested git repo created after checkpoint must not be wiped
			const nestedRepo = path.join(tempDir, 'nested-repo');
			await fs.mkdir(nestedRepo, {recursive: true});
			execFileSync('git', ['init', '-q'], {cwd: nestedRepo});
			await fs.writeFile(path.join(nestedRepo, 'README.md'), 'nested\n', 'utf8');

			const loaded = await manager.loadCheckpoint('filters-and-nested');
			const result = await manager.restoreWorkspaceFiles(loaded);

			t.true(existsSync(path.join(nestedRepo, 'README.md')));
			t.true(result.gaps.some(g => g.includes('nested-repo')));
			t.false(existsSync(path.join(tempDir, 'created.ts')));
			t.is(result.removedCount, 1);
			t.is(
				await fs.readFile(path.join(tempDir, 'tracked.ignored'), 'utf8'),
				'ignored v1\n',
			);
			t.deepEqual(
				await fs.readFile(path.join(tempDir, 'crlf.txt')),
				Buffer.from('line1\r\nline2\r\n', 'utf8'),
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager preserves dirty tracked-gitignored files across save and restore',
	async t => {
		const {tempDir, git} = await createGitWorkspace();
		try {
			await fs.writeFile(
				path.join(tempDir, '.gitignore'),
				'tracked.ignored\n',
				'utf8',
			);
			await fs.writeFile(
				path.join(tempDir, 'tracked.ignored'),
				'head v1\n',
				'utf8',
			);
			git(['add', '-f', '.gitignore', 'tracked.ignored']);
			git(['commit', '-q', '-m', 'init']);

			await fs.writeFile(
				path.join(tempDir, 'tracked.ignored'),
				'dirty checkpoint v2\n',
				'utf8',
			);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'dirty-tracked-ignored',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			await fs.writeFile(
				path.join(tempDir, 'tracked.ignored'),
				'post-checkpoint v3\n',
				'utf8',
			);

			const loaded = await manager.loadCheckpoint('dirty-tracked-ignored');
			t.true(loaded.metadata.filesChanged.includes('tracked.ignored'));

			const result = await manager.restoreWorkspaceFiles(loaded);
			t.deepEqual(result.gaps, []);
			t.is(result.removedCount, 0);
			t.true(result.restoredCount >= 1);
			t.is(
				await fs.readFile(path.join(tempDir, 'tracked.ignored'), 'utf8'),
				'dirty checkpoint v2\n',
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager preserves force-staged gitignored files on unborn HEAD',
	async t => {
		const {tempDir, git} = await createGitWorkspace();
		try {
			await fs.writeFile(
				path.join(tempDir, '.gitignore'),
				'staged.ignored\nuntracked.ignored\n',
				'utf8',
			);
			await fs.writeFile(
				path.join(tempDir, 'staged.ignored'),
				'staged v1\n',
				'utf8',
			);
			await fs.writeFile(
				path.join(tempDir, 'untracked.ignored'),
				'leave alone\n',
				'utf8',
			);
			git(['add', '.gitignore']);
			git(['add', '-f', 'staged.ignored']);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'unborn-forced-ignored',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			await fs.writeFile(
				path.join(tempDir, 'staged.ignored'),
				'edited v2\n',
				'utf8',
			);

			const loaded = await manager.loadCheckpoint('unborn-forced-ignored');
			t.is(loaded.metadata.workspaceTracking, 'git-unborn');
			t.true(loaded.metadata.filesChanged.includes('staged.ignored'));

			const result = await manager.restoreWorkspaceFiles(loaded);
			t.deepEqual(result.gaps, []);
			t.is(result.removedCount, 0);
			t.true(result.restoredCount >= 2);
			t.is(
				await fs.readFile(path.join(tempDir, 'staged.ignored'), 'utf8'),
				'staged v1\n',
			);
			t.is(
				await fs.readFile(path.join(tempDir, 'untracked.ignored'), 'utf8'),
				'leave alone\n',
			);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager skips tampered non-string metadata paths and labels unsafe removals clearly',
	async t => {
		const {tempDir, git} = await createGitWorkspace();
		try {
			await fs.writeFile(path.join(tempDir, 'app.ts'), 'v1\n', 'utf8');
			git(['add', 'app.ts']);
			git(['commit', '-q', '-m', 'init']);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'tampered-types',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			const metadataPath = path.join(
				tempDir,
				'.nanocoder',
				'checkpoints',
				'tampered-types',
				'metadata.json',
			);
			const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
			metadata.filesChanged = [42, ...metadata.filesChanged];
			metadata.filesMissing = [null, '../outside.txt'];
			await fs.writeFile(
				metadataPath,
				JSON.stringify(metadata, null, 2),
				'utf8',
			);

			const validation = await manager.validateCheckpoint('tampered-types');
			t.true(validation.warnings.some(w => w.includes('42')));
			t.true(validation.warnings.some(w => w.includes('null')));

			const loaded = await manager.loadCheckpoint('tampered-types');
			const result = await manager.restoreWorkspaceFiles(loaded);
			t.true(
				result.gaps.some(g =>
					g.includes(
						'post-checkpoint deletion path(s) resolved outside the workspace and were NOT deleted',
					),
				),
			);
			t.true(result.gaps.some(g => g.includes('../outside.txt')));
			t.is(result.removedCount, 0);

			// Non-array skippedFiles must fail validation cleanly without crashing restoreWorkspaceFiles
			metadata.filesChanged = metadata.filesChanged.filter(
				(f: unknown) => typeof f === 'string',
			);
			metadata.filesMissing = [];
			metadata.skippedFiles = {bad: true};
			await fs.writeFile(
				metadataPath,
				JSON.stringify(metadata, null, 2),
				'utf8',
			);

			const badSkippedValidation =
				await manager.validateCheckpoint('tampered-types');
			t.false(badSkippedValidation.valid);
			t.true(
				badSkippedValidation.errors.some(e =>
					e.includes('Invalid metadata.skippedFiles: expected an array'),
				),
			);

			const loadedBadSkipped = await manager.loadCheckpoint('tampered-types');
			const badSkippedResult =
				await manager.restoreWorkspaceFiles(loadedBadSkipped);
			t.is(badSkippedResult.removedCount, 0);
		} finally {
			await cleanupTempDir(tempDir);
		}
	},
);

test.serial(
	'CheckpointManager leaves submodules added after checkpoint in place and reports a gap',
	async t => {
		const {tempDir, git} = await createGitWorkspace();
		const {tempDir: subOrigin, git: subGit} = await createGitWorkspace();
		try {
			await fs.writeFile(path.join(subOrigin, 'sub.txt'), 'submodule v1\n', 'utf8');
			subGit(['add', 'sub.txt']);
			subGit(['commit', '-q', '-m', 'sub init']);

			await fs.writeFile(path.join(tempDir, 'app.ts'), 'v1\n', 'utf8');
			git(['add', 'app.ts']);
			git(['commit', '-q', '-m', 'init']);

			const manager = new CheckpointManager(tempDir);
			await manager.saveCheckpoint(
				'before-submodule',
				createMockMessages(2),
				'TestProvider',
				'test-model',
			);

			await fs.writeFile(path.join(tempDir, 'app.ts'), 'v2\n', 'utf8');
			git([
				'-c',
				'protocol.file.allow=always',
				'submodule',
				'add',
				'-q',
				subOrigin,
				'thesub',
			]);
			git(['commit', '-q', '-m', 'add submodule']);

			const loaded = await manager.loadCheckpoint('before-submodule');
			const result = await manager.restoreWorkspaceFiles(loaded);

			t.is(await fs.readFile(path.join(tempDir, 'app.ts'), 'utf8'), 'v1\n');
			t.false(existsSync(path.join(tempDir, '.gitmodules')));
			t.is(
				(
					await fs.readFile(path.join(tempDir, 'thesub', 'sub.txt'), 'utf8')
				).trim(),
				'submodule v1',
			);
			t.true(result.gaps.some(g => g.includes('thesub')));
		} finally {
			await cleanupTempDir(tempDir);
			await cleanupTempDir(subOrigin);
		}
	},
);
