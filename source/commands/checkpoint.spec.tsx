import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CheckpointManager} from '@/services/checkpoint-manager';
import {renderWithTheme} from '@/test-utils/render-with-theme';
import type {CheckpointMetadata} from '@/types/checkpoint';
import type {CommandContext} from '@/types/commands';
import type {Message} from '@/types/core';
import test from 'ava';
import React from 'react';
import {checkpointCommand, runCheckpointSubcommand} from './checkpoint';

// The command's default CheckpointManager is rooted at process.cwd(). Run from
// a throwaway workspace so the suite never writes checkpoints into, or appends
// entries to the tracked .nanocoder/.gitignore of, the repo it runs in.
const originalCwd = process.cwd();
const workspace = mkdtempSync(join(tmpdir(), 'checkpoint-command-spec-'));

test.before(() => {
	process.chdir(workspace);
});

test.after.always(() => {
	process.chdir(originalCwd);
	rmSync(workspace, {recursive: true, force: true});
});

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

const mockMetadata = {
	provider: 'TestProvider',
	model: 'test-model',
};

// Command metadata tests
test('checkpointCommand has correct name', t => {
	t.is(checkpointCommand.name, 'checkpoint');
});

test('checkpointCommand has description', t => {
	t.truthy(checkpointCommand.description);
	t.true(checkpointCommand.description.length > 0);
});

test('checkpointCommand has a run function', t => {
	t.is(typeof checkpointCommand.run, 'function');
});

// Help command tests
test('checkpointCommand shows help with no arguments', async t => {
	const result = await runCheckpointSubcommand([], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('Checkpoint Commands'));
});

test('checkpointCommand shows help with help argument', async t => {
	const result = await runCheckpointSubcommand(['help'], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('Checkpoint Commands'));
	t.true(output.includes('/checkpoint create'));
	t.true(output.includes('/checkpoint list'));
	t.true(output.includes('/checkpoint show'));
	t.true(output.includes('/checkpoint load'));
	t.true(output.includes('/checkpoint delete'));
});

test('checkpointCommand shows help with --help flag', async t => {
	const result = await runCheckpointSubcommand(['--help'], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('Checkpoint Commands'));
});

test('checkpointCommand shows help with -h flag', async t => {
	const result = await runCheckpointSubcommand(['-h'], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('Checkpoint Commands'));
});

// Create subcommand tests
test('checkpointCommand create warns when no messages', async t => {
	const result = await runCheckpointSubcommand(['create'], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('No messages to checkpoint'));
});

test('checkpointCommand create alias "save" works', async t => {
	const result = await runCheckpointSubcommand(['save'], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('No messages to checkpoint'));
});

// List subcommand tests
test('checkpointCommand list shows checkpoints', async t => {
	const result = await runCheckpointSubcommand(['list'], [], mockMetadata);
	// Just verify it returns something (actual checkpoints depend on state)
	t.truthy(result);
});

test('checkpointCommand keeps its runtime files in the working directory', async t => {
	await runCheckpointSubcommand(['list'], [], mockMetadata);
	t.true(existsSync(join(workspace, '.nanocoder', '.gitignore')));
});

test('checkpointCommand list alias "ls" works', async t => {
	const result = await runCheckpointSubcommand(['ls'], [], mockMetadata);
	t.truthy(result);
});

// Load subcommand tests
test('checkpointCommand load with non-existent checkpoint shows error', async t => {
	const messages = createMockMessages(2);
	const result = await runCheckpointSubcommand(
		['load', 'non-existent-checkpoint-xyz'],
		messages,
		mockMetadata,
	);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('does not exist'));
});

test('checkpointCommand load alias "restore" works', async t => {
	const messages = createMockMessages(2);
	const result = await runCheckpointSubcommand(
		['restore', 'non-existent'],
		messages,
		mockMetadata,
	);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('does not exist'));
});

// Delete subcommand tests
test('checkpointCommand delete requires name', async t => {
	const result = await runCheckpointSubcommand(['delete'], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('specify a checkpoint name'));
});

test('checkpointCommand delete with non-existent checkpoint shows error', async t => {
	const result = await runCheckpointSubcommand(
		['delete', 'non-existent-checkpoint-xyz'],
		[],
		mockMetadata,
	);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('does not exist'));
});

test('checkpointCommand delete alias "remove" works', async t => {
	const result = await runCheckpointSubcommand(
		['remove', 'non-existent'],
		[],
		mockMetadata,
	);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('does not exist'));
});

test('checkpointCommand delete alias "rm" works', async t => {
	const result = await runCheckpointSubcommand(
		['rm', 'non-existent'],
		[],
		mockMetadata,
	);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('does not exist'));
});

// Unknown subcommand tests
test('checkpointCommand shows error for unknown subcommand', async t => {
	const result = await runCheckpointSubcommand(['unknown'], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('Unknown checkpoint subcommand'));
	t.true(output.includes('unknown'));
	t.true(output.includes('/checkpoint help'));
});

test('checkpointCommand handles subcommand case-insensitively', async t => {
	const result1 = await runCheckpointSubcommand(['HELP'], [], mockMetadata);
	const result2 = await runCheckpointSubcommand(['Help'], [], mockMetadata);
	const result3 = await runCheckpointSubcommand(['LIST'], [], mockMetadata);

	const {lastFrame: frame1} = renderWithTheme(result1 as React.ReactElement);
	const {lastFrame: frame2} = renderWithTheme(result2 as React.ReactElement);

	t.true((frame1() || '').includes('Checkpoint Commands'));
	t.true((frame2() || '').includes('Checkpoint Commands'));
	t.truthy(result3); // Just verify it doesn't throw
});

// Multiple word checkpoint name tests
test('checkpointCommand delete handles multi-word names', async t => {
	const result = await runCheckpointSubcommand(
		['delete', 'my', 'checkpoint', 'name'],
		[],
		mockMetadata,
	);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	// Should join the words and look for "my checkpoint name"
	t.true(output.includes('my checkpoint name'));
});

test('checkpointCommand load handles multi-word names', async t => {
	const result = await runCheckpointSubcommand(
		['load', 'my', 'checkpoint', 'name'],
		[],
		mockMetadata,
	);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('my checkpoint name'));
});

// Handler returns React elements
test('checkpointCommand handler returns React element', async t => {
	const result = await runCheckpointSubcommand(['help'], [], mockMetadata);
	t.true(React.isValidElement(result));
});

test('checkpointCommand create handler returns React element', async t => {
	const result = await runCheckpointSubcommand(['create'], [], mockMetadata);
	t.true(React.isValidElement(result));
});

test('checkpointCommand list handler returns React element', async t => {
	const result = await runCheckpointSubcommand(['list'], [], mockMetadata);
	t.true(React.isValidElement(result));
});

test('checkpointCommand delete handler returns React element', async t => {
	const result = await runCheckpointSubcommand(['delete'], [], mockMetadata);
	t.true(React.isValidElement(result));
});

// Verify help content is comprehensive
test('checkpointCommand help includes all subcommands', async t => {
	const result = await runCheckpointSubcommand(['help'], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	// Check for create subcommand
	t.true(output.includes('create'));
	t.true(output.includes('snapshot'));

	// Check for list subcommand
	t.true(output.includes('list'));

	// Check for load subcommand
	t.true(output.includes('load'));
	t.true(output.includes('restore') || output.includes('Interactive'));

	// Check for delete subcommand
	t.true(output.includes('delete'));

	// Check for help subcommand
	t.true(output.includes('help'));
});

test('checkpointCommand help includes examples', async t => {
	const result = await runCheckpointSubcommand(['help'], [], mockMetadata);
	const {lastFrame} = renderWithTheme(result as React.ReactElement);
	const output = lastFrame() || '';

	t.true(output.includes('Example'));
});

// Show subcommand tests
const checkpointsDir = join(workspace, '.nanocoder', 'checkpoints');

/** Write a checkpoint's metadata by hand, as an older version might have. */
function writeMetadata(name: string, metadata: Partial<CheckpointMetadata>) {
	const dir = join(checkpointsDir, name);
	mkdirSync(dir, {recursive: true});
	writeFileSync(
		join(dir, 'metadata.json'),
		JSON.stringify({
			name,
			timestamp: '2026-12-01T10:00:00.000Z',
			messageCount: 2,
			filesChanged: [],
			provider: {name: 'TestProvider', model: 'test-model'},
			...metadata,
		}),
	);
}

/** Run `/checkpoint <argText>` the way the dispatcher does. */
async function runCheckpoint(
	argText: string,
	messages: Message[] = [],
): Promise<string> {
	const completion = await checkpointCommand.run({
		argText,
		messages,
		...mockMetadata,
	} as unknown as CommandContext);
	if (typeof completion !== 'object' || !('show' in completion)) {
		throw new Error('expected /checkpoint to show output');
	}
	const {lastFrame} = renderWithTheme(completion.show as React.ReactElement);
	// Long lines wrap at the terminal width.
	return (lastFrame() || '').replace(/\s+/g, ' ');
}

test('checkpointCommand show lists every group of a checkpoint with spaces in its name', async t => {
	writeMetadata('before refactor', {
		filesChanged: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'],
		filesMissing: ['src/new.ts'],
		skippedFiles: [{path: 'locked.db', reason: 'EBUSY'}],
		truncatedFileCount: 7,
	});
	writeMetadata('before', {filesChanged: ['src/other.ts']});

	const output = await runCheckpoint('show before refactor');

	t.true(output.includes("Checkpoint 'before refactor', saved"));
	t.true(
		output.includes(
			'Would restore (4): • src/a.ts • src/b.ts • src/c.ts • src/d.ts Would remove (1)',
		),
	);
	t.regex(output, /Would remove \(1\), [^•]*• src\/new\.ts Skipped/);
	t.regex(output, /Skipped [^•]*\(1\), [^•]*• locked\.db \(EBUSY\)/);
	t.true(output.includes('50-file limit: 7 more modified file(s)'));
	t.true(output.includes('A file may already match its snapshot.'));
	t.false(output.includes('src/other.ts'));
});

test('checkpointCommand show handles an older checkpoint without the optional fields', async t => {
	writeMetadata('older', {filesChanged: ['src/a.ts']});

	const output = await runCheckpoint('show older');

	t.true(output.includes('Would restore (1): • src/a.ts'));
	t.false(output.includes('Would remove'));
	t.false(output.includes('Skipped'));
	t.false(output.includes('limit'));
});

test('checkpointCommand show says when a checkpoint has no files', async t => {
	writeMetadata('empty', {});

	t.true((await runCheckpoint('show empty')).includes('Would restore: no files'));
});

test('checkpointCommand show reports an unknown name', async t => {
	const output = await runCheckpoint('show no such checkpoint');

	t.true(output.includes("Checkpoint 'no such checkpoint' does not exist"));
	t.true(output.includes('/checkpoint list'));
});

test('checkpointCommand show requires a name', async t => {
	const output = await runCheckpoint('show');

	t.true(output.includes('specify a checkpoint name to show'));
	t.true(output.includes('/checkpoint show <name>'));
});

test('checkpointCommand show restores nothing, saves nothing and keeps the conversation', async t => {
	const edited = join(workspace, 'edited.txt');
	const created = join(workspace, 'created.txt');
	const messages = createMockMessages(2);
	writeFileSync(edited, 'before');
	await new CheckpointManager(workspace).saveCheckpoint(
		'inspect only',
		messages,
		'TestProvider',
		'test-model',
		['edited.txt', 'created.txt'],
	);
	writeFileSync(edited, 'after');
	writeFileSync(created, 'new');
	const checkpointsBefore = readdirSync(checkpointsDir).sort();

	const output = await runCheckpoint('show inspect only', messages);

	t.true(output.includes('Would restore (1): • edited.txt'));
	t.regex(output, /Would remove \(1\), [^•]*• created\.txt/);
	t.is(readFileSync(edited, 'utf-8'), 'after');
	t.is(readFileSync(created, 'utf-8'), 'new');
	t.deepEqual(readdirSync(checkpointsDir).sort(), checkpointsBefore);
	t.deepEqual(messages, createMockMessages(2));
});
