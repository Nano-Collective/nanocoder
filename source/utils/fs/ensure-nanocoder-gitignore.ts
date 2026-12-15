import {execFile} from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {promisify} from 'node:util';
import {notifyWarning} from '@/utils/message-queue-core';

const RUNTIME_ENTRIES = [
	'/checkpoints/',
	'/plans/',
	'/timeline/',
	'/daemon.*',
	// The daemon's CI watcher state, plus its atomic-write temp siblings.
	'/ci-watch-state.json*',
];

const SELF_ENTRY = '/.gitignore';

const execFileAsync = promisify(execFile);

const pending = new Map<string, Promise<void>>();

async function isTrackedByGit(
	workspaceRoot: string,
	filePath: string,
): Promise<boolean> {
	try {
		await execFileAsync('git', ['ls-files', '--error-unmatch', filePath], {
			cwd: workspaceRoot,
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * The file hides itself so that opening the app leaves `git status` clean. One
 * the user wrote to, or committed, stays visible to Git.
 */
async function shouldIgnoreItself(
	workspaceRoot: string,
	gitignorePath: string,
	lines: string[],
): Promise<boolean> {
	const isGenerated = lines.every(
		line => line === '' || RUNTIME_ENTRIES.includes(line),
	);
	return isGenerated && !(await isTrackedByGit(workspaceRoot, gitignorePath));
}

async function updateGitignore(workspaceRoot: string): Promise<void> {
	const nanocoderDir = path.join(workspaceRoot, '.nanocoder');
	const gitignorePath = path.join(nanocoderDir, '.gitignore');

	await fs.mkdir(nanocoderDir, {recursive: true});

	let content = '';

	try {
		content = await fs.readFile(gitignorePath, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw error;
		}
	}

	const existingLines = content.split(/\r?\n/).map(line => line.trim());

	const missingEntries = RUNTIME_ENTRIES.filter(entry => {
		const lastRelevantRule = existingLines
			.filter(line => line === entry || line === `!${entry}`)
			.at(-1);

		return lastRelevantRule !== entry;
	});

	if (await shouldIgnoreItself(workspaceRoot, gitignorePath, existingLines)) {
		missingEntries.unshift(SELF_ENTRY);
	}

	if (missingEntries.length === 0) {
		return;
	}

	const separator = content.length > 0 && !content.endsWith('\n') ? '\n' : '';

	await fs.appendFile(
		gitignorePath,
		separator + missingEntries.join('\n') + '\n',
	);
}

export async function ensureNanocoderGitignore(
	workspaceRoot: string,
): Promise<void> {
	try {
		const key = path.resolve(workspaceRoot);

		const previous = pending.get(key) ?? Promise.resolve();

		const current = previous
			.catch(() => undefined)
			.then(() => updateGitignore(key));

		pending.set(key, current);

		void current
			.finally(() => {
				if (pending.get(key) === current) {
					pending.delete(key);
				}
			})
			.catch(() => undefined);

		await current;
	} catch (error) {
		notifyWarning(
			`Could not update .nanocoder/.gitignore. Runtime files may be staged by Git: ${String(error)}`,
		);
	}
}
