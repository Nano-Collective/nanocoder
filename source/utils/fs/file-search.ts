import {spawn} from 'node:child_process';
import {type Dirent, existsSync, realpathSync} from 'node:fs';
import {lstat, readdir} from 'node:fs/promises';
import path from 'node:path';
import ignore from 'ignore';

import {BINARY_FILE_EXTENSIONS} from '@/constants';
import {
	addNestedGitignore,
	DEFAULT_IGNORE_DIRS,
	findNanocoderIgnoreFile,
	loadGitignore,
	loadNanocoderIgnore,
} from '@/utils/fs/gitignore-loader';
import {globMatches, MAX_GLOB_PATTERN_LENGTH} from '@/utils/fs/glob-match';
import {resolveRipgrepPath} from '@/utils/fs/ripgrep-path';
import {getLogger} from '@/utils/logging';

const MAX_CONTEXT_CONTENT_LENGTH = 1500;
const MAX_MATCH_CONTENT_LENGTH = 300;
const DEFAULT_SEARCH_TIMEOUT_MS = 30_000;
const MAX_RAW_FILES_SCANNED = 50_000;

// rg --files --null terminates each path with NUL, so a filename that contains a
// newline stays one record instead of being read as two paths.
const RECORD_SEPARATOR = '\0';

/**
 * Normalize a caller-supplied `maxResults` limit (number or numeric string)
 * to an integer in `[1, maxLimit]`, falling back to `defaultLimit` for
 * missing, non-positive, non-numeric, or non-finite values.
 */
export function normalizeMaxResults(
	raw: unknown,
	defaultLimit: number,
	maxLimit: number,
): number {
	const parsed =
		typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
	if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0) {
		return defaultLimit;
	}
	return Math.max(1, Math.min(Math.floor(parsed), maxLimit));
}

export class SearchTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(
			`Search timed out after ${Math.round(
				timeoutMs / 1000,
			)} seconds. Try a more specific query or narrower path.`,
		);
		this.name = 'SearchTimeoutError';
	}
}

export interface ProjectEntry {
	absolutePath: string;
	relativePath: string;
	isDirectory: boolean;
}

export interface SearchMatch {
	file: string;
	line: number;
	content: string;
}

function normalizePathForMatch(filePath: string): string {
	return filePath.replace(/\\/g, '/');
}

// Project entries are relative paths without a "./" prefix, so a pattern that
// carries one ("./src/**/*.ts") would never match. Strip it before matching.
function stripRelativePrefix(pattern: string): string {
	let stripped = pattern;
	while (stripped.startsWith('./')) {
		stripped = stripped.slice(2);
	}
	// A bare "./" strips to nothing, and an empty pattern tokenizes to zero
	// tokens, which the token cache's size calculation rejects. Keep the
	// original so it simply matches nothing, as it did before.
	return stripped === '' ? pattern : stripped;
}

export function matchesGlob(
	filePath: string,
	pattern: string,
	matchBasename = false,
): boolean {
	if (pattern.length > MAX_GLOB_PATTERN_LENGTH) {
		throw new Error(
			`Glob pattern is too long (${pattern.length} chars, max ${MAX_GLOB_PATTERN_LENGTH}).`,
		);
	}
	const normalizedPath = normalizePathForMatch(filePath);
	const target = matchBasename
		? path.posix.basename(normalizedPath)
		: normalizedPath;
	return globMatches(
		target,
		stripRelativePrefix(normalizePathForMatch(pattern)),
	);
}

function directoryExclusionRules(
	cwd: string,
	directories: readonly string[],
): string[] {
	return directories.map(directory => {
		const relative = normalizePathForMatch(path.relative(cwd, directory));
		const escaped = relative.replace(/[\\*?{}[\]]/g, '\\$&');
		return `/${escaped}/`;
	});
}

/** Prune separately searched roots before they consume result or traversal budgets. */
function excludeDirectories(
	cwd: string,
	directories: readonly string[],
	projectIgnore: ReturnType<typeof loadGitignore>,
): string[] {
	const rules = directoryExclusionRules(cwd, directories);
	projectIgnore.add(rules);
	return rules.flatMap(rule => ['-g', `!${rule.slice(0, -1)}`]);
}

function defaultIgnoreGlobs(
	projectIgnore: ReturnType<typeof loadGitignore>,
): string[] {
	const globs: string[] = [];
	for (const dir of DEFAULT_IGNORE_DIRS) {
		if (projectIgnore.ignores(dir)) {
			globs.push('-g', `!${dir}`);
		}
	}
	return globs;
}

/**
 * Hands .nanocoderignore to rg so it prunes during traversal.
 *
 * The JS-side `projectIgnore.ignores()` filter downstream would drop these
 * paths anyway, but only after rg had walked them and after they had already
 * spent budget against `maxRawFilesScanned` - a large ignored fixtures
 * directory could crowd real files out of the results entirely.
 *
 * rg applies `--ignore-file` rules after .gitignore and after `.ignore`, which
 * is the layering {@link loadGitignore} documents. Omitted when the file does
 * not exist: rg warns on a missing path, and every search would carry it.
 */
function nanocoderIgnoreFileArgs(cwd: string): string[] {
	const ignoreFile = findNanocoderIgnoreFile(cwd);
	return ignoreFile ? ['--ignore-file', ignoreFile] : [];
}

interface SearchIgnore {
	/** Directory the rules in `ig` are relative to: the project root. */
	root: string;
	/** Every layer, with .nanocoderignore last. */
	ig: ReturnType<typeof loadGitignore>;
	/** Git's layers only, for walkers that add nested .gitignore files. */
	gitIgnore: ReturnType<typeof loadGitignore>;
	nanocoderIgnore: ReturnType<typeof loadNanocoderIgnore>;
}

/**
 * Ignore rules for a search run from `cwd`, loaded from the project root.
 *
 * After a bash `cd` into a subdirectory the session cwd is no longer the
 * project root, but the root's .gitignore and .nanocoderignore still apply
 * there, as they do for git and list_directory. The .gitignore of every
 * directory from the root down to `cwd` is layered in, top down. Falls back
 * to `cwd` itself when it is not inside `ignoreRoot`.
 */
async function loadSearchIgnore(
	cwd: string,
	ignoreRoot: string = cwd,
): Promise<SearchIgnore> {
	const root = ancestorRoot(cwd, ignoreRoot) ?? cwd;
	const gitIgnore = loadGitignore(root, {nanocoderIgnore: false});
	if (root !== cwd) {
		const segments = path.relative(root, cwd).split(/[/\\]/).filter(Boolean);
		for (let depth = 1; depth <= segments.length; depth++) {
			const ancestor = segments.slice(0, depth);
			await addNestedGitignore(
				gitIgnore,
				path.join(root, ...ancestor),
				ancestor.join('/'),
			);
		}
	}
	const nanocoderIgnore = loadNanocoderIgnore(root);
	const ig = ignore().add(gitIgnore).add(nanocoderIgnore);
	return {root, ig, gitIgnore, nanocoderIgnore};
}

/**
 * `ignoreRoot` as an ancestor of `cwd` in `cwd`'s own spelling, or undefined
 * when `cwd` is not inside it. The two can name the same directory through
 * different symlinks (`/var` and `/private/var` on macOS).
 */
function ancestorRoot(cwd: string, ignoreRoot: string): string | undefined {
	const isInside = (relativePath: string) =>
		!path.isAbsolute(relativePath) && relativePath.split(/[/\\]/)[0] !== '..';
	if (isInside(path.relative(ignoreRoot, cwd))) {
		return ignoreRoot;
	}
	try {
		const realCwd = realpathSync(cwd);
		const realRoot = realpathSync(ignoreRoot);
		return isInside(path.relative(realRoot, realCwd))
			? path.resolve(cwd, path.relative(realCwd, realRoot))
			: undefined;
	} catch {
		return undefined;
	}
}

/**
 * Whether `absolutePath` is ignored. A path outside the rules' root is never
 * ignored: `ignore` throws on a `../` path instead of answering.
 */
function isIgnoredPath(
	ig: ReturnType<typeof loadGitignore>,
	root: string,
	absolutePath: string,
	isDirectory = false,
): boolean {
	const relativePath = normalizePathForMatch(path.relative(root, absolutePath));
	if (
		!relativePath ||
		path.isAbsolute(relativePath) ||
		relativePath === '..' ||
		relativePath.startsWith('../')
	) {
		return false;
	}
	return ig.ignores(isDirectory ? `${relativePath}/` : relativePath);
}

/**
 * rg's --ignore-file arguments for a search rooted at `searchRoot`.
 *
 * With --no-ignore-parent rg never reads the project root's .gitignore once
 * the search starts below the root, so it is passed explicitly to keep rg
 * from walking (and spending the scan budget on) what it ignores. rg anchors
 * --ignore-file patterns to its own working directory, so it must run from
 * `root`: run from a subdirectory, `/artifacts` would also hide `sub/artifacts`.
 */
function rgIgnoreFileArgs(root: string, searchRoot: string): string[] {
	const args: string[] = [];
	const rootGitignore = path.join(root, '.gitignore');
	if (
		path.resolve(searchRoot) !== path.resolve(root) &&
		existsSync(rootGitignore)
	) {
		args.push('--ignore-file', rootGitignore);
	}
	args.push(...nanocoderIgnoreFileArgs(root));
	return args;
}

async function assertPathExists(candidatePath: string): Promise<void> {
	await lstat(candidatePath);
}

// Possessive quantifiers parse under rg's default engine with different (wrong) semantics - the one case --engine auto can't self-detect.
const POSSESSIVE_QUANTIFIER_PATTERN = /[*+?]\+|\}\+/;

function binaryExcludeGlobs(): string[] {
	const globs: string[] = [];
	for (const ext of BINARY_FILE_EXTENSIONS) {
		globs.push('-g', `!*${ext}`);
	}
	return globs;
}

interface RunRipgrepResult {
	stdout: string;
	hitMaxLines: boolean;
}

async function runRipgrep(
	args: string[],
	cwd: string,
	timeoutMs: number,
	signal?: AbortSignal,
	maxMatches?: number,
	maxLines?: number,
	onLine?: (line: string) => boolean,
	// Records are split on this; --null output must split on NUL, not on the
	// newlines a filename is allowed to contain.
	separator: string = '\n',
): Promise<RunRipgrepResult> {
	const rgPath = await resolveRipgrepPath();

	return new Promise((resolve, reject) => {
		// No `signal`/`timeout` in spawn options - Node's own handling leaks state. Own both.
		const child = spawn(rgPath, args, {cwd});
		let stdout = '';
		let stderr = '';
		let killedForLimit = false;
		let hitMaxLines = false;
		let timedOut = false;
		let matchCount = 0;
		let lineCount = 0;

		const timer = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, timeoutMs);
		let lineRemainder = '';

		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			// This runs on the stream's event loop turn, not inside the promise
			// executor, so a throw from onLine would escape as an uncaught
			// exception and take the process down instead of failing the search.
			try {
				consumeChunk(chunk);
			} catch (err) {
				// Reusing killedForLimit to ignore any chunks still in flight. The
				// promise is already rejected, so the close handler's resolve is a no-op.
				killedForLimit = true;
				child.kill();
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});

		function consumeChunk(chunk: string): void {
			if (killedForLimit) {
				return;
			}

			if (
				maxMatches === undefined &&
				maxLines === undefined &&
				onLine === undefined
			) {
				stdout += chunk;
				return;
			}

			// Chunks aren't record-aligned - build stdout here so it can't overshoot the cap.
			lineRemainder += chunk;
			let newlineIndex = lineRemainder.indexOf(separator);
			while (newlineIndex >= 0) {
				const line = lineRemainder.slice(0, newlineIndex);
				lineRemainder = lineRemainder.slice(newlineIndex + separator.length);
				stdout += line + separator;

				if (onLine?.(line)) {
					killedForLimit = true;
					child.kill();
					return;
				}

				if (line) {
					if (maxLines !== undefined) {
						lineCount++;
					} else {
						// rg's --max-count overshoots with --context, so count matches ourselves.
						try {
							if ((JSON.parse(line) as {type?: string}).type === 'match') {
								matchCount++;
							}
						} catch {
							// no-op
						}
					}
				}

				if (maxLines !== undefined && lineCount >= maxLines) {
					killedForLimit = true;
					hitMaxLines = true;
					child.kill();
					return;
				}
				if (maxMatches !== undefined && matchCount >= maxMatches) {
					killedForLimit = true;
					child.kill();
					return;
				}

				newlineIndex = lineRemainder.indexOf(separator);
			}
		}

		child.stderr.setEncoding('utf8');
		child.stderr.on('data', (chunk: string) => {
			stderr += chunk;
		});

		const onAbort = () => {
			child.kill();
		};
		signal?.addEventListener('abort', onAbort);

		child.on('error', err => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			reject(err);
		});

		child.on('close', (code, closeSignal) => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);

			if (signal?.aborted) {
				reject(signal.reason ?? new Error('Search aborted'));
				return;
			}
			if (killedForLimit) {
				resolve({stdout, hitMaxLines});
				return;
			}
			if (timedOut) {
				reject(new SearchTimeoutError(timeoutMs));
				return;
			}
			// code is null when rg was killed by a signal we didn't send (e.g. OOM killer).
			if (closeSignal) {
				reject(new Error(`ripgrep terminated by signal ${closeSignal}`));
				return;
			}
			// Exit 1 = no matches. Exit 2 with output is a recoverable mid-scan warning
			// (one unreadable subdirectory, say) - rg scanned the rest, so keep it.
			//
			// Exit 2 with nothing on stdout means the search never produced anything:
			// an unreadable root, a rejected argument, a build without PCRE2 (real on
			// Linux ARM). Deliberately no stderr allowlist here - anything rg says that
			// nobody enumerated would otherwise fall through to `resolve('')`, and every
			// caller reads that as a genuine "no results" rather than a failure.
			if (code !== null && code > 1 && stdout.length === 0) {
				reject(
					new Error(
						`ripgrep exited with code ${code}: ${
							stderr.trim() || 'no error output'
						}`,
					),
				);
				return;
			}
			resolve({stdout, hitMaxLines: false});
		});
	});
}

const MAX_WALK_DEPTH = 200;

async function walkEmptyDirectories(
	cwd: string,
	rootPath: string,
	seenDirs: Set<string>,
	onEntry: (entry: ProjectEntry) => boolean | Promise<boolean>,
	searchIgnore: SearchIgnore,
	excludedDirectories: readonly string[],
	signal?: AbortSignal,
	maxDirsWalked: number = MAX_RAW_FILES_SCANNED,
): Promise<{truncated: boolean}> {
	// Git's layers only; nested .gitignore files merge in with higher precedence, same as git.
	const ig = ignore().add(searchIgnore.gitIgnore);
	const excludedIgnore = ignore().add(
		directoryExclusionRules(searchIgnore.root, excludedDirectories),
	);
	// .nanocoderignore goes last so a nested .gitignore cannot override it.
	const layer = () => ignore().add(ig).add(searchIgnore.nanocoderIgnore);
	let layered = layer();
	let loggedDepthCap = false;
	let dirsWalked = 0;
	let hitDirCap = false;

	const visit = async (
		absolutePath: string,
		depth: number,
	): Promise<boolean> => {
		if (signal?.aborted) {
			throw signal.reason ?? new Error('Walk aborted');
		}

		if (depth > MAX_WALK_DEPTH) {
			if (!loggedDepthCap) {
				loggedDepthCap = true;
				getLogger().warn(
					{cwd, maxDepth: MAX_WALK_DEPTH},
					'walkEmptyDirectories: hit max depth, some directories were not walked',
				);
			}
			return false;
		}

		// readdir itself is the expensive part; cap on that, not on discovered entries.
		dirsWalked++;
		if (dirsWalked > maxDirsWalked) {
			hitDirCap = true;
			return true;
		}

		// cwd's .gitignore (and every one above it) is already in searchIgnore -
		// re-reading it would duplicate and invert precedence.
		if (path.relative(cwd, absolutePath) !== '') {
			const dirPrefix = normalizePathForMatch(
				path.relative(searchIgnore.root, absolutePath),
			);
			if (await addNestedGitignore(ig, absolutePath, dirPrefix)) {
				layered = layer();
			}
		}

		let children: Dirent[];
		try {
			children = await readdir(absolutePath, {withFileTypes: true});
		} catch {
			return false;
		}

		for (const child of children) {
			if (!child.isDirectory()) {
				continue;
			}

			const childAbsolutePath = path.join(absolutePath, child.name);
			const childRelativePath = normalizePathForMatch(
				path.relative(cwd, childAbsolutePath),
			);

			// child is a directory; ignore needs a trailing slash to match directory-only patterns like "dist/".
			if (
				isIgnoredPath(
					excludedIgnore,
					searchIgnore.root,
					childAbsolutePath,
					true,
				) ||
				isIgnoredPath(layered, searchIgnore.root, childAbsolutePath, true)
			) {
				continue;
			}

			if (!seenDirs.has(childRelativePath)) {
				seenDirs.add(childRelativePath);
				const stop = await onEntry({
					absolutePath: childAbsolutePath,
					relativePath: childRelativePath,
					isDirectory: true,
				});
				if (stop) {
					return true;
				}
			}

			if (await visit(childAbsolutePath, depth + 1)) {
				return true;
			}
		}

		return false;
	};

	await visit(rootPath, 0);
	return {truncated: hitDirCap};
}

export interface WalkProjectEntriesOptions {
	excludedDirectories?: readonly string[];
	/** Emit directory entries alongside files. Defaults to true. */
	includeDirectories?: boolean;
	signal?: AbortSignal;
	maxRawFilesScanned?: number;
	/**
	 * Sort entries by path. Defaults to true.
	 *
	 * Unsorted streams results early but isn't guaranteed faster - rg's
	 * discovery order is non-deterministic.
	 *
	 * `sorted: false` reads entries off rg's stdout as it arrives, so `onEntry`
	 * MUST be synchronous there: returning a promise would let the stream run
	 * ahead of the callback. The overloads below make that a compile error, and
	 * {@link emitEntrySync} throws if a JS caller slips one through anyway.
	 */
	sorted?: boolean;
	/**
	 * Project root whose ignore files apply when `cwd` is one of its
	 * subdirectories. Defaults to `cwd`.
	 */
	ignoreRoot?: string;
}

/** `onEntry` shape accepted when entries stream in unsorted - no promises. */
export type SyncProjectEntryVisitor = (entry: ProjectEntry) => boolean;

/** `onEntry` shape accepted when entries are sorted and emitted one at a time. */
export type ProjectEntryVisitor = (
	entry: ProjectEntry,
) => boolean | Promise<boolean>;

function emitEntrySync(
	onEntry: ProjectEntryVisitor,
	entry: ProjectEntry,
): boolean {
	const stop = onEntry(entry);
	if (stop instanceof Promise) {
		throw new Error(
			'walkProjectEntries: onEntry must be synchronous when sorted: false',
		);
	}
	return stop;
}

async function walkUnsortedFileStream(
	cwd: string,
	rootPath: string,
	args: string[],
	onEntry: ProjectEntryVisitor,
	includeDirectories: boolean,
	searchIgnore: SearchIgnore,
	excludedDirectories: readonly string[],
	signal: AbortSignal | undefined,
	maxRawFilesScanned: number,
): Promise<{truncated: boolean}> {
	const seenDirs = new Set<string>();
	let stoppedEarly = false;

	const onLine = (line: string): boolean => {
		const file = normalizePathForMatch(line);
		if (!file) {
			return false;
		}

		const relativeFile = normalizePathForMatch(path.relative(cwd, file));
		// rg already pruned these via --ignore-file; kept as a backstop because
		// its matcher and the `ignore` package are separate implementations.
		if (
			isIgnoredPath(searchIgnore.ig, searchIgnore.root, path.resolve(cwd, file))
		) {
			return false;
		}

		if (includeDirectories) {
			const parts = relativeFile.split('/');
			let dirRelative = '';
			for (let index = 0; index < parts.length - 1; index++) {
				dirRelative = index === 0 ? parts[0] : `${dirRelative}/${parts[index]}`;
				if (seenDirs.has(dirRelative)) {
					continue;
				}
				seenDirs.add(dirRelative);
				if (
					emitEntrySync(onEntry, {
						absolutePath: path.join(cwd, dirRelative),
						relativePath: dirRelative,
						isDirectory: true,
					})
				) {
					stoppedEarly = true;
					return true;
				}
			}
		}

		if (
			emitEntrySync(onEntry, {
				absolutePath: path.join(cwd, relativeFile),
				relativePath: relativeFile,
				isDirectory: false,
			})
		) {
			stoppedEarly = true;
			return true;
		}

		return false;
	};

	const {hitMaxLines} = await runRipgrep(
		args,
		searchIgnore.root,
		DEFAULT_SEARCH_TIMEOUT_MS,
		signal,
		undefined,
		maxRawFilesScanned,
		onLine,
		RECORD_SEPARATOR,
	);

	if (stoppedEarly) {
		return {truncated: hitMaxLines};
	}

	let hitDirCap = false;
	if (includeDirectories && !hitMaxLines) {
		({truncated: hitDirCap} = await walkEmptyDirectories(
			cwd,
			rootPath,
			seenDirs,
			onEntry,
			searchIgnore,
			excludedDirectories,
			signal,
			maxRawFilesScanned,
		));
	}

	return {truncated: hitMaxLines || hitDirCap};
}

// rg --files --null separates records with NUL, which is the only byte a filename
// cannot contain. Splitting on newlines cut any name that had one in two, and the
// tail then failed path.relative() in the find_files tool.
export function splitFileRecords(stdout: string): string[] {
	return stdout
		.split(RECORD_SEPARATOR)
		.filter(Boolean)
		.map(normalizePathForMatch);
}

/**
 * Walk every non-ignored file (and, by default, directory) under `startPath`,
 * calling `onEntry` for each. Return true from `onEntry` to stop the walk.
 *
 * With `sorted: false`, entries stream straight off rg's stdout and `onEntry`
 * must be synchronous - see {@link WalkProjectEntriesOptions.sorted}.
 */
export async function walkProjectEntries(
	cwd: string,
	startPath: string | undefined,
	onEntry: SyncProjectEntryVisitor,
	options: WalkProjectEntriesOptions & {sorted: false},
): Promise<{truncated: boolean}>;
export async function walkProjectEntries(
	cwd: string,
	startPath: string | undefined,
	onEntry: ProjectEntryVisitor,
	options?: WalkProjectEntriesOptions & {sorted?: true},
): Promise<{truncated: boolean}>;
export async function walkProjectEntries(
	cwd: string,
	startPath: string | undefined,
	onEntry: ProjectEntryVisitor,
	options: WalkProjectEntriesOptions = {},
): Promise<{truncated: boolean}> {
	const {
		includeDirectories = true,
		signal,
		maxRawFilesScanned = MAX_RAW_FILES_SCANNED,
		sorted = true,
		excludedDirectories = [],
		ignoreRoot,
	} = options;
	// Absolute, because rg runs from the ignore root rather than `cwd`.
	const rootPath = path.resolve(cwd, startPath ?? cwd);
	await assertPathExists(rootPath);
	const searchIgnore = await loadSearchIgnore(cwd, ignoreRoot);
	const projectIgnore = searchIgnore.ig;
	const exclusions = excludeDirectories(
		searchIgnore.root,
		excludedDirectories,
		projectIgnore,
	);
	const args = [
		'--files',
		'--hidden',
		// NUL-separated output: filenames may contain newlines on Unix.
		'--null',
		// No --follow (symlinks could escape cwd); --no-require-git works without a repo.
		'--no-ignore-parent',
		'--no-require-git',
		'--no-config',
		...(sorted ? ['--sort', 'path'] : []),
		...rgIgnoreFileArgs(searchIgnore.root, rootPath),
		...defaultIgnoreGlobs(projectIgnore),
		...exclusions,
		'--',
		rootPath,
	];

	if (!sorted) {
		return walkUnsortedFileStream(
			cwd,
			rootPath,
			args,
			onEntry,
			includeDirectories,
			searchIgnore,
			excludedDirectories,
			signal,
			maxRawFilesScanned,
		);
	}

	const {stdout, hitMaxLines} = await runRipgrep(
		args,
		searchIgnore.root,
		DEFAULT_SEARCH_TIMEOUT_MS,
		signal,
		undefined,
		maxRawFilesScanned,
		undefined,
		RECORD_SEPARATOR,
	);
	const files = splitFileRecords(stdout);

	const seenDirs = new Set<string>();
	for (const file of files) {
		if (signal?.aborted) {
			throw signal.reason ?? new Error('Walk aborted');
		}

		const relativeFile = normalizePathForMatch(path.relative(cwd, file));
		if (
			isIgnoredPath(projectIgnore, searchIgnore.root, path.resolve(cwd, file))
		) {
			continue;
		}

		if (includeDirectories) {
			const parts = relativeFile.split('/');

			let dirRelative = '';
			for (let index = 0; index < parts.length - 1; index++) {
				dirRelative = index === 0 ? parts[0] : `${dirRelative}/${parts[index]}`;
				if (seenDirs.has(dirRelative)) {
					continue;
				}
				seenDirs.add(dirRelative);
				const stop = await onEntry({
					absolutePath: path.join(cwd, dirRelative),
					relativePath: dirRelative,
					isDirectory: true,
				});
				if (stop) {
					return {truncated: hitMaxLines};
				}
			}
		}

		const stop = await onEntry({
			absolutePath: path.join(cwd, relativeFile),
			relativePath: relativeFile,
			isDirectory: false,
		});
		if (stop) {
			return {truncated: hitMaxLines};
		}
	}

	let hitDirCap = false;
	if (includeDirectories && !hitMaxLines) {
		({truncated: hitDirCap} = await walkEmptyDirectories(
			cwd,
			rootPath,
			seenDirs,
			onEntry,
			searchIgnore,
			excludedDirectories,
			signal,
			maxRawFilesScanned,
		));
	}

	return {truncated: hitMaxLines || hitDirCap};
}

export async function findMatchingPaths(
	pattern: string,
	cwd: string,
	maxResults: number,
	excludedDirectories: readonly string[] = [],
	ignoreRoot?: string,
): Promise<{files: string[]; truncated: boolean}> {
	if (maxResults <= 0) {
		// The push-then-check loop below always lets one entry through first.
		return {files: [], truncated: false};
	}

	// "./" is stripped before matching, so "./*.tsx" falls back to basename
	// matching exactly like "*.tsx" does.
	const hasSlash = stripRelativePrefix(normalizePathForMatch(pattern)).includes(
		'/',
	);
	const files: string[] = [];
	let truncated = false;

	const walkResult = await walkProjectEntries(
		cwd,
		undefined,
		entry => {
			if (matchesGlob(entry.relativePath, pattern, !hasSlash)) {
				files.push(normalizePathForMatch(entry.relativePath));
				if (files.length >= maxResults) {
					truncated = true;
					return true;
				}
			}

			return false;
		},
		{sorted: false, excludedDirectories, ignoreRoot},
	);
	truncated = truncated || walkResult.truncated;

	return {files, truncated};
}

function formatMatchContent(content: string, maxLength: number): string {
	if (content.length <= maxLength) {
		return content;
	}
	return `${content.slice(0, maxLength)}…`;
}

function formatContextContent(lines: string[], matchIndex: number): string {
	const content = lines.join('\n');
	if (content.length <= MAX_CONTEXT_CONTENT_LENGTH) {
		return content;
	}

	const match = formatMatchContent(
		lines[matchIndex],
		MAX_CONTEXT_CONTENT_LENGTH,
	);
	let remaining = MAX_CONTEXT_CONTENT_LENGTH - match.length;
	let contextCount = lines.length - 1;
	return lines
		.flatMap((line, index) => {
			if (index === matchIndex) {
				return [match];
			}
			const limit = Math.floor(remaining / contextCount--) - 1;
			if (limit <= line.indexOf(':') + 2) {
				return [];
			}
			const formatted =
				line.length <= limit ? line : formatMatchContent(line, limit - 1);
			remaining -= formatted.length + 1;
			return [formatted];
		})
		.join('\n');
}

/** rg sends text that is not valid UTF-8 as base64 `bytes`. */
interface RgText {
	text?: string;
	bytes?: string;
}

interface RgJsonMatch {
	type: string;
	data: {
		path?: RgText;
		line_number?: number;
		lines?: RgText;
	};
}

/** Decoded the way read_file decodes the file, with U+FFFD for bad bytes. */
function rgText(value: RgText | undefined): string | undefined {
	if (value?.bytes === undefined) return value?.text;
	return Buffer.from(value.bytes, 'base64').toString('utf-8');
}

function parseRgJsonLines(stdout: string): Array<{
	type: 'match' | 'context';
	file: string;
	lineNumber: number;
	text?: string;
}> {
	const results: Array<{
		type: 'match' | 'context';
		file: string;
		lineNumber: number;
		text?: string;
	}> = [];
	for (const line of stdout.split('\n')) {
		if (!line) {
			continue;
		}
		let parsed: RgJsonMatch;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (parsed.type !== 'match' && parsed.type !== 'context') {
			continue;
		}
		const file = rgText(parsed.data.path);
		const lineNumber = parsed.data.line_number;
		if (file === undefined || lineNumber === undefined) {
			continue;
		}
		results.push({
			type: parsed.type,
			file: normalizePathForMatch(file),
			lineNumber,
			text: rgText(parsed.data.lines),
		});
	}
	return results;
}

type RgLine = ReturnType<typeof parseRgJsonLines>[number];

function toRelativeFile(cwd: string, file: string): string {
	const absolutePath = path.isAbsolute(file) ? file : path.join(cwd, file);
	return normalizePathForMatch(path.relative(cwd, absolutePath));
}

function buildMatchesWithoutContext(
	rgLines: RgLine[],
	cwd: string,
	maxResults: number,
): {matches: SearchMatch[]; truncated: boolean} {
	const matches: SearchMatch[] = [];
	let truncated = false;

	for (const {file, lineNumber, text} of rgLines) {
		if (text === undefined) {
			continue;
		}

		matches.push({
			file: toRelativeFile(cwd, file),
			line: lineNumber,
			content: formatMatchContent(
				text.replace(/\r?\n$/, '').trim(),
				MAX_MATCH_CONTENT_LENGTH,
			),
		});

		if (matches.length >= maxResults) {
			truncated = true;
			break;
		}
	}

	return {matches, truncated};
}

function buildMatchesWithContext(
	rgLines: RgLine[],
	cwd: string,
	maxResults: number,
	contextLines: number,
): {matches: SearchMatch[]; truncated: boolean} {
	const textByFileAndLine = new Map<string, Map<number, string>>();
	const matchLinesByFile = new Map<string, number[]>();

	for (const {type, file, lineNumber, text} of rgLines) {
		if (text !== undefined) {
			let byLine = textByFileAndLine.get(file);
			if (!byLine) {
				byLine = new Map();
				textByFileAndLine.set(file, byLine);
			}
			byLine.set(lineNumber, text.replace(/\r?\n$/, ''));
		}

		if (type === 'match') {
			const existing = matchLinesByFile.get(file);
			if (existing) {
				existing.push(lineNumber);
			} else {
				matchLinesByFile.set(file, [lineNumber]);
			}
		}
	}

	const matches: SearchMatch[] = [];
	let truncated = false;

	outer: for (const [file, matchLines] of matchLinesByFile) {
		const byLine = textByFileAndLine.get(file);
		const relativeFile = toRelativeFile(cwd, file);

		for (const lineNumber of matchLines) {
			if (byLine?.get(lineNumber) === undefined) {
				continue;
			}

			const blockLines: string[] = [];
			let matchIndex = 0;
			for (
				let line = lineNumber - contextLines;
				line <= lineNumber + contextLines;
				line++
			) {
				const lineText = byLine?.get(line);
				if (lineText !== undefined) {
					if (line === lineNumber) matchIndex = blockLines.length;
					blockLines.push(`${line}: ${lineText}`);
				}
			}

			matches.push({
				file: relativeFile,
				line: lineNumber,
				content: formatContextContent(blockLines, matchIndex),
			});

			if (matches.length >= maxResults) {
				truncated = true;
				break outer;
			}
		}
	}

	return {matches, truncated};
}

/**
 * rg arguments for the `include` filter.
 *
 * `-g` overrides every ignore file, nested .gitignore files included, so a
 * file-name pattern goes in as a file type instead, which only narrows. Types
 * match names, so a pattern with a directory in it still needs `-g`. That must
 * precede the exclude globs: `-g` is last-wins, so an include after would
 * re-include them.
 */
function includeArgs(include: string): string[] {
	const name = include.replace(/^(?:\.\/)?(?:\*\*\/)*/, '');
	return name === '' || name.startsWith('!') || name.includes('/')
		? ['-g', include]
		: ['--type-add', `include:${name}`, '--type', 'include'];
}

export async function searchProjectContents(
	query: string,
	cwd: string,
	maxResults: number,
	caseSensitive: boolean,
	include?: string,
	searchPath?: string,
	wholeWord?: boolean,
	contextLines?: number,
	timeoutMs: number = DEFAULT_SEARCH_TIMEOUT_MS,
	signal?: AbortSignal,
	excludedDirectories: readonly string[] = [],
	ignoreRoot?: string,
): Promise<{matches: SearchMatch[]; truncated: boolean}> {
	if (maxResults <= 0) {
		return {matches: [], truncated: false};
	}
	if (!query.trim()) {
		throw new Error('Search query cannot be empty');
	}
	// Absolute, because rg runs from the ignore root rather than `cwd`.
	const target = path.resolve(cwd, searchPath ?? cwd);
	await assertPathExists(target);

	const searchIgnore = await loadSearchIgnore(cwd, ignoreRoot);
	const projectIgnore = searchIgnore.ig;
	const exclusions = excludeDirectories(
		searchIgnore.root,
		excludedDirectories,
		projectIgnore,
	);

	const args = [
		'--json',
		'--hidden',
		'--no-ignore-parent',
		'--no-require-git',
		'--no-config',
		'--sort',
		'path',
		caseSensitive ? '--case-sensitive' : '--ignore-case',
	];
	if (wholeWord) {
		args.push('--word-regexp');
	}
	args.push(
		'--engine',
		POSSESSIVE_QUANTIFIER_PATTERN.test(query) ? 'pcre2' : 'auto',
	);
	if (include) {
		args.push(...includeArgs(include));
	}
	args.push(
		...rgIgnoreFileArgs(searchIgnore.root, target),
		...defaultIgnoreGlobs(projectIgnore),
		...binaryExcludeGlobs(),
		...exclusions,
	);
	const normalizedContextLines = Math.max(0, contextLines ?? 0);
	if (normalizedContextLines > 0) {
		args.push('--context', String(normalizedContextLines));
	}
	args.push('--regexp', query, '--', target);

	// No --max-count (overshoots with --context) - headroom of contextLines covers each match's own trailing context.
	const rgMaxCount = Math.max(0, maxResults) + normalizedContextLines;

	const {stdout} = await runRipgrep(
		args,
		searchIgnore.root,
		timeoutMs,
		signal,
		rgMaxCount,
	);
	const rgLines = parseRgJsonLines(stdout).filter(
		line =>
			!isIgnoredPath(
				projectIgnore,
				searchIgnore.root,
				path.resolve(cwd, line.file),
			),
	);

	return normalizedContextLines > 0
		? buildMatchesWithContext(rgLines, cwd, maxResults, normalizedContextLines)
		: buildMatchesWithoutContext(rgLines, cwd, maxResults);
}
