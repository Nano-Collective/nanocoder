import * as path from 'node:path';
import {execGitReadOnlyBufferSync} from '@/tools/git/utils';
import type {SkippedFile} from '@/types/checkpoint';
import {formatError} from '@/utils/error-formatter';
import {loadGitignore} from '@/utils/fs/gitignore-loader';

export const GIT_OUTPUT_MAX_BUFFER = 64 * 1024 * 1024;

export function isMaxBufferError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as NodeJS.ErrnoException).code === 'ENOBUFS'
	);
}

/**
 * Nanocoder's own runtime state under `.nanocoder/`. Unless a repo gitignores
 * it, git reports all of it as untracked, so snapshots and clean-tree restores
 * must never overwrite or delete live runtime stores. User content under
 * `.nanocoder/` (commands, agents, tools, skills) is still captured and restored.
 */
const NANOCODER_STATE_PATH =
	/^\.nanocoder\/(?:checkpoints\/|timeline\/|timeline\.|plans\/|daemon\.|ci-watch-state\.json|schedules\.json)/;

export function isNanocoderStatePath(file: string): boolean {
	return NANOCODER_STATE_PATH.test(file.replace(/\\/g, '/'));
}

export interface BaselineRestoreChanges {
	snapshots: Map<string, Buffer>;
	modeOverrides: Map<string, number>;
	removePaths: string[];
	skipped: SkippedFile[];
	gaps: string[];
}

interface BaselineAccumulator {
	snapshots: Map<string, Buffer>;
	modeOverrides: Map<string, number>;
	removals: Set<string>;
	skipped: SkippedFile[];
	gaps: string[];
}

function runReadOnlyGitText(workspaceRoot: string, args: string[]): string {
	return runReadOnlyGitBuffer(workspaceRoot, args).toString('utf-8');
}

function runReadOnlyGitBuffer(workspaceRoot: string, args: string[]): Buffer {
	return execGitReadOnlyBufferSync(args, {
		cwd: workspaceRoot,
		timeoutMs: 30_000,
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	});
}

/**
 * Return the current HEAD commit hash, or null if HEAD is unborn or git is
 * unavailable.
 */
export function getHeadCommitHash(workspaceRoot: string): string | null {
	try {
		const sha = runReadOnlyGitText(workspaceRoot, [
			'rev-parse',
			'--verify',
			'HEAD',
		]).trim();
		return sha.length > 0 ? sha : null;
	} catch {
		return null;
	}
}

function commitExists(workspaceRoot: string, commitHash: string): boolean {
	if (!/^[0-9a-f]{7,64}$/i.test(commitHash)) {
		return false;
	}
	try {
		runReadOnlyGitBuffer(workspaceRoot, [
			'cat-file',
			'-e',
			`${commitHash}^{commit}`,
		]);
		return true;
	} catch {
		return false;
	}
}

function toSafeWorkspacePath(
	workspaceRoot: string,
	rawPath: string,
	isRelativePathSafe: (relativePath: string) => boolean,
): string | null {
	const normalized = path
		.relative(workspaceRoot, path.resolve(workspaceRoot, rawPath)) // nosemgrep
		.split(path.sep)
		.join('/');
	if (!normalized || isNanocoderStatePath(normalized)) {
		return null;
	}
	return isRelativePathSafe(normalized) ? normalized : null;
}

function recordCommitEntry(
	workspaceRoot: string,
	commitHash: string,
	normalized: string,
	oldMode: string,
	newMode: string,
	status: string,
	acc: BaselineAccumulator,
): void {
	if (status.startsWith('A')) {
		if (newMode === '160000') {
			acc.skipped.push({
				path: normalized,
				reason: 'Git submodule entry is not removed automatically',
			});
			return;
		}
		acc.removals.add(normalized);
		return;
	}

	if (oldMode === '000000') {
		acc.skipped.push({
			path: normalized,
			reason: 'No baseline object for this path',
		});
		return;
	}

	if (oldMode === '160000') {
		acc.skipped.push({
			path: normalized,
			reason: 'Git submodule entry is not restored automatically',
		});
		return;
	}

	if (oldMode === '120000') {
		acc.skipped.push({
			path: normalized,
			reason: 'Symbolic link is not restored automatically',
		});
		return;
	}

	// `--filters` resolves relative paths with `./` against cwd, honoring LFS
	// and `.gitattributes` smudge/eol filters while `core.autocrlf=false` keeps
	// LF files from being rewritten to CRLF on Windows.
	try {
		const content = runReadOnlyGitBuffer(workspaceRoot, [
			'-c',
			'core.autocrlf=false',
			'cat-file',
			'--filters',
			`${commitHash}:./${normalized}`,
		]);
		acc.snapshots.set(normalized, content);
		if (oldMode === '100755') {
			acc.modeOverrides.set(normalized, 0o755);
		} else if (oldMode === '100644' && newMode !== oldMode) {
			acc.modeOverrides.set(normalized, 0o644);
		}
	} catch (error) {
		acc.skipped.push({
			path: normalized,
			reason: formatError(error),
		});
	}
}

function collectCommitDiff(
	workspaceRoot: string,
	commitHash: string,
	excludedPaths: ReadonlySet<string>,
	isRelativePathSafe: (relativePath: string) => boolean,
	acc: BaselineAccumulator,
): boolean {
	let rawDiffOutput = '';
	try {
		rawDiffOutput = runReadOnlyGitText(workspaceRoot, [
			'diff',
			'--relative',
			'--no-renames',
			'--raw',
			'-z',
			commitHash,
		]);
	} catch (error) {
		acc.gaps.push(
			`Could not inspect workspace changes against baseline commit ${commitHash.slice(0, 7)}: ${formatError(error)}`,
		);
		return false;
	}

	const tokens = rawDiffOutput.split('\0');
	for (let i = 0; i < tokens.length; ) {
		const meta = tokens[i++];
		if (!meta) {
			continue;
		}
		const rawPath = tokens[i++];
		if (!meta.startsWith(':') || rawPath === undefined) {
			break;
		}

		const normalized = toSafeWorkspacePath(
			workspaceRoot,
			rawPath,
			isRelativePathSafe,
		);
		if (!normalized || excludedPaths.has(normalized)) {
			continue;
		}

		const [oldMode = '', newMode = '', _oldSha, _newSha, status = ''] = meta
			.slice(1)
			.split(' ');
		recordCommitEntry(
			workspaceRoot,
			commitHash,
			normalized,
			oldMode,
			newMode,
			status,
			acc,
		);
	}

	return true;
}

function collectPostCheckpointFiles(
	workspaceRoot: string,
	commitHash: string | null,
	excludedPaths: ReadonlySet<string>,
	isRelativePathSafe: (relativePath: string) => boolean,
	acc: BaselineAccumulator,
): void {
	const ig = loadGitignore(workspaceRoot, {nanocoderIgnore: false});
	const lsArgs =
		commitHash === null
			? ['ls-files', '--cached', '--others', '--exclude-standard', '-z']
			: ['ls-files', '--others', '--exclude-standard', '-z'];

	try {
		const lsOutput = runReadOnlyGitText(workspaceRoot, lsArgs);
		const paths = lsOutput ? lsOutput.split('\0').filter(Boolean) : [];
		for (const rawPath of paths) {
			const normalized = toSafeWorkspacePath(
				workspaceRoot,
				rawPath,
				isRelativePathSafe,
			);
			if (!normalized || excludedPaths.has(normalized)) {
				continue;
			}
			// Only untracked files are subject to ignore rules; `ls-files --cached`
			// paths in unborn mode are already tracked.
			if (commitHash !== null && ig.ignores(normalized)) {
				continue;
			}
			if (rawPath.endsWith('/')) {
				acc.skipped.push({
					path: normalized,
					reason: 'Nested git repository is not removed automatically',
				});
				continue;
			}
			acc.removals.add(normalized);
		}
	} catch (error) {
		if (isMaxBufferError(error)) {
			acc.gaps.push(
				'Untracked file listing exceeded buffer limit, so some newly created files may not have been removed.',
			);
		} else {
			acc.gaps.push(
				`Could not list newly created files: ${formatError(error)}`,
			);
		}
	}
}

/**
 * Collect changes made since a baseline checkpoint commit (or since capture in
 * a git-unborn workspace) for paths not already covered by the checkpoint's
 * own snapshots/missing/skipped records.
 */
export function collectBaselineRestoreChanges(params: {
	workspaceRoot: string;
	commitHash: string | null;
	excludedPaths: ReadonlySet<string>;
	isRelativePathSafe: (relativePath: string) => boolean;
}): BaselineRestoreChanges {
	const {workspaceRoot, commitHash, excludedPaths, isRelativePathSafe} = params;
	const acc: BaselineAccumulator = {
		snapshots: new Map(),
		modeOverrides: new Map(),
		removals: new Set(),
		skipped: [],
		gaps: [],
	};

	if (commitHash !== null) {
		if (!commitExists(workspaceRoot, commitHash)) {
			const shortHash = /^[0-9a-f]{7,64}$/i.test(commitHash)
				? commitHash.slice(0, 7)
				: 'recorded';
			acc.gaps.push(
				`Baseline commit ${shortHash} could not be found in git, so clean tracked files and newly created files could not be verified or restored.`,
			);
			return {
				snapshots: acc.snapshots,
				modeOverrides: acc.modeOverrides,
				removePaths: [],
				skipped: acc.skipped,
				gaps: acc.gaps,
			};
		}

		const inspected = collectCommitDiff(
			workspaceRoot,
			commitHash,
			excludedPaths,
			isRelativePathSafe,
			acc,
		);
		if (!inspected) {
			return {
				snapshots: acc.snapshots,
				modeOverrides: acc.modeOverrides,
				removePaths: [],
				skipped: acc.skipped,
				gaps: acc.gaps,
			};
		}
	}

	collectPostCheckpointFiles(
		workspaceRoot,
		commitHash,
		excludedPaths,
		isRelativePathSafe,
		acc,
	);

	return {
		snapshots: acc.snapshots,
		modeOverrides: acc.modeOverrides,
		removePaths: [...acc.removals],
		skipped: acc.skipped,
		gaps: acc.gaps,
	};
}
