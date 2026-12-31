import {randomUUID} from 'node:crypto';
import {readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import React from 'react';
import type {Command} from '@/types/index';
import type {Task} from '@/tools/tasks/types.js';

// ============================================================================
// /tasks Command Tests
// ============================================================================
// Tests for the /tasks slash command that provides interactive task management.
//
// Task state is session-scoped and stored under the app data directory, so
// isolation here means (a) pointing NANOCODER_DATA_DIR at a temp dir before
// anything imports the artifact manager, and (b) giving each test its own
// session id. Nothing is written to the working directory any more.

const dataDir = join(tmpdir(), `nanocoder-tasks-command-${process.pid}`);
process.env.NANOCODER_DATA_DIR = dataDir;

// Imported lazily so the env var above is in place before the artifact
// manager module initialises and resolves its root directory.
let tasksCommand: Command;
let loadTasks: typeof import('@/tools/tasks/storage.js').loadTasks;
let saveTasks: typeof import('@/tools/tasks/storage.js').saveTasks;
let getTasksPath: typeof import('@/tools/tasks/storage.js').getTasksPath;
let setCliSessionId: typeof import('@/session/cli-session-context.js').setCliSessionId;

test.before(async () => {
	// No mkdir needed: the artifact manager creates session directories on
	// demand with the right permissions.
	({tasksCommand} = await import('./tasks.js'));
	({getTasksPath, loadTasks, saveTasks} = await import(
		'@/tools/tasks/storage.js'
	));
	({setCliSessionId} = await import('@/session/cli-session-context.js'));
});

test.after.always(async () => {
	setCliSessionId?.(null);
	await rm(dataDir, {recursive: true, force: true}).catch(() => {});
});

/**
 * Give the test its own session so its task list is isolated from every other
 * test in the file. `restore` clears the active session id again.
 */
async function setupTestEnv(
	_label: string,
): Promise<{sessionId: string; restore: () => void}> {
	const sessionId = randomUUID();
	setCliSessionId(sessionId);
	return {
		sessionId,
		restore: () => {
			setCliSessionId(null);
		},
	};
}

function getSampleTasks(): Task[] {
	return [
		{
			id: 'task-1',
			title: 'First Task',
			description: 'First task description',
			status: 'pending',
			createdAt: '2024-01-01T00:00:00.000Z',
			updatedAt: '2024-01-01T00:00:00.000Z',
		},
		{
			id: 'task-2',
			title: 'Second Task',
			status: 'in_progress',
			createdAt: '2024-01-01T00:00:00.000Z',
			updatedAt: '2024-01-02T00:00:00.000Z',
		},
		{
			id: 'task-3',
			title: 'Third Task',
			description: 'Third task description',
			status: 'completed',
			createdAt: '2024-01-01T00:00:00.000Z',
			updatedAt: '2024-01-03T00:00:00.000Z',
			completedAt: '2024-01-03T00:00:00.000Z',
		},
	];
}

// ============================================================================
// Command Definition Tests
// ============================================================================

test('tasks command has correct name', t => {
	t.is(tasksCommand.name, 'tasks');
});

test('tasks command has description', t => {
	t.truthy(tasksCommand.description);
	t.true(tasksCommand.description.length > 0);
});

test('tasks command has handler function', t => {
	t.is(typeof tasksCommand.handler, 'function');
});

// ============================================================================
// List Tasks Tests (no args)
// ============================================================================

test('handler - lists tasks when no args provided', async t => {
	const env = await setupTestEnv('list-tasks');
	try {
		await saveTasks(getSampleTasks());

		const result = await tasksCommand.handler([]);

		t.true(React.isValidElement(result));
		if (React.isValidElement(result) && typeof result.type === 'function') {
			t.is(result.type.name, 'TasksDisplay');
		}
	} finally {
		env.restore();
	}
});

test('handler - lists tasks when empty task list', async t => {
	const env = await setupTestEnv('list-empty');
	try {
		const result = await tasksCommand.handler([]);

		t.truthy(result);
	} finally {
		env.restore();
	}
});

// ============================================================================
// Add Task Tests
// ============================================================================

test('handler - adds task with "add" subcommand', async t => {
	const env = await setupTestEnv('add-task');
	try {
		await tasksCommand.handler(['add', 'New', 'Task', 'Title']);

		const tasks = await loadTasks();
		t.is(tasks.length, 1);
		t.is(tasks[0]?.title, 'New Task Title');
		t.is(tasks[0]?.status, 'pending');
	} finally {
		env.restore();
	}
});

test('handler - returns error when add has no title', async t => {
	const env = await setupTestEnv('add-no-title');
	try {
		const result = await tasksCommand.handler(['add']);

		t.truthy(result);
		// Should return error component
		const tasks = await loadTasks();
		t.is(tasks.length, 0);
	} finally {
		env.restore();
	}
});

test('handler - adds task to existing list', async t => {
	const env = await setupTestEnv('add-existing');
	try {
		await saveTasks(getSampleTasks());

		await tasksCommand.handler(['add', 'Fourth', 'Task']);

		const tasks = await loadTasks();
		t.is(tasks.length, 4);
		t.is(tasks[3]?.title, 'Fourth Task');
	} finally {
		env.restore();
	}
});

// ============================================================================
// Remove Task Tests
// ============================================================================

test('handler - removes task with "remove" subcommand', async t => {
	const env = await setupTestEnv('remove-task');
	try {
		await saveTasks(getSampleTasks());

		await tasksCommand.handler(['remove', '2']);

		const tasks = await loadTasks();
		t.is(tasks.length, 2);
		t.is(tasks[0]?.id, 'task-1');
		t.is(tasks[1]?.id, 'task-3');
	} finally {
		env.restore();
	}
});

test('handler - removes task with "rm" alias', async t => {
	const env = await setupTestEnv('rm-task');
	try {
		await saveTasks(getSampleTasks());

		await tasksCommand.handler(['rm', '1']);

		const tasks = await loadTasks();
		t.is(tasks.length, 2);
		t.is(tasks[0]?.id, 'task-2');
	} finally {
		env.restore();
	}
});

test('handler - returns error when remove has no number', async t => {
	const env = await setupTestEnv('remove-no-num');
	try {
		await saveTasks(getSampleTasks());

		const result = await tasksCommand.handler(['remove']);

		t.truthy(result);
		// Tasks should remain unchanged
		const tasks = await loadTasks();
		t.is(tasks.length, 3);
	} finally {
		env.restore();
	}
});

test('handler - returns error for invalid task number', async t => {
	const env = await setupTestEnv('remove-invalid');
	try {
		await saveTasks(getSampleTasks());

		const result = await tasksCommand.handler(['remove', 'abc']);

		t.truthy(result);
		const tasks = await loadTasks();
		t.is(tasks.length, 3);
	} finally {
		env.restore();
	}
});

test('handler - returns error for task number 0', async t => {
	const env = await setupTestEnv('remove-zero');
	try {
		await saveTasks(getSampleTasks());

		const result = await tasksCommand.handler(['remove', '0']);

		t.truthy(result);
		const tasks = await loadTasks();
		t.is(tasks.length, 3);
	} finally {
		env.restore();
	}
});

test('handler - returns error for negative task number', async t => {
	const env = await setupTestEnv('remove-negative');
	try {
		await saveTasks(getSampleTasks());

		const result = await tasksCommand.handler(['remove', '-1']);

		t.truthy(result);
		const tasks = await loadTasks();
		t.is(tasks.length, 3);
	} finally {
		env.restore();
	}
});

test('handler - returns error for out of range task number', async t => {
	const env = await setupTestEnv('remove-range');
	try {
		await saveTasks(getSampleTasks());

		const result = await tasksCommand.handler(['remove', '99']);

		t.truthy(result);
		const tasks = await loadTasks();
		t.is(tasks.length, 3);
	} finally {
		env.restore();
	}
});

// ============================================================================
// Clear Tasks Tests
// ============================================================================

test('handler - clears all tasks with "clear" subcommand', async t => {
	const env = await setupTestEnv('clear-tasks');
	try {
		await saveTasks(getSampleTasks());

		await tasksCommand.handler(['clear']);

		const tasks = await loadTasks();
		t.is(tasks.length, 0);
	} finally {
		env.restore();
	}
});

test('handler - clear works when no tasks exist', async t => {
	const env = await setupTestEnv('clear-empty');
	try {
		const result = await tasksCommand.handler(['clear']);

		t.truthy(result);
		const tasks = await loadTasks();
		t.is(tasks.length, 0);
	} finally {
		env.restore();
	}
});

// ============================================================================
// Update Task Status Tests
// ============================================================================

test('handler - completes a task with "done" subcommand', async t => {
	const env = await setupTestEnv('complete-task');
	try {
		await saveTasks(getSampleTasks());
		const before = new Date().toISOString();

		await tasksCommand.handler(['done', '1']);

		const tasks = await loadTasks();
		t.is(tasks.length, 3);
		t.is(tasks[0]?.id, 'task-1');
		t.is(tasks[0]?.title, 'First Task');
		t.is(tasks[0]?.description, 'First task description');
		t.is(tasks[0]?.status, 'completed');
		t.truthy(tasks[0]?.completedAt);
		t.truthy(tasks[0]?.updatedAt);
		t.true(tasks[0]!.updatedAt >= before);
	} finally {
		env.restore();
	}
});

test('handler - supports complete alias and clears completedAt when starting', async t => {
	const env = await setupTestEnv('start-task');
	try {
		await saveTasks(getSampleTasks());

		await tasksCommand.handler(['start', '3']);
		let tasks = await loadTasks();
		t.is(tasks[2]?.id, 'task-3');
		t.is(tasks[2]?.title, 'Third Task');
		t.is(tasks[2]?.description, 'Third task description');
		t.is(tasks[2]?.status, 'in_progress');
		t.falsy(tasks[2]?.completedAt);

		await tasksCommand.handler(['complete', '1']);
		tasks = await loadTasks();
		t.is(tasks[0]?.status, 'completed');
		t.truthy(tasks[0]?.completedAt);
	} finally {
		env.restore();
	}
});

test('handler - returns error for invalid status task number', async t => {
	const env = await setupTestEnv('status-invalid');
	try {
		await saveTasks(getSampleTasks());

		const result = await tasksCommand.handler(['done', 'abc']);

		t.truthy(result);
		const tasks = await loadTasks();
		t.is(tasks[0]?.status, 'pending');
	} finally {
		env.restore();
	}
});

test('handler - returns error for status task number out of range', async t => {
	const env = await setupTestEnv('status-range');
	try {
		await saveTasks(getSampleTasks());

		const result = await tasksCommand.handler(['start', '99']);

		t.truthy(result);
		const tasks = await loadTasks();
		t.is(tasks.length, 3);
	} finally {
		env.restore();
	}
});

// Rename Task Tests

test('handler - rename changes only the title and updatedAt', async t => {
	const env = await setupTestEnv('rename-task');
	try {
		const [first, second, completed] = getSampleTasks();
		const seeded = [first!, completed!, second!];
		await saveTasks(seeded);
		const before = new Date().toISOString();

		await tasksCommand.handler(['rename', '2', 'Better', 'title']);

		const tasks = await loadTasks();
		t.deepEqual(tasks, [
			first!,
			{...completed!, title: 'Better title', updatedAt: tasks[1]!.updatedAt},
			second!,
		]);
		t.true(tasks[1]!.updatedAt >= before);
	} finally {
		env.restore();
	}
});

test('handler - rename keeps quotes and a leading number in the title', async t => {
	const env = await setupTestEnv('rename-quotes');
	try {
		await saveTasks(getSampleTasks());

		// Split the way the command dispatcher splits typed input.
		await tasksCommand.handler('RENAME 1 2  "big"   Wins'.split(/\s+/));

		const tasks = await loadTasks();
		t.is(tasks[0]?.title, '2 "big" Wins');
	} finally {
		env.restore();
	}
});

test('handler - rename to the same title still bumps updatedAt', async t => {
	const env = await setupTestEnv('rename-same');
	try {
		await saveTasks(getSampleTasks());

		await tasksCommand.handler(['rename', '1', 'First', 'Task']);

		const tasks = await loadTasks();
		t.is(tasks[0]?.title, 'First Task');
		t.true(tasks[0]!.updatedAt > '2024-01-01T00:00:00.000Z');
	} finally {
		env.restore();
	}
});

const renameUsage = 'Usage: /tasks rename <number> <title>';
const renameBadNumber =
	'Please provide a valid task number (e.g., /tasks rename 1 new title)';

for (const [label, args, message] of [
	['nothing', ['rename'], renameUsage],
	['no title', ['rename', '1'], renameUsage],
	['a blank title', ['rename', '1', '   '], renameUsage],
	['no number', ['rename', 'New', 'title'], renameBadNumber],
	['trailing characters', ['rename', '2x', 'New'], renameBadNumber],
	['zero', ['rename', '0', 'New'], renameBadNumber],
	[
		'an out of range number',
		['rename', '4', 'New'],
		'Task 4 not found. You have 3 task(s).',
	],
] as const) {
	test(`handler - rename refuses ${label} without saving`, async t => {
		const env = await setupTestEnv('rename-invalid');
		try {
			await saveTasks(getSampleTasks());
			// Compact JSON, so any save would reformat the file.
			const path = getTasksPath(env.sessionId)!;
			const stored = JSON.stringify(getSampleTasks());
			await writeFile(path, stored);

			const result = await tasksCommand.handler([...args]);

			const {props} = result as React.ReactElement<{
				message: string;
				isError?: boolean;
			}>;
			t.is(props.message, message);
			t.true(props.isError);
			t.is(await readFile(path, 'utf8'), stored);
		} finally {
			env.restore();
		}
	});
}

test('handler - rename on an empty list saves nothing', async t => {
	const env = await setupTestEnv('rename-empty');
	try {
		const result = await tasksCommand.handler(['rename', '1', 'New']);

		const {props} = result as React.ReactElement<{message: string}>;
		t.is(props.message, 'Task 1 not found. You have 0 task(s).');
		await t.throwsAsync(readFile(getTasksPath(env.sessionId)!), {
			code: 'ENOENT',
		});
	} finally {
		env.restore();
	}
});

// ============================================================================
// Explicit Command Validation Tests
// ============================================================================

test('handler - lists tasks with "list" subcommand', async t => {
	const env = await setupTestEnv('list-subcommand');
	try {
		await saveTasks(getSampleTasks());
		const result = await tasksCommand.handler(['list']);

		t.true(React.isValidElement(result));
		if (React.isValidElement(result) && typeof result.type === 'function') {
			t.is(result.type.name, 'TasksDisplay');
		}
		const tasks = await loadTasks();
		t.is(tasks.length, 3);
	} finally {
		env.restore();
	}
});

test('handler - returns error for unknown subcommand without adding a task', async t => {
	const env = await setupTestEnv('unknown-subcommand');
	try {
		const result = await tasksCommand.handler(['completee', '1']);

		t.true(React.isValidElement(result));
		if (React.isValidElement(result) && typeof result.type === 'function') {
			t.is(result.type.name, 'TaskMessage');
			t.true(result.props.message.includes('Unknown subcommand'));
		}
		const tasks = await loadTasks();
		t.is(tasks.length, 0);
	} finally {
		env.restore();
	}
});

test('handler - rejects trailing characters in remove task number', async t => {
	const env = await setupTestEnv('remove-invalid-suffix');
	try {
		await saveTasks(getSampleTasks());

		const result = await tasksCommand.handler(['remove', '1abc']);

		t.true(React.isValidElement(result));
		const tasks = await loadTasks();
		t.is(tasks.length, 3);
		t.is(tasks[0]?.id, 'task-1');
	} finally {
		env.restore();
	}
});

// ============================================================================
// Case Insensitivity Tests
// ============================================================================

test('handler - subcommands are case insensitive', async t => {
	const env = await setupTestEnv('case-insensitive');
	try {
		await saveTasks(getSampleTasks());

		await tasksCommand.handler(['ADD', 'New', 'Task']);

		const tasks = await loadTasks();
		t.is(tasks.length, 4);
	} finally {
		env.restore();
	}
});

test('handler - clear is case insensitive', async t => {
	const env = await setupTestEnv('clear-case');
	try {
		await saveTasks(getSampleTasks());

		await tasksCommand.handler(['CLEAR']);

		const tasks = await loadTasks();
		t.is(tasks.length, 0);
	} finally {
		env.restore();
	}
});

test('handler - remove is case insensitive', async t => {
	const env = await setupTestEnv('remove-case');
	try {
		await saveTasks(getSampleTasks());

		await tasksCommand.handler(['REMOVE', '1']);

		const tasks = await loadTasks();
		t.is(tasks.length, 2);
	} finally {
		env.restore();
	}
});

// ============================================================================
// Edge Cases
// ============================================================================

test('handler - handles special characters in task title', async t => {
	const env = await setupTestEnv('special-chars');
	try {
		const specialTitle = 'Task with "quotes" & <brackets>';
		await tasksCommand.handler(['add', ...specialTitle.split(' ')]);

		const tasks = await loadTasks();
		t.is(tasks[0]?.title, specialTitle);
	} finally {
		env.restore();
	}
});

test('handler - generates unique task IDs', async t => {
	const env = await setupTestEnv('unique-ids');
	try {
		await tasksCommand.handler(['add', 'Task 1']);
		await tasksCommand.handler(['add', 'Task 2']);
		await tasksCommand.handler(['add', 'Task 3']);

		const tasks = await loadTasks();
		const ids = tasks.map(t => t.id);
		const uniqueIds = new Set(ids);
		t.is(uniqueIds.size, 3);
	} finally {
		env.restore();
	}
});

test('handler - sets proper timestamps on new task', async t => {
	const env = await setupTestEnv('timestamps');
	try {
		const before = new Date().toISOString();
		await tasksCommand.handler(['add', 'New', 'Task']);
		const after = new Date().toISOString();

		const tasks = await loadTasks();
		t.truthy(tasks[0]?.createdAt);
		t.truthy(tasks[0]?.updatedAt);
		t.true(tasks[0]!.createdAt >= before);
		t.true(tasks[0]!.createdAt <= after);
		t.is(tasks[0]?.createdAt, tasks[0]?.updatedAt);
	} finally {
		env.restore();
	}
});
