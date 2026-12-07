import path from 'node:path';
import {isPathInScope, normalizeScopeEntry} from '@/utils/restricted-scope';

function isUsableScopeEntry(entry: string): boolean {
	const normalized = normalizeScopeEntry(entry);
	return (
		entry.trim() !== '' &&
		!path.posix.isAbsolute(normalized) &&
		!path.win32.isAbsolute(normalized) &&
		normalized !== '..' &&
		!normalized.startsWith('-') &&
		!normalized.startsWith('../') &&
		// Scopes are matched literally and passed to workers comma separated.
		!/[*?,]/.test(normalized)
	);
}

export interface TaskDefinition {
	id: string;
	description: string;
	fileScope: string[];
}

const TASK_ID = /^[a-z0-9-]{1,40}$/;

/**
 * Checks a decomposition plan from the model and returns its tasks with
 * normalized scopes. Throws with a message the model can act on.
 */
export function parseTaskPlan(value: unknown): TaskDefinition[] {
	const tasks = (value as {tasks?: unknown} | null)?.tasks;
	if (!Array.isArray(tasks) || tasks.length === 0) {
		throw new Error('The plan must have a non-empty "tasks" array.');
	}
	return tasks.map((raw, index) => {
		const task = raw as Partial<Record<keyof TaskDefinition, unknown>> | null;
		const label = `Task ${index + 1}`;
		if (typeof task?.id !== 'string' || !TASK_ID.test(task.id)) {
			throw new Error(
				`${label}: id must be 1 to 40 lowercase letters, digits or dashes.`,
			);
		}
		if (
			typeof task.description !== 'string' ||
			task.description.trim() === ''
		) {
			throw new Error(`${label} (${task.id}): description must not be empty.`);
		}
		const scope = task.fileScope;
		if (!Array.isArray(scope) || scope.length === 0) {
			throw new Error(
				`${label} (${task.id}): fileScope must list at least one path.`,
			);
		}
		const fileScope = scope.map(entry => {
			if (typeof entry !== 'string' || !isUsableScopeEntry(entry)) {
				throw new Error(
					`${label} (${task.id}): scope entry ${JSON.stringify(entry)} must be a relative file or directory path inside the repository, without globs or commas.`,
				);
			}
			return normalizeScopeEntry(entry);
		});
		return {id: task.id, description: task.description.trim(), fileScope};
	});
}

/**
 * Returns an error message if two tasks share an id or could edit the same
 * file. Case is ignored because the filesystem may ignore it too.
 */
export function validateDisjointScopes(tasks: TaskDefinition[]): string | null {
	const ids = new Set<string>();
	for (const task of tasks) {
		if (ids.has(task.id)) return `Duplicate task id "${task.id}".`;
		ids.add(task.id);
	}

	const fold = (entry: string) => normalizeScopeEntry(entry).toLowerCase();
	for (const [index, first] of tasks.entries()) {
		for (const second of tasks.slice(index + 1)) {
			for (const a of first.fileScope.map(fold)) {
				for (const b of second.fileScope.map(fold)) {
					if (isPathInScope(a, [b]) || isPathInScope(b, [a])) {
						return `Overlap detected between ${first.id} ("${a || '.'}") and ${second.id} ("${b || '.'}").`;
					}
				}
			}
		}
	}
	return null;
}
