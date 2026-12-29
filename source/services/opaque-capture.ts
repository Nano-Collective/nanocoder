import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
	MAX_OPAQUE_SNAPSHOT_BYTES,
	MAX_OPAQUE_SNAPSHOT_FILES,
	OPAQUE_SNAPSHOT_TIMEOUT_MS,
} from '@/constants';
import {addNestedGitignore, loadGitignore} from '@/utils/fs/gitignore-loader';
import {getLogger} from '@/utils/logging';
import {notifyWarning} from '@/utils/message-queue-core';
import {FileSnapshotService, isNanocoderStatePath} from './file-snapshot';

/**
 * Why an opaque snapshot was skipped instead of recording a checkpoint.
 * Each one produces a visible notice so the user knows the command's changes
 * cannot be undone.
 */
export type OpaqueSkipReason =
	| 'too-many-files'
	| 'too-large'
	| 'timeout'
	| 'unavailable';

export interface OpaqueCaptureLimits {
	maxFiles: number;
	maxBytes: number;
	timeoutMs: number;
}

const DEFAULT_LIMITS: OpaqueCaptureLimits = {
	maxFiles: MAX_OPAQUE_SNAPSHOT_FILES,
	maxBytes: MAX_OPAQUE_SNAPSHOT_BYTES,
	timeoutMs: OPAQUE_SNAPSHOT_TIMEOUT_MS,
};

interface FileSignature {
	mtimeMs: number;
	size: number;
}

/**
 * The state captured immediately before an opaque tool call. Git repositories
 * only snapshot the files git already reports as dirty/untracked and read
 * before-images for newly dirty tracked files from HEAD. Outside git a bounded
 * mtime/size scan of the workspace holds all before-images in memory.
 */
export type OpaqueCaptureBaseline =
	| {
			mode: 'git';
			headCommit: string | null;
			/** Every path git reported before the call, including ones that could not be snapshotted. */
			beforePaths: Set<string>;
			/** Before-images (or `null` for a path already missing) keyed by workspace-relative path. */
			files: Map<string, Buffer | null>;
	  }
	| {
			mode: 'workspace';
			signatures: Map<string, FileSignature>;
			/** Before-images (or `null` for binary/unreadable files) for every scanned file. */
			files: Map<string, Buffer | null>;
	  };

export type OpaqueCaptureBeginResult =
	| {kind: 'ready'; baseline: OpaqueCaptureBaseline}
	| {kind: 'skipped'; reason: OpaqueSkipReason; fileCount?: number};

export interface OpaqueCaptureFinishResult {
	/** Relative path -> before-image bytes, or `null` when the call created the file. */
	files: Map<string, Buffer | null>;
	skipReason?: OpaqueSkipReason;
}

/**
 * Paths under `.nanocoder/` that are Nanocoder's own runtime state rather than
 * workspace content. Capturing them would snapshot previous checkpoints or
 * timelines into every entry and let a revert rewrite live state.
 */
function isExcludedWorkspacePath(relativePath: string): boolean {
	const normalized = relativePath.replace(/\\/g, '/');
	if (normalized === '.nanocoder/.gitignore') return true;
	return (
		isNanocoderStatePath(normalized) || isNanocoderStatePath(`${normalized}/`)
	);
}

function isProbablyBinary(content: Buffer): boolean {
	return content.includes(0);
}

function isMissingFile(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		(error as NodeJS.ErrnoException).code === 'ENOENT'
	);
}

/**
 * Capture the workspace state around one opaque tool call (execute_bash,
 * agent, MCP, git mutators) so its file changes can be restored later.
 *
 * Cost is bounded by a deadline, a byte budget and a file count. Any limit
 * being hit yields a skip reason rather than a partial checkpoint.
 */
export class OpaqueWorkspaceCapture {
	private readonly workspaceRoot: string;
	private readonly snapshotService: FileSnapshotService;
	private readonly limits: OpaqueCaptureLimits;

	constructor(workspaceRoot: string, limits?: Partial<OpaqueCaptureLimits>) {
		this.workspaceRoot = workspaceRoot;
		this.snapshotService = new FileSnapshotService(workspaceRoot);
		this.limits = {
			maxFiles: limits?.maxFiles ?? DEFAULT_LIMITS.maxFiles,
			maxBytes: limits?.maxBytes ?? DEFAULT_LIMITS.maxBytes,
			timeoutMs: limits?.timeoutMs ?? DEFAULT_LIMITS.timeoutMs,
		};
	}

	async begin(): Promise<OpaqueCaptureBeginResult> {
		const deadline = Date.now() + Math.max(0, this.limits.timeoutMs);
		if (Date.now() >= deadline) {
			return {kind: 'skipped', reason: 'timeout'};
		}

		const scan = this.snapshotService.getModifiedFilesResult({
			timeoutMs: this.remainingMs(deadline),
			maxFiles: this.limits.maxFiles,
			warnOnTruncation: false,
		});
		if (scan.available) {
			if (scan.truncated) {
				return {
					kind: 'skipped',
					reason: 'too-many-files',
					fileCount: scan.files.length + scan.truncatedCount,
				};
			}

			const beforePaths = new Set<string>();
			for (const filePath of scan.files) {
				const relative = this.toRelativePath(filePath);
				if (relative) {
					beforePaths.add(relative);
				}
			}
			if (beforePaths.size > this.limits.maxFiles) {
				return {
					kind: 'skipped',
					reason: 'too-many-files',
					fileCount: beforePaths.size,
				};
			}

			const before = await this.snapshotPaths([...beforePaths], deadline);
			if (before.kind === 'skipped') {
				return {kind: 'skipped', reason: before.reason};
			}

			return {
				kind: 'ready',
				baseline: {
					mode: 'git',
					headCommit: this.snapshotService.getHeadCommit({
						timeoutMs: this.remainingMs(deadline),
					}),
					beforePaths,
					files: before.files,
				},
			};
		}

		if (scan.failure === 'timeout') {
			return {kind: 'skipped', reason: 'timeout'};
		}
		if (scan.failure === 'error') {
			return {kind: 'skipped', reason: 'unavailable'};
		}

		const workspace = await this.scanWorkspace(deadline, true);
		if (workspace.kind === 'skipped') {
			return {
				kind: 'skipped',
				reason: workspace.reason,
				...(workspace.fileCount !== undefined
					? {fileCount: workspace.fileCount}
					: {}),
			};
		}
		return {
			kind: 'ready',
			baseline: {
				mode: 'workspace',
				signatures: workspace.signatures,
				files: workspace.files,
			},
		};
	}

	async finish(
		baseline: OpaqueCaptureBaseline,
	): Promise<OpaqueCaptureFinishResult> {
		return baseline.mode === 'git'
			? this.finishGit(baseline)
			: this.finishWorkspace(baseline);
	}

	private async finishGit(
		baseline: Extract<OpaqueCaptureBaseline, {mode: 'git'}>,
	): Promise<OpaqueCaptureFinishResult> {
		const deadline = Date.now() + Math.max(0, this.limits.timeoutMs);
		if (Date.now() >= deadline) {
			return {files: new Map(), skipReason: 'timeout'};
		}

		const after = this.snapshotService.getModifiedFilesResult({
			timeoutMs: this.remainingMs(deadline),
			maxFiles: this.limits.maxFiles,
			warnOnTruncation: false,
		});
		if (!after.available) {
			return {
				files: new Map(),
				skipReason: after.failure === 'timeout' ? 'timeout' : 'unavailable',
			};
		}
		if (after.truncated) {
			return {files: new Map(), skipReason: 'too-many-files'};
		}

		const afterKeys = new Set<string>();
		for (const filePath of after.files) {
			const relative = this.toRelativePath(filePath);
			if (relative) {
				afterKeys.add(relative);
			}
		}

		const files = new Map(baseline.files);

		// A path dirty before the call is only the tool's doing when its bytes
		// moved during the call. Paths still dirty after an unchanged call (or
		// committed by the command) must not keep a before-image, or a later
		// rewind would overwrite an edit the command never made.
		if (baseline.files.size > 0) {
			const now = await this.snapshotPaths(
				[...baseline.files.keys()],
				deadline,
			);
			if (now.kind === 'skipped') {
				return {files: new Map(), skipReason: now.reason};
			}
			for (const relative of baseline.files.keys()) {
				if (
					now.files.has(relative) &&
					sameSnapshot(now.files.get(relative), baseline.files.get(relative))
				) {
					files.delete(relative);
				}
			}
		}

		// HEAD is a before-image only while it still names the commit the call
		// started from. After a commit, reset or checkout it describes a state
		// the command created. A newly dirty path absent from HEAD was created
		// by the call, so record `null` and let a revert delete it.
		const headCommit = this.snapshotService.getHeadCommit({
			timeoutMs: this.remainingMs(deadline),
		});
		if (headCommit === baseline.headCommit) {
			let totalBytes = 0;
			for (const content of files.values()) {
				if (content !== null) totalBytes += content.length;
			}
			for (const relative of afterKeys) {
				if (baseline.beforePaths.has(relative)) {
					continue;
				}
				if (Date.now() >= deadline) {
					return {files: new Map(), skipReason: 'timeout'};
				}
				const remainingBytes = this.limits.maxBytes - totalBytes;
				if (remainingBytes <= 0) {
					return {files: new Map(), skipReason: 'too-large'};
				}
				const head = this.readHeadSnapshot(
					relative,
					remainingBytes,
					this.remainingMs(deadline),
				);
				if (head.kind === 'text') {
					files.set(relative, head.content);
					totalBytes += head.content.length;
				} else if (head.kind === 'absent') {
					files.set(relative, null);
				} else if (head.kind === 'too-large') {
					return {files: new Map(), skipReason: 'too-large'};
				} else if (head.kind === 'error') {
					return {files: new Map(), skipReason: 'unavailable'};
				}
			}
		}

		return {files};
	}

	private async finishWorkspace(
		baseline: Extract<OpaqueCaptureBaseline, {mode: 'workspace'}>,
	): Promise<OpaqueCaptureFinishResult> {
		const deadline = Date.now() + Math.max(0, this.limits.timeoutMs);
		if (Date.now() >= deadline) {
			return {files: new Map(), skipReason: 'timeout'};
		}

		const after = await this.scanWorkspace(deadline, false);
		if (after.kind === 'skipped') {
			return {
				files: new Map(),
				skipReason: after.reason,
			};
		}

		const files = new Map<string, Buffer | null>();

		for (const [relative, signature] of after.signatures) {
			const beforeSignature = baseline.signatures.get(relative);
			if (!beforeSignature) {
				// Present now, absent before: the call created it.
				files.set(relative, null);
				continue;
			}
			if (
				beforeSignature.mtimeMs !== signature.mtimeMs ||
				beforeSignature.size !== signature.size
			) {
				const before = baseline.files.get(relative);
				// `null` before means binary/unreadable: no safe before-image exists.
				if (before) {
					files.set(relative, before);
				}
			}
		}

		for (const [relative, before] of baseline.files) {
			if (!after.signatures.has(relative) && before) {
				files.set(relative, before);
			}
		}

		return {files};
	}

	private remainingMs(deadline: number): number {
		return Math.max(1, deadline - Date.now());
	}

	private toRelativePath(filePath: string): string | null {
		const absolutePath = path.resolve(this.workspaceRoot, filePath); // nosemgrep
		const relative = path.relative(this.workspaceRoot, absolutePath);
		if (relative.startsWith('..') || path.isAbsolute(relative)) {
			return null;
		}
		const normalized = relative.split(path.sep).join('/');
		if (!normalized || isExcludedWorkspacePath(normalized)) {
			return null;
		}
		return normalized;
	}

	private async snapshotPaths(
		filePaths: string[],
		deadline: number,
	): Promise<
		| {kind: 'ok'; files: Map<string, Buffer | null>}
		| {kind: 'skipped'; reason: 'too-large' | 'timeout'}
	> {
		const files = new Map<string, Buffer | null>();
		let totalBytes = 0;

		for (const filePath of filePaths) {
			if (Date.now() >= deadline) {
				return {kind: 'skipped', reason: 'timeout'};
			}
			const relative = this.toRelativePath(filePath);
			if (!relative) {
				continue;
			}
			const absolutePath = path.resolve(this.workspaceRoot, relative); // nosemgrep
			try {
				const stat = await fs.lstat(absolutePath);
				if (!stat.isFile()) {
					continue;
				}
				if (totalBytes + stat.size > this.limits.maxBytes) {
					return {kind: 'skipped', reason: 'too-large'};
				}
				totalBytes += stat.size;
				const content = await fs.readFile(absolutePath);
				// A binary before-image cannot be restored safely; leave it out
				// rather than marking it created.
				if (isProbablyBinary(content)) {
					continue;
				}
				files.set(relative, content);
			} catch (error) {
				if (isMissingFile(error)) {
					files.set(relative, null);
				} else {
					getLogger().debug('Could not snapshot opaque capture path', {
						relativePath: relative,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}

		return {kind: 'ok', files};
	}

	private readHeadSnapshot(
		relativePath: string,
		maxBuffer: number,
		timeoutMs: number,
	):
		| {kind: 'text'; content: Buffer}
		| {kind: 'binary'}
		| {kind: 'absent'}
		| {kind: 'too-large'}
		| {kind: 'error'} {
		const result = this.snapshotService.getHeadContentResult(relativePath, {
			maxBuffer,
			timeoutMs,
		});
		if (result.kind !== 'content') {
			return result;
		}
		if (isProbablyBinary(result.content)) {
			return {kind: 'binary'};
		}
		return {kind: 'text', content: result.content};
	}

	private async scanWorkspace(
		deadline: number,
		readContents: boolean,
	): Promise<
		| {
				kind: 'ok';
				files: Map<string, Buffer | null>;
				signatures: Map<string, FileSignature>;
		  }
		| {
				kind: 'skipped';
				reason: 'too-many-files' | 'too-large' | 'timeout';
				fileCount?: number;
		  }
	> {
		const ig = loadGitignore(this.workspaceRoot, {nanocoderIgnore: false});
		const files = new Map<string, Buffer | null>();
		const signatures = new Map<string, FileSignature>();
		const queue: string[] = [''];
		let fileCount = 0;
		let totalBytes = 0;

		while (queue.length > 0) {
			if (Date.now() >= deadline) {
				return {kind: 'skipped', reason: 'timeout'};
			}
			const dirRelative = queue.shift() ?? '';
			const dirAbsolute = dirRelative
				? path.join(this.workspaceRoot, dirRelative) // nosemgrep
				: this.workspaceRoot;

			if (dirRelative) {
				await addNestedGitignore(ig, dirAbsolute, dirRelative);
			}

			let entries;
			try {
				entries = await fs.readdir(dirAbsolute, {withFileTypes: true});
			} catch {
				continue;
			}

			for (const entry of entries) {
				if (Date.now() >= deadline) {
					return {kind: 'skipped', reason: 'timeout'};
				}
				if (!entry.isFile() && !entry.isDirectory()) {
					// Symlinks can escape the workspace or loop; neither is a
					// workspace file this capture can restore safely.
					continue;
				}
				const relative = dirRelative
					? `${dirRelative}/${entry.name}`
					: entry.name;
				if (isExcludedWorkspacePath(relative)) {
					continue;
				}
				if (
					ig.ignores(relative) ||
					(entry.isDirectory() && ig.ignores(`${relative}/`))
				) {
					continue;
				}
				if (entry.isDirectory()) {
					queue.push(relative);
					continue;
				}

				if (fileCount >= this.limits.maxFiles) {
					return {
						kind: 'skipped',
						reason: 'too-many-files',
						fileCount: fileCount + 1,
					};
				}

				const absolutePath = path.join(this.workspaceRoot, relative); // nosemgrep
				let stat;
				try {
					stat = await fs.lstat(absolutePath);
				} catch {
					continue;
				}
				if (!stat.isFile()) {
					continue;
				}
				if (totalBytes + stat.size > this.limits.maxBytes) {
					return {kind: 'skipped', reason: 'too-large'};
				}

				fileCount += 1;
				totalBytes += stat.size;
				signatures.set(relative, {
					mtimeMs: stat.mtimeMs,
					size: stat.size,
				});

				if (readContents) {
					try {
						const content = await fs.readFile(absolutePath);
						files.set(relative, isProbablyBinary(content) ? null : content);
					} catch {
						files.set(relative, null);
					}
				}
			}
		}

		return {kind: 'ok', files, signatures};
	}
}

function sameSnapshot(
	a: Buffer | null | undefined,
	b: Buffer | null | undefined,
): boolean {
	if (a === undefined || b === undefined) {
		return false;
	}
	if (a === null || b === null) {
		return a === b;
	}
	return a.equals(b);
}

/**
 * Tell the user an opaque call's file changes were not captured, so a later
 * /rewind or architect revert cannot undo them.
 */
export function warnOpaqueCaptureSkipped(
	toolName: string,
	reason: OpaqueSkipReason,
	options?: {fileCount?: number},
): void {
	const label =
		toolName === 'execute_bash'
			? 'Bash changes not tracked'
			: 'Workspace changes not tracked';
	const detail =
		reason === 'too-many-files'
			? 'too many files in the workspace'
			: reason === 'too-large'
				? 'workspace files are too large to snapshot'
				: reason === 'timeout'
					? 'snapshot timed out'
					: 'the workspace could not be scanned';
	notifyWarning(
		`${label}: ${detail}. Undo cannot restore this call's file changes.`,
		true,
		{
			context: {
				toolName,
				reason,
				...(options?.fileCount !== undefined
					? {fileCount: options.fileCount}
					: {}),
			},
		},
	);
}
