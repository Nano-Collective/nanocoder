import {execFileSync} from 'child_process';
import {existsSync, lstatSync, realpathSync} from 'fs';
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

function isNanocoderStatePath(file: string): boolean {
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

/**
 * Why git could not answer. A missing binary is an environment problem the
 * user should hear about; a workspace that is simply not a repository is an
 * ordinary state, and the two used to collapse into one misleading line.
 */
export type GitFailure = 'missing-binary' | 'not-a-repository' | 'unknown';

/**
 * The scan runs on every checkpoint and twice per ACP tool call, so a
 * workspace-wide problem was reprinted after every tool call and drowned the
 * transcript. One line per workspace and cause is enough: nothing changes
 * until the user installs git or moves into a repository, and the scan itself
 * keeps returning `available: false` so callers still behave correctly.
 */
const announcedGitFailures = new Map<string, Set<GitFailure>>();

/**
 * Classify an `execFileSync` failure. `ENOENT` is the binary missing; git's
 * own `not a git repository` refusal is the ordinary non-repo case. Anything
 * else keeps the old generic message rather than guessing.
 */
export function classifyGitFailure(error: unknown): GitFailure {
	if (typeof error !== 'object' || error === null) {
		return 'unknown';
	}
	if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
		return 'missing-binary';
	}
	const stderr = String((error as {stderr?: unknown}).stderr ?? '');
	const message = error instanceof Error ? error.message : '';
	return /not a git repository/i.test(`${message}\n${stderr}`)
		? 'not-a-repository'
		: 'unknown';
}

/**
 * Git's own wording differs per subcommand: `git diff` outside a repository
 * answers "Not a git repository. Use --no-index", while `git diff --cached`
 * prints the usage block and never names the cause. Text matching alone is
 * therefore not reliable, so the ambiguous case asks git directly instead of
 * guessing from an exit code.
 */
export function isGitWorkTree(workspaceRoot: string): boolean {
	try {
		execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
			cwd: workspaceRoot,
			encoding: 'utf-8',
			stdio: ['pipe', 'pipe', 'pipe'],
		});
		return true;
	} catch {
		return false;
	}
}

/**
 * Should this workspace hear about this cause? Records the answer, so the
 * caller announces on the first occurrence only.
 */
export function shouldAnnounceGitFailure(
	workspaceRoot: string,
	failure: GitFailure,
): boolean {
	const announced =
		announcedGitFailures.get(workspaceRoot) ?? new Set<GitFailure>();
	if (announced.has(failure)) {
		return false;
	}
	announced.add(failure);
	announcedGitFailures.set(workspaceRoot, announced);
	return true;
}

/** Test helper: forget which failures each workspace already announced. */
export function resetGitFailureAnnouncements(): void {
	announcedGitFailures.clear();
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
	 * The key a tool really writes when it is given `relativePath`: the path
	 * itself, or the file a symlink there leads to. Null for a link that does not
	 * lead to a file inside the workspace.
	 */
	followSymlink(relativePath: string): string | null {
		const absolutePath = path.resolve(this.workspaceRoot, relativePath); // nosemgrep
		try {
			if (!lstatSync(absolutePath).isSymbolicLink()) return relativePath;
		} catch {
			return relativePath; // Nothing there yet.
		}
		try {
			const real = realpathSync(absolutePath);
			if (!lstatSync(real).isFile()) return null;
			const key = this.resolveWorkspaceKey(real);
			return this.isInsideWorkspace(path.resolve(this.workspaceRoot, key)) // nosemgrep
				? key
				: null;
		} catch {
			return null;
		}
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
		const executable: string[] = [];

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
				// Never read through a symlink: its target is a different file, and a
				// restore refuses to write through a link. A dangling one would also
				// read as "missing", which a restore turns into a delete.
				const stats = await fs.lstat(absolutePath);
				if (stats.isSymbolicLink()) {
					skipped.push({path: normalizedPath, reason: 'Symbolic link'});
					getLogger().debug('Symlink not captured', {filePath});
					continue;
				}
				const content = await fs.readFile(absolutePath);
				snapshots.set(normalizedPath, content);
				if ((stats.mode & 0o111) !== 0) executable.push(normalizedPath);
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

		return {snapshots, skipped, executable};
	}

	/**
	 * Restore files from snapshots, reporting each path that did not land
	 * instead of only throwing once the loop is over. A bulk rewind needs to
	 * tell the user exactly what it wrote when one file fails part way.
	 *
	 * `executable` lists the paths that had their executable bit set. It only
	 * matters for a file that has to be recreated; an existing one keeps its mode.
	 */
	async restoreFilesDetailed(
		snapshots: Map<string, Buffer>,
		executable: readonly string[] = [],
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
				await fs.writeFile(absolutePath, snapshot, {
					mode: executable.includes(relativePath) ? 0o777 : 0o666,
				});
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
	async restoreFiles(
		snapshots: Map<string, Buffer>,
		executable?: readonly string[],
	): Promise<void> {
		const {errors} = await this.restoreFilesDetailed(snapshots, executable);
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
	getModifiedFilesResult(options?: {maxBuffer?: number}): {
		files: string[];
		truncated: boolean;
		truncatedCount: number;
		available: boolean;
	} {
		const maxBuffer = options?.maxBuffer ?? GIT_OUTPUT_MAX_BUFFER;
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
					{
						cwd: this.workspaceRoot,
						encoding: 'utf-8',
						stdio: ['pipe', 'pipe', 'pipe'],
						maxBuffer,
					},
				);
			} catch (error) {
				// Only an unborn HEAD may fall back to the index. Any other failure
				// (buffer overflow, a broken repo) would silently drop unstaged
				// changes there, so it must surface instead.
				if (this.getHeadCommit() !== null) throw error;
				// Unborn HEAD: nothing to diff against, but the index can still be
				// full (`git init && git add .`, or `git checkout --orphan`, which
				// starts fully populated), and `git ls-files --others` excludes
				// anything already staged. Diff the index so a staged tree is
				// captured rather than silently skipped.
				modifiedOutput = execFileSync(
					'git',
					['diff', '--name-only', '-z', '--relative', '--cached'],
					{
						cwd: this.workspaceRoot,
						encoding: 'utf-8',
						stdio: ['pipe', 'pipe', 'pipe'],
						maxBuffer,
					},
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
					{
						cwd: this.workspaceRoot,
						encoding: 'utf-8',
						stdio: ['pipe', 'pipe', 'pipe'],
						maxBuffer,
					},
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

			if (filtered.length > MAX_CHECKPOINT_FILES) {
				notifyWarning(
					'Too many modified files detected, limiting to maximum',
					true,
					{
						context: {
							fileCount: filtered.length,
							maxFiles: MAX_CHECKPOINT_FILES,
						},
					},
				);
				return {
					files: filtered.slice(0, MAX_CHECKPOINT_FILES),
					truncated: true,
					truncatedCount: filtered.length - MAX_CHECKPOINT_FILES,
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
			let failure = classifyGitFailure(error);
			if (failure === 'unknown' && !isGitWorkTree(this.workspaceRoot)) {
				failure = 'not-a-repository';
			}
			if (shouldAnnounceGitFailure(this.workspaceRoot, failure)) {
				const message =
					failure === 'missing-binary'
						? 'Git is not installed, so checkpoint file tracking is off'
						: failure === 'not-a-repository'
							? 'This workspace is not a git repository, so checkpoint file tracking is off'
							: 'Git not available for file tracking';
				notifyWarning(message, true, {
					context: {
						workspaceRoot: this.workspaceRoot,
						reason: failure,
					},
				});
			}
			return {
				files: [],
				truncated: false,
				truncatedCount: 0,
				available: false,
			};
		}
	}

	/**
	 * The commit HEAD points at, or null when git is unavailable or HEAD is
	 * unborn. A caller that compares two probes can tell whether a command
	 * moved HEAD (commit, reset, checkout) and so whether HEAD still describes
	 * the state the command started from.
	 */
	getHeadCommit(): string | null {
		try {
			const output = execFileSync('git', ['rev-parse', 'HEAD'], {
				cwd: this.workspaceRoot,
				encoding: 'utf-8',
				stdio: ['pipe', 'pipe', 'pipe'],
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
		try {
			// The ./ prefix makes Git resolve the path from cwd, not the repo root.
			return execFileSync('git', ['show', `HEAD:./${relativePath}`], {
				cwd: this.workspaceRoot,
				stdio: ['pipe', 'pipe', 'pipe'],
			});
		} catch {
			return null;
		}
	}

	/** Whether HEAD records the file as executable. */
	isExecutableInHead(relativePath: string): boolean {
		try {
			const entry = execFileSync(
				'git',
				['--literal-pathspecs', 'ls-tree', 'HEAD', '--', relativePath],
				{
					cwd: this.workspaceRoot,
					encoding: 'utf-8',
					stdio: ['pipe', 'pipe', 'pipe'],
				},
			);
			return entry.startsWith('100755');
		} catch {
			return false;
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
					if (!directoryExists) {
						dirWritable = false;
						errors.push(
							`Cannot restore "${relativePath}": "${directory}" is not a directory`,
						);
					}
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
						if (fileStats.isDirectory()) {
							errors.push(
								`Cannot restore "${relativePath}": a directory is in its place`,
							);
							continue;
						}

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
