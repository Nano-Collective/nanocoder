import {existsSync} from 'node:fs';
import {dirname, isAbsolute, relative, resolve} from 'node:path';

import {getAppConfig} from '@/config/index';
import {getToolFileArg} from '@/services/lifecycle-hooks';
import {getProjectRoot, getSafeSessionCwd} from '@/services/session-cwd';
import {stripThinkTags} from '@/tool-calling/index';
import {COMMIT_SYSTEM_PROMPT} from '@/tools/git/commit-prompt';
import {execGit, truncateDiff} from '@/tools/git/utils';
import type {LLMClient, Message} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {notifyInfo, notifyWarning} from '@/utils/message-queue-core';

/** Tools whose successful run leaves a file edit worth committing. */
const AUTO_COMMIT_TOOLS: ReadonlySet<string> = new Set([
	'write_file',
	'string_replace',
	'diff_edit',
	'edit_notebook',
]);

/** Lines of diff handed to the model. One file's edit rarely needs more. */
const MAX_DIFF_LINES = 300;

/** Budget for the commit-message round trip before the fallback is used. */
const MESSAGE_TIMEOUT_MS = 30_000;

/**
 * Repository states where committing would land in the middle of the user's
 * own operation (resolving a merge, stepping through a rebase), so the edit is
 * left uncommitted instead.
 */
const IN_PROGRESS_MARKERS = [
	'MERGE_HEAD',
	'CHERRY_PICK_HEAD',
	'REVERT_HEAD',
	'rebase-merge',
	'rebase-apply',
];

/** Avoid repeating the same detached-HEAD warning for every edited file. */
const warnedDetachedHeadRoots = new Set<string>();

let activeClient: LLMClient | null = null;

/**
 * Point auto-commit at the client used for commit messages. Kept in sync with
 * the session's client, so a /model or /provider switch is picked up. A caller
 * whose session has a client of its own (ACP) passes it to maybeAutoCommit
 * instead.
 */
export function setAutoCommitClient(client: LLMClient | null): void {
	activeClient = client;
}

/**
 * Every auto-commit runs through this chain. Parallel tool calls finish at
 * the same moment, and two `git add` / `git commit` runs racing each other
 * fail on `.git/index.lock`.
 */
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
	const run = queue.then(task, task);
	queue = run.catch(() => {});
	return run;
}

/**
 * Commit the file a successful edit tool just changed, when
 * `nanocoder.autoCommit` is on.
 *
 * Only that file is committed (`git commit -- <path>` has `--only`
 * semantics), so changes in other files are never swept into an agent commit
 * (note that prior uncommitted changes in the same file will be included in
 * that file's commit). Never throws: a failure is logged and the edit stays in
 * the working tree un-staged, exactly as if auto-commit were off.
 *
 * Returns a one-line note for the tool result, so the model knows a commit
 * happened, or null when nothing was committed.
 *
 * `client` writes the commit message when given; otherwise the one set by
 * setAutoCommitClient does.
 */
export async function maybeAutoCommit(
	toolName: string,
	toolArgs: Record<string, unknown>,
	client?: LLMClient,
): Promise<string | null> {
	if (!getAppConfig().autoCommit || !AUTO_COMMIT_TOOLS.has(toolName)) {
		return null;
	}
	const filePath = getToolFileArg(toolArgs);
	if (!filePath) return null;

	// Resolved the same way the file tools resolve it.
	const absPath = resolve(getSafeSessionCwd(), filePath);

	try {
		return await enqueue(() => commitFile(absPath, client));
	} catch (error) {
		notifyWarning(`Auto-commit skipped: ${formatError(error)}`);
		return null;
	}
}

async function commitFile(
	absPath: string,
	client: LLMClient | undefined,
): Promise<string | null> {
	// Asking git from the file's own directory finds the repository the file
	// is actually in, which is not always the one the session started in.
	let root: string;
	try {
		root = await execGit([
			'-C',
			dirname(absPath),
			'rev-parse',
			'--show-toplevel',
		]);
	} catch {
		return null; // Not a git repository: nothing to commit into.
	}

	// A sandboxed command can create a repository in a subfolder, with hooks and
	// filters that a commit there would run outside the jail. Only the project's
	// own `.git` is write-protected in the jail, so commit nowhere else.
	if (getAppConfig().sandbox && root !== (await projectRepositoryRoot())) {
		notifyWarning(
			`Auto-commit skipped for ${absPath}: with the sandbox on, only the project's own repository is committed to.`,
		);
		return null;
	}

	// --literal-pathspecs: `--` only ends option parsing, so without it a file
	// named `[ab].txt` is a glob that also matches `a.txt` and `b.txt`, and
	// `git commit -- <path>` would sweep the user's edits to those in too.
	const git = (...args: string[]) =>
		execGit(['--literal-pathspecs', '-C', root, ...args]);
	// Forward slashes: git pathspecs use them on every platform.
	const pathspec = relative(root, absPath).split('\\').join('/');
	// Outside the repository: a `../` escape, or on Windows another drive,
	// where relative() gives back an absolute path.
	if (
		!pathspec ||
		pathspec === '..' ||
		pathspec.startsWith('../') ||
		isAbsolute(pathspec)
	) {
		return null;
	}

	if (await isOperationInProgress(git, root)) {
		notifyWarning(
			`Auto-commit skipped for ${pathspec}: a merge, rebase, cherry-pick or revert is in progress.`,
		);
		return null;
	}
	if (await isDetachedHead(git)) {
		if (!warnedDetachedHeadRoots.has(root)) {
			warnedDetachedHeadRoots.add(root);
			notifyWarning(
				`Auto-commit skipped for ${pathspec}: HEAD is detached or could not be verified. Check out a branch to keep agent commits reachable.`,
			);
		}
		return null;
	}

	if (await isIgnored(git, pathspec)) return null;

	let priorIndexEntry: {mode: string; sha: string} | null = null;
	try {
		const lsOutput = (await git('ls-files', '-s', '--', pathspec)).trim();
		if (lsOutput) {
			const [mode, sha] = lsOutput.split(/\s+/);
			if (mode && sha) {
				priorIndexEntry = {mode, sha};
			}
		}
	} catch {
		// Untracked or error
	}

	const restoreIndex = async () => {
		try {
			if (priorIndexEntry) {
				await git(
					'update-index',
					'--cacheinfo',
					priorIndexEntry.mode,
					priorIndexEntry.sha,
					pathspec,
				);
			} else {
				await git('reset', '-q', '--', pathspec);
			}
		} catch (error) {
			notifyWarning(
				`Failed to restore git index for ${pathspec}: ${formatError(error)}`,
			);
		}
	};

	await git('add', '--', pathspec);
	try {
		const diff = await git(
			'diff',
			'--cached',
			'--no-ext-diff',
			'--no-color',
			'--',
			pathspec,
		);
		// The edit left the file as it already was in HEAD.
		if (!diff.trim()) {
			await restoreIndex();
			return null;
		}

		const message = await generateMessage(diff, pathspec, client);
		const output = await git(
			'commit',
			'-m',
			message,
			'-m',
			'Nanocoder-Auto-Commit: true',
			'--',
			pathspec,
		);

		const hash = output.match(/\[[^\]]*?([a-f0-9]{7,})\]/)?.[1] ?? '';
		const subject = message.split('\n')[0];
		notifyInfo(
			`Auto-committed ${pathspec}${hash ? ` (${hash})` : ''}: ${subject}`,
		);
		return formatCommitNote(hash, subject);
	} catch (error) {
		await restoreIndex();
		throw error;
	}
}

async function projectRepositoryRoot(): Promise<string | null> {
	try {
		return await execGit([
			'-C',
			getProjectRoot(),
			'rev-parse',
			'--show-toplevel',
		]);
	} catch {
		return null;
	}
}

/** Longest subject the model-visible note carries (git's own convention). */
const MAX_NOTE_SUBJECT_CHARS = 72;

/**
 * The note appended to the tool result. It is added after the result has been
 * capped, and the subject is model-written, so its length is bounded here.
 */
export function formatCommitNote(hash: string, subject: string): string {
	const shortSubject =
		subject.length > MAX_NOTE_SUBJECT_CHARS
			? `${subject.slice(0, MAX_NOTE_SUBJECT_CHARS - 1)}…`
			: subject;
	return `[auto-commit] ${hash ? `${hash} ` : ''}${shortSubject}`;
}

async function isOperationInProgress(
	git: (...args: string[]) => Promise<string>,
	root: string,
): Promise<boolean> {
	for (const marker of IN_PROGRESS_MARKERS) {
		try {
			// --git-path answers relative to the -C directory, and follows the
			// indirection a worktree's `.git` file adds.
			const markerPath = await git('rev-parse', '--git-path', marker);
			if (existsSync(resolve(root, markerPath))) return true;
		} catch {
			// Unable to ask: fall through to the next marker.
		}
	}
	return false;
}

async function isDetachedHead(
	git: (...args: string[]) => Promise<string>,
): Promise<boolean> {
	try {
		await git('symbolic-ref', '--quiet', 'HEAD');
		return false;
	} catch {
		// A detached HEAD makes a new commit reachable only from HEAD, so skip
		// rather than risk leaving an agent-authored commit behind at checkout.
		return true;
	}
}

async function isIgnored(
	git: (...args: string[]) => Promise<string>,
	pathspec: string,
): Promise<boolean> {
	try {
		// Exits 0 when ignored, 1 (a rejection here) when not.
		await git('check-ignore', '-q', '--', pathspec);
		return true;
	} catch {
		return false;
	}
}

/**
 * Ask the session's model for a Conventional Commit message, falling back to
 * a plain one so a missing, slow or unhelpful model never loses the commit.
 */
async function generateMessage(
	diff: string,
	pathspec: string,
	sessionClient: LLMClient | undefined,
): Promise<string> {
	const fallback = `chore: update ${pathspec}`;
	const client = sessionClient ?? activeClient;
	if (!client) return fallback;

	const messages: Message[] = [
		{role: 'system', content: COMMIT_SYSTEM_PROMPT},
		{role: 'user', content: truncateDiff(diff, MAX_DIFF_LINES).content},
	];

	try {
		const response = await client.chat(
			messages,
			{},
			{},
			AbortSignal.timeout(MESSAGE_TIMEOUT_MS),
		);
		return cleanMessage(response?.choices?.[0]?.message?.content) || fallback;
	} catch (error) {
		notifyWarning(
			`Auto-commit message generation failed (${formatError(error)}); using "${fallback}".`,
		);
		return fallback;
	}
}

/** Strip the code fence a model sometimes wraps the message in despite the prompt. */
export function cleanMessage(raw: string | undefined): string {
	if (!raw) return '';
	return stripThinkTags(raw)
		.trim()
		.replace(/^```[\w-]*\s*\n?/, '')
		.replace(/\n?```$/, '')
		.trim();
}
