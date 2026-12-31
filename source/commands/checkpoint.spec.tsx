import {execFileSync} from 'node:child_process';
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {renderWithTheme} from '@/test-utils/render-with-theme';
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

test.serial(
	'checkpointCommand create and load undo edits to clean tracked files and remove created files',
	async t => {
		const git = (args: string[]) =>
			execFileSync('git', args, {cwd: workspace, encoding: 'utf8'});

		git(['init', '-q']);
		git(['config', 'user.name', 'Test User']);
		git(['config', 'user.email', 'test@example.com']);

		const appPath = join(workspace, 'app.ts');
		const newPath = join(workspace, 'new.ts');
		writeFileSync(appPath, 'working version\n', 'utf8');
		git(['add', 'app.ts']);
		git(['commit', '-q', '-m', 'initial']);

		try {
			const messages = createMockMessages(2);
			const createResult = await runCheckpointSubcommand(
				['create', 'before-refactor'],
				messages,
				mockMetadata,
			);
			const createOutput =
				renderWithTheme(createResult as React.ReactElement).lastFrame() || '';
			t.true(createOutput.includes("Checkpoint 'before-refactor' created"));

			writeFileSync(appPath, 'broken refactor\n', 'utf8');
			writeFileSync(newPath, 'export const added = 1;\n', 'utf8');

			const loadResult = await runCheckpointSubcommand(
				['load', 'before-refactor'],
				messages,
				mockMetadata,
			);
			const loadOutput =
				renderWithTheme(loadResult as React.ReactElement).lastFrame() || '';

			t.true(loadOutput.includes('restored successfully'));
			t.true(loadOutput.includes('created after the checkpoint deleted'));
			t.is(readFileSync(appPath, 'utf8'), 'working version\n');
			t.false(existsSync(newPath));
		} finally {
			await runCheckpointSubcommand(
				['delete', 'before-refactor'],
				[],
				mockMetadata,
			);
			rmSync(join(workspace, '.git'), {recursive: true, force: true});
			rmSync(appPath, {force: true});
			rmSync(newPath, {force: true});
		}
	},
);
