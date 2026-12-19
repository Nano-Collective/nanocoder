import {execFileSync} from 'child_process';
import {existsSync} from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import {MAX_CHECKPOINT_FILES} from '@/constants';
import type {CaptureResult} from '@/types/checkpoint';
import {formatError} from '@/utils/error-formatter';
import {loadGitignore} from '@/utils/fs/gitignore-loader';
import {isPathInside, realResolvedPrefix} from '@/utils/fs/path-validation';
import {getLogger} from '@/utils/logging';
import {notifyWarning} from '@/utils/message-queue-core';

/**
 * Nanocoder's own runtime state under `.nanocoder/`. Unless a repo gitignores
 * it, git reports all of it as untracked, so every checkpoint snapshotted the
 * earlier checkpoints (0, 2, 6, 14, 30 files...) until the file cap crowded
 * out the user's real changes, and restoring one wrote stale checkpoint and
 * timeline data back over the live store. Plan graphs are runtime state too, so
 * a checkpoint must not resurrect an old graph over the live one. User content
 * under `.nanocoder/` (commands, agents, tools, skills) is still captured.
 */
const NANOCODER_STATE_PATH =
	/^\.nanocoder\/(?:checkpoints\/|timeline\/|timeline\.|plans\/|daemon\.)/;

export function isNanocoderStatePath(file: string): boolean {
	return NANOCODER_STATE_PATH.test(file.replace(/\\/g, '/'));
}

/**
 * `git diff --name-only HEAD` lists files deleted in the working tree, so a
 * deleted path reaches captureFiles and fails with ENOENT. That is ordinary
 * work - delete a file, take a checkpoint - and recording it as a gap would
 * make every later restore of that checkpoint warn about something that is
 * not missing at all.
 */
function isMissingFile(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as NodeJS.ErrnoException).code === 'ENOENT'
	);
}

/**
 * Output cap for the `git` listings in `getModifiedFilesResult`. Node's
 * `execFileSync` defaults to 1 MB, and `git ls-files --others` on ~30,000
 * untracked files is ~1.28 MB, so the default throws ENOBUFS and the whole
 * scan was misread as "git not available". 64 MB covers that listing by a
 * wide margin; anything larger still falls back to the tracked files below
 * instead of an empty checkpoint.
 */
const GIT_OUTPUT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * An `execFileSync` output that outgrew `maxBuffer` throws with code
 * ENOBUFS. That is a listing too large to hold, not a missing git binary,
 * so the caller must not treat it as "git not available".
 */
function isMaxBufferError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as NodeJS.ErrnoException).code === 'ENOBUFS'
	);
}

/** An `execFileSync` call that hit its `timeout` option. */
function isTimeoutError(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as NodeJS.ErrnoException).code === 'ETIMEDOUT'
	);
}

/**
 * A directory outside any git repository makes `git diff` fail with this
 * message. That is the ordinary non-git case, not a broken tool install.
 */
function isNotGitRepositoryError(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const stderr = (error as {stderr?: unknown}).stderr;
	const text = [
		typeof stderr === 'string'
			? stderr
			: Buffer.isBuffer(stderr)
				? stderr.toString('utf-8')
				: '',
		error instanceof Error ? error.message : '',
	].join('\n');
	return /not a git repository/i.test(text);
}

/**
 * Service for capturing and restoring file snapshots for checkpoints
 */
export class FileSnapshotService {
	private readonly workspaceRoot: string;

	constructor(workspaceRoot: string = process.cwd()) {
		this.workspaceRoot = workspaceRoot;
	}

	/**
	 * Is `absolutePath` inside the workspace?
	 *
	 * Snapshot keys are `path.relative(workspaceRoot, file)`, so anything
	 * outside the workspace is keyed `../..` and would escape the checkpoint's
	 * files directory when joined onto it. The same rule guards capture,
	 * restore and delete, which is why it lives here rather than at each of
	 * the three call sites.
	 */
	private isInsideWorkspace(absolutePath: string): boolean {
		const relative = path.relative(this.workspaceRoot, absolutePath);
		return !relative.startsWith('..') && !path.isAbsolute(relative);
	}

	/**
	 * Resolve `filePath` against `baseDir` (defaulting to `this.workspaceRoot`)
	 * and normalize it to the workspace-relative POSIX key used by snapshots
	 * and checkpoint metadata.
	 *
	 * Also handles realpath vs symlink spellings of the workspace root (e.g.
	 * `/private/tmp/...` from `pwd -P` vs `/tmp/...` as `workspaceRoot`) so
	 * paths resolved after a `cd` map to the same key.
	 */
	resolveWorkspaceKey(
		filePath: string,
		baseDir: string = this.workspaceRoot,
	): string {
		const absolutePath = path.resolve(baseDir, filePath); // nosemgrep
		if (this.isInsideWorkspace(absolutePath)) {
			return path
				.relative(this.workspaceRoot, absolutePath)
				.split(path.sep)
				.join('/');
		}

		try {
			const realRoot = realResolvedPrefix(this.workspaceRoot);
			const realTarget = realResolvedPrefix(absolutePath);
			if (isPathInside(realTarget, realRoot)) {
				return path.relative(realRoot, realTarget).split(path.sep).join('/');
			}
		} catch {
			// Symlink loop or unresolvable prefix — fall through to lexical key
			// so captureFiles treats it as outside the workspace.
		}

		return path
			.relative(this.workspaceRoot, absolutePath)
			.split(path.sep)
			.join('/');
	}

	/**
	 * Resolve the nearest existing ancestor and confirm it is really inside the
	 * workspace. A path that is lexically inside the root can still escape it
	 * through a directory symlink; `path.relative` cannot see that, `realpath`
	 * can.
	 */
	private async assertResolvesInsideWorkspace(
		absolutePath: string,
		relativePath: string,
	): Promise<void> {
		let existing = absolutePath;
		while (!existsSync(existing)) {
			const parent = path.dirname(existing);
			if (parent === existing) break;
			existing = parent;
		}

		try {
			const [realRoot, realExisting] = await Promise.all([
				fs.realpath(this.workspaceRoot),
				fs.realpath(existing),
			]);
			const relative = path.relative(realRoot, realExisting);
			if (relative.startsWith('..') || path.isAbsolute(relative)) {
				throw new Error(
					`Refusing to follow a symlink outside the workspace: ${relativePath}`,
				);
			}
		} catch (error) {
			if (error instanceof Error && error.message.includes('symlink outside')) {
				throw error;
			}
			// The workspace (or an ancestor) vanished. The lexical check above
			// already passed; let the write itself report the filesystem error.
		}
	}

	/** A symlink at the target would make `writeFile` write through it. */
	private async assertNotSymlink(
		absolutePath: string,
		relativePath: string,
	): Promise<void> {
		try {
			const stats = await fs.lstat(absolutePath);
			if (stats.isSymbolicLink()) {
				throw new Error(`Refusing to write through symlink: ${relativePath}`);
			}
		} catch (error) {
			if (error instanceof Error && error.message.includes('symlink')) {
				throw error;
			}
			// Missing target is the common case (a created file being restored).
		}
	}

	/**
	 * Capture the contents of specified files.
	 *
	 * Read as bytes, never as text. Snapshots cover whatever git reports as
	 * modified, which includes images, .vsix bundles and any other binary a
	 * repository tracks. Decoding those as UTF-8 replaces every invalid byte
	 * with U+FFFD, and since the checkpoint copy is written from this map the
	 * original bytes would be gone at save time with nothing left to recover.
	 *
	 * Files that cannot be read are reported alongside the ones that could, not
	 * just logged: the caller records them so a later restore can say what it
	 * did not put back. A file that is simply gone is not one of them - see
	 * {@link isMissingFile} - so `skipped` means "existed but would not read".
	 */
	async captureFiles(
		filePaths: string[],
		baseDir: string = this.workspaceRoot,
	): Promise<CaptureResult> {
		const snapshots = new Map<string, Buffer>();
		const skipped: {path: string; reason: string}[] = [];

		for (const filePath of filePaths) {
			// Normalized up front so a skipped file is keyed the same way a
			// captured one is; filesChanged and skippedFiles are read side by side.
			const normalizedPath = this.resolveWorkspaceKey(filePath, baseDir);
			const absolutePath = path.resolve(this.workspaceRoot, normalizedPath); // nosemgrep

			if (!this.isInsideWorkspace(absolutePath)) {
				skipped.push({
					path: normalizedPath,
					reason: 'Outside the workspace',
				});
				notifyWarning(
					`Refusing to capture a file outside the workspace: ${filePath}`,
					true,
					{
						context: {filePath},
					},
				);
				continue;
			}

			try {
				const content = await fs.readFile(absolutePath);
				snapshots.set(normalizedPath, content);
			} catch (error) {
				const reason = formatError(error);

				// A missing file is deliberately not a skip: it lands in
				// filesMissing instead, and restoring means deleting it again.
				// It is also the normal case for a file the turn is about to
				// create, so it goes to the log only; posting it to the chat
				// flashed "Could not capture file" on every new file.
				if (isMissingFile(error)) {
					getLogger().debug('File not present at capture', {
						filePath,
						error: reason,
					});
				} else {
					skipped.push({
						path: normalizedPath,
						reason,
					});
					notifyWarning(`Could not capture file: ${normalizedPath}`, true, {
						context: {
							filePath,
							error: reason,
						},
					});
				}
			}
		}

		return {snapshots, skipped};
	}

	/**
	 * Restore files from snapshots, reporting each path that did not land
	 * instead of only throwing once the loop is over. A bulk rewind needs to
	 * tell the user exactly what it wrote when one file fails part way.
	 */
	async restoreFilesDetailed(
		snapshots: Map<string, Buffer>,
	): Promise<{restored: string[]; failed: string[]; errors: string[]}> {
		const restored: string[] = [];
		const failed: string[] = [];
		const errors: string[] = [];

		for (const [relativePath, snapshot] of snapshots) {
			try {
				const absolutePath = path.resolve(this.workspaceRoot, relativePath); // nosemgrep
				// Snapshot keys are read back from user-writable metadata on disk
				// (checkpoint / timeline index files), so a corrupted or tampered
				// index must not be able to write outside the workspace.
				if (!this.isInsideWorkspace(absolutePath)) {
					throw new Error(
						`Refusing to restore path outside workspace: ${relativePath}`,
					);
				}
				await this.assertResolvesInsideWorkspace(absolutePath, relativePath);
				await this.assertNotSymlink(absolutePath, relativePath);

				const directory = path.dirname(absolutePath);

				await fs.mkdir(directory, {recursive: true});
				await fs.writeFile(absolutePath, snapshot);
				restored.push(relativePath);
			} catch (error) {
				const reason = formatError(error);
				failed.push(relativePath);
				errors.push(`Failed to restore ${relativePath}: ${reason}`);
				notifyWarning('Could not restore file', true, {
					context: {relativePath, error: reason},
				});
			}
		}

		return {restored, failed, errors};
	}

	/**
	 * Restore files from snapshots. Throws after attempting every file, matching
	 * the historical all-or-error contract for checkpoint restores.
	 */
	async restoreFiles(snapshots: Map<string, Buffer>): Promise<void> {
		const {errors} = await this.restoreFilesDetailed(snapshots);
		if (errors.length > 0) {
			throw new Error(`Failed to restore some files:\n${errors.join('\n')}`);
		}
	}

	/**
	 * Delete files that did not exist when the snapshot was taken, so restoring
	 * to that state also undoes file *creation* rather than only file edits.
	 *
	 * A path that is already gone is a success, not an error - the caller wants
	 * the file absent and it is. Only real failures (permissions, a directory
	 * in the way) are collected and thrown together, matching `restoreFiles`.
	 */
	async removeFiles(relativePaths: string[]): Promise<void> {
		const errors: string[] = [];

		for (const relativePath of relativePaths) {
			try {
				const absolutePath = path.resolve(this.workspaceRoot, relativePath); // nosemgrep
				// Same reasoning as restoreFiles, and it matters more here: these
				// paths drive a delete, so a tampered index must not be able to
				// reach outside the workspace.
				if (!this.isInsideWorkspace(absolutePath)) {
					throw new Error(
						`Refusing to remove path outside workspace: ${relativePath}`,
					);
				}
				await this.assertResolvesInsideWorkspace(absolutePath, relativePath);

				await fs.rm(absolutePath, {force: true});
			} catch (error) {
				errors.push(`Failed to remove ${relativePath}: ${formatError(error)}`);
			}
		}

		if (errors.length > 0) {
			throw new Error(`Failed to remove some files:\n${errors.join('\n')}`);
		}
	}

	/**
	 * Get list of modified files in the workspace
	 * Uses git to detect modified files if available, otherwise returns empty array
	 */
	getModifiedFiles(): string[] {
		return this.getModifiedFilesResult().files;
	}

	/**
	 * Same scan as {@link getModifiedFiles}, but reports whether the result was
	 * cut short. Callers that infer a file's *previous* content from the scan
	 * (the action timeline) must not trust a truncated list: a dirty file that
	 * fell outside the cap looks untouched, and its before-image would be taken
	 * from HEAD, discarding the user's uncommitted work on restore.
	 *
	 * `truncatedCount` reports how many the cap dropped rather than only that it
	 * fired, so the number reaches the checkpoint's metadata and, from there, a
	 * later restore. `available` is false when git could not answer at all.
	 *
	 * The untracked listing is the unbounded one, so it gets a raised output
	 * buffer (see `GIT_OUTPUT_MAX_BUFFER`). If even that overflows, only the
	 * untracked list is lost: the tracked changes are still returned with
	 * `truncated` set, rather than the whole scan failing. `truncatedCount`
	 * is 0 in that case - the listing itself overflowed, so the untracked
	 * count is unknown, and callers must treat `truncated`, not the count,
	 * as the incompleteness signal.
	 *
	 * `options.maxBuffer` exists so tests can force the overflow path with a
	 * lowered limit instead of a 64 MB fixture; production callers pass
	 * nothing and get the raised default.
	 */
	getModifiedFilesResult(options?: {
		maxBuffer?: number;
		timeoutMs?: number;
		maxFiles?: number;
		warnOnTruncation?: boolean;
	}): {
		files: string[];
		truncated: boolean;
		truncatedCount: number;
		available: boolean;
		/** Present only when the scan could not answer; lets callers tell a timeout from a non-git directory. */
		failure?: 'timeout' | 'not-a-repository' | 'error';
	} {
		const maxBuffer = options?.maxBuffer ?? GIT_OUTPUT_MAX_BUFFER;
		const maxFiles = options?.maxFiles ?? MAX_CHECKPOINT_FILES;
		const timeout = options?.timeoutMs;
		const execOptions = {
			cwd: this.workspaceRoot,
			encoding: 'utf-8' as const,
			stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
			maxBuffer,
			...(timeout !== undefined ? {timeout} : {}),
		};
		try {
			// This scan runs on every checkpoint and twice per ACP tool call, so
			// the common path - HEAD exists - must cost a single spawn. Rather
			// than probing with `git rev-parse --verify HEAD` first, ask for the
			// diff and let the unborn case fail.
			// git C-quotes paths it considers unusual: non-ASCII bytes come back
			// as `"caf\303\251.txt"`, and even `core.quotePath=false` keeps
			// quoting a name containing `"` or `\`. Those strings are not paths
			// any fs call can open, so such files were silently dropped from
			// every checkpoint. `-z` emits raw, unquoted, NUL-separated paths -
			// the same idiom as the other git readers in this codebase.
			// Match ls-files' workspace-relative paths when launched below the
			// repo root, excluding changes outside this workspace.
			let modifiedOutput = '';
			try {
				modifiedOutput = execFileSync(
					'git',
					['diff', '--name-only', '-z', '--relative', 'HEAD'],
					execOptions,
				);
			} catch (error) {
				// Only an unborn HEAD may fall back to the index. Any other failure
				// (buffer overflow, a broken repo, not a git repository at all) would
				// silently drop unstaged changes there, so it must surface instead.
				// Rethrow the first error for a non-repo: the fallback command can
				// fail for a different reason (git on Windows reports `--cached` as
				// an unknown no-index option), losing the "not a git repository"
				// diagnosis that tells callers to use the workspace scan.
				if (isNotGitRepositoryError(error) || this.getHeadCommit() !== null) {
					throw error;
				}
				// Unborn HEAD: nothing to diff against, but the index can still be
				// full (`git init && git add .`, or `git checkout --orphan`, which
				// starts fully populated), and `git ls-files --others` excludes
				// anything already staged. Diff the index so a staged tree is
				// captured rather than silently skipped.
				modifiedOutput = execFileSync(
					'git',
					['diff', '--name-only', '-z', '--relative', '--cached'],
					execOptions,
				);
			}

			// A generated-output folder can hold tens of thousands of untracked
			// paths while the tracked diff stays tiny, so the untracked listing
			// gets its own failure path: an overflowed listing is not "git
			// missing", and losing it must not lose the tracked changes too.
			let untrackedFiles: string[] = [];
			let untrackedOverflowed = false;
			try {
				const untrackedOutput = execFileSync(
					'git',
					['ls-files', '--others', '--exclude-standard', '-z'],
					execOptions,
				);
				untrackedFiles = untrackedOutput
					? untrackedOutput.split('\0').filter(Boolean)
					: [];
			} catch (error) {
				if (!isMaxBufferError(error)) {
					throw error;
				}

				untrackedOverflowed = true;
				notifyWarning(
					'Untracked file list too large to capture; snapshotting tracked changes only',
					true,
					{
						context: {
							workspaceRoot: this.workspaceRoot,
						},
					},
				);
			}

			const modifiedFiles = modifiedOutput
				? modifiedOutput.split('\0').filter(Boolean)
				: [];

			const allFiles = [...new Set([...modifiedFiles, ...untrackedFiles])];

			// .nanocoderignore only hides files from the model's view; a file the
			// user hid from listings must still be snapshotted, or restoring a
			// checkpoint would silently leave its changes in place.
			const ig = loadGitignore(this.workspaceRoot, {nanocoderIgnore: false});
			const filtered = allFiles.filter(
				file => !ig.ignores(file) && !isNanocoderStatePath(file),
			);

			if (filtered.length > maxFiles) {
				if (options?.warnOnTruncation !== false) {
					notifyWarning(
						'Too many modified files detected, limiting to maximum',
						true,
						{
							context: {
								fileCount: filtered.length,
								maxFiles,
							},
						},
					);
				}
				return {
					files: filtered.slice(0, maxFiles),
					truncated: true,
					truncatedCount: filtered.length - maxFiles,
					available: true,
				};
			}

			return {
				files: filtered,
				truncated: untrackedOverflowed,
				truncatedCount: 0,
				available: true,
			};
		} catch (error) {
			if (isTimeoutError(error)) {
				return {
					files: [],
					truncated: false,
					truncatedCount: 0,
					available: false,
					failure: 'timeout',
				};
			}
			if (isNotGitRepositoryError(error)) {
				return {
					files: [],
					truncated: false,
					truncatedCount: 0,
					available: false,
					failure: 'not-a-repository',
				};
			}
			notifyWarning('Git not available for file tracking', true, {
				context: {
					workspaceRoot: this.workspaceRoot,
				},
			});
			return {
				files: [],
				truncated: false,
				truncatedCount: 0,
				available: false,
				failure: 'error',
			};
		}
	}

	/**
	 * The commit HEAD points at, or null when git is unavailable or HEAD is
	 * unborn. A caller that compares two probes can tell whether a command
	 * moved HEAD (commit, reset, checkout) and so whether HEAD still describes
	 * the state the command started from.
	 */
	getHeadCommit(options?: {timeoutMs?: number}): string | null {
		try {
			const output = execFileSync('git', ['rev-parse', 'HEAD'], {
				cwd: this.workspaceRoot,
				encoding: 'utf-8',
				stdio: ['pipe', 'pipe', 'pipe'],
				...(options?.timeoutMs !== undefined
					? {timeout: options.timeoutMs}
					: {}),
			});
			return output.trim() || null;
		} catch {
			return null;
		}
	}

	/**
	 * Read a tracked file from HEAD using a path relative to the workspace
	 * root, matching the paths returned by getModifiedFilesResult(). Return
	 * null if Git is unavailable or HEAD does not contain the path.
	 *
	 * Raw bytes, like `captureFiles`: the result is written back verbatim on
	 * revert, and decoding it would corrupt a file that is not UTF-8.
	 */
	getHeadContent(relativePath: string): Buffer | null {
		const result = this.getHeadContentResult(relativePath);
		return result.kind === 'content' ? result.content : null;
	}

	/**
	 * Read a tracked file from HEAD and say why it could not be read.
	 *
	 * `absent` is only returned when Git reports the path is not in HEAD; an
	 * unreadable blob or a read that outgrows `maxBuffer` is `too-large` or
	 * `error`. Callers that turn `absent` into "the tool created this file"
	 * must not collapse those into `absent`: a revert would delete a tracked
	 * file the tool only edited.
	 */
	getHeadContentResult(
		relativePath: string,
		options?: {maxBuffer?: number; timeoutMs?: number},
	):
		| {kind: 'content'; content: Buffer}
		| {kind: 'absent'}
		| {kind: 'too-large'}
		| {kind: 'error'} {
		try {
			// The ./ prefix makes Git resolve the path from cwd, not the repo root.
			const content = execFileSync('git', ['show', `HEAD:./${relativePath}`], {
				cwd: this.workspaceRoot,
				stdio: ['pipe', 'pipe', 'pipe'],
				...(options?.maxBuffer !== undefined
					? {maxBuffer: options.maxBuffer}
					: {}),
				...(options?.timeoutMs !== undefined
					? {timeout: options.timeoutMs}
					: {}),
			});
			return {kind: 'content', content};
		} catch (error) {
			if (isMaxBufferError(error)) {
				return {kind: 'too-large'};
			}
			if (isTimeoutError(error)) {
				return {kind: 'error'};
			}
			const stderr = (error as {stderr?: unknown})?.stderr;
			const stderrText =
				typeof stderr === 'string'
					? stderr
					: Buffer.isBuffer(stderr)
						? stderr.toString('utf-8')
						: '';
			const message = [
				stderrText,
				error instanceof Error ? error.message : '',
			].join('\n');
			if (
				/does not exist|not in ['\"]?HEAD|invalid object name|unknown revision|bad revision|ambiguous argument|path .* exists on disk, but not in/i.test(
					message,
				)
			) {
				return {kind: 'absent'};
			}
			return {kind: 'error'};
		}
	}

	/**
	 * Delete a file inside the workspace. Refuses paths that escape the root.
	 */
	async deleteFile(relativePath: string): Promise<void> {
		const absolutePath = path.resolve(this.workspaceRoot, relativePath); // nosemgrep
		if (!this.isInsideWorkspace(absolutePath)) {
			throw new Error(
				`Refusing to delete path outside workspace: ${relativePath}`,
			);
		}
		await this.assertResolvesInsideWorkspace(absolutePath, relativePath);
		if (existsSync(absolutePath)) {
			await fs.unlink(absolutePath);
		}
	}

	/**
	 * Get the size of a file snapshot
	 */
	getSnapshotSize(snapshots: Map<string, Buffer>): number {
		let totalSize = 0;

		for (const snapshot of snapshots.values()) {
			totalSize += snapshot.length;
		}

		return totalSize;
	}

	/**
	 * Validate that all files in the snapshot can be written to their locations
	 */
	async validateRestorePath(
		snapshots: Map<string, Buffer>,
	): Promise<{valid: boolean; errors: string[]}> {
		const errors: string[] = [];

		for (const relativePath of snapshots.keys()) {
			const absolutePath = path.resolve(this.workspaceRoot, relativePath); // nosemgrep
			const directory = path.dirname(absolutePath);

			try {
				let dirWritable = true;
				let directoryExists = false;

				try {
					const dirStats = await fs.stat(directory);
					directoryExists = dirStats.isDirectory();
				} catch {
					const parentDir = path.dirname(directory);
					let parentWritable = true;

					if (parentDir !== directory) {
						try {
							const parentStats = await fs.stat(parentDir);
							const parentMode = parentStats.mode;

							// Check if any write permission bit is set - owner: 0o200, group: 0o020, others: 0o002
							const parentHasWritePermission =
								(parentMode & 0o200) !== 0 ||
								(parentMode & 0o020) !== 0 ||
								(parentMode & 0o002) !== 0;

							if (!parentHasWritePermission) {
								parentWritable = false;
								dirWritable = false;
								errors.push(
									`Cannot create directory "${directory}": parent directory "${parentDir}" is read-only`,
								);
							}
						} catch (_parentStatError) {
							parentWritable = true;
						}
					}

					if (parentWritable) {
						try {
							await fs.mkdir(directory, {recursive: true});

							try {
								const verifyStats = await fs.stat(directory);
								directoryExists = verifyStats.isDirectory();
							} catch {
								dirWritable = false;
								directoryExists = false;
								errors.push(
									`Cannot create directory "${directory}": directory creation failed`,
								);
							}
						} catch (mkdirError) {
							dirWritable = false;
							directoryExists = false;
							errors.push(
								`Cannot create directory "${directory}": ${formatError(mkdirError)}`,
							);
						}
					} else {
						directoryExists = false;
					}
				}

				if (dirWritable && directoryExists) {
					try {
						const dirStats = await fs.stat(directory);
						const mode = dirStats.mode;

						const hasWritePermission =
							(mode & 0o200) !== 0 ||
							(mode & 0o020) !== 0 ||
							(mode & 0o002) !== 0;

						if (!hasWritePermission) {
							dirWritable = false;
							errors.push(
								`Directory "${directory}" is not writable: read-only permissions detected`,
							);
						}
					} catch (statError) {
						dirWritable = false;
						errors.push(
							`Directory "${directory}" is not writable: ${formatError(statError)}`,
						);
					}
				}

				// If directory is not writable or was not successfully created, skip further checks for this file
				if (!dirWritable) {
					continue;
				}

				if (existsSync(absolutePath)) {
					try {
						const fileStats = await fs.stat(absolutePath);
						const mode = fileStats.mode;

						const hasWritePermission =
							(mode & 0o200) !== 0 ||
							(mode & 0o020) !== 0 ||
							(mode & 0o002) !== 0;

						if (!hasWritePermission) {
							errors.push(
								`Cannot write to file "${absolutePath}": read-only permissions detected`,
							);
						}
					} catch (fileError) {
						errors.push(
							`Cannot write to file "${absolutePath}": ${formatError(fileError)}`,
						);
					}
				}
			} catch (error) {
				errors.push(
					`Cannot validate path for ${relativePath}: ${formatError(error)}`,
				);
			}
		}

		return {valid: errors.length === 0, errors};
	}
}
