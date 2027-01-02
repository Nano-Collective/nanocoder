import {createHash} from 'crypto';
import {existsSync} from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import {
	MAX_TIMELINE_ENTRIES,
	MAX_TIMELINE_SESSION_AGE_MS,
	MAX_TIMELINE_SESSIONS,
} from '@/constants';
import type {
	TimelineBeforeImage,
	TimelineCaptureInput,
	TimelineEntryMeta,
	TimelineIndex,
	TimelineIndexEntry,
	TimelineKeptFile,
	TimelineRevertPlan,
	TimelineRevertResult,
	TimelineScanResult,
} from '@/types/timeline';
import {formatError} from '@/utils/error-formatter';
import {atomicWriteFile} from '@/utils/fs/atomic-write';
import {ensureNanocoderGitignore} from '@/utils/fs/ensure-nanocoder-gitignore';
import {notifyWarning} from '@/utils/message-queue-core';
import {FileSnapshotService} from './file-snapshot';
import {
	acquireTimelineLock,
	isTimelineLockLive,
	refreshTimelineLock,
	releaseTimelineLock,
} from './timeline-lock';

/**
 * Paths the timeline must never treat as workspace content. Snapshotting its
 * own before-images would make each opaque capture include the previous one:
 * the entries grow quadratically, crowd out real files under the scan cap, and
 * a revert would rewrite the timeline's internals while walking them.
 *
 * This repo gitignores `.nanocoder/timeline/`, but user projects will not, so
 * the exclusion has to live here rather than rely on `git ls-files` filtering.
 */
const EXCLUDED_PREFIXES = [
	'.nanocoder/timeline/',
	'.nanocoder/checkpoints/',
	'.nanocoder/.gitignore',
];

/** Checkpoint ids are `crypto.randomUUID()`, and become a directory name. */
const ENTRY_ID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Binary files are left out of the timeline. A NUL byte is the same heuristic
 * git uses to call a blob binary.
 */
function isProbablyBinary(content: Buffer): boolean {
	return content.includes(0);
}

/**
 * The before-image as text, or null when it is not valid UTF-8. Snapshots are
 * kept as bytes, so only a reader that needs a string has to decode, and a
 * lossy decode would hand back U+FFFD in place of the original bytes.
 */
function decodeUtf8(content: Buffer): string | null {
	try {
		return new TextDecoder('utf-8', {fatal: true}).decode(content);
	} catch {
		return null;
	}
}

function fingerprint(content: Buffer): string {
	return createHash('sha256').update(content).digest('hex');
}

/**
 * Per-session log of before-images captured ahead of mutating tool calls.
 * Stored under `.nanocoder/timeline/<sessionId>/`.
 */
export class TimelineManager {
	private readonly workspaceRoot: string;
	private readonly timelineRoot: string;
	private readonly timelineDir: string;
	private readonly fileSnapshotService: FileSnapshotService;
	private readonly sessionId: string;
	private readonly sessionStartedAt: number;
	private lockHeld = false;
	private index: TimelineIndex | null = null;
	private prunedStaleSessions = false;
	/**
	 * Snapshotted paths whose executable bit was set, so a restore that has to
	 * recreate the file can put the bit back.
	 */
	private readonly executablePaths = new Set<string>();

	constructor(workspaceRoot: string, sessionId: string) {
		this.assertSafeId(sessionId);
		this.workspaceRoot = workspaceRoot;
		this.timelineRoot = path.join(workspaceRoot, '.nanocoder', 'timeline'); // nosemgrep
		this.timelineDir = path.join(this.timelineRoot, sessionId); // nosemgrep
		this.fileSnapshotService = new FileSnapshotService(workspaceRoot);
		this.sessionId = sessionId;
		this.sessionStartedAt = Date.now();
	}

	/**
	 * Best-effort: try to acquire the per-session lock so
	 * pruneStaleSessions will skip this directory while we are still
	 * writing into it. Failure is non-fatal - we log and continue so a
	 * crashed sibling cannot block the chat.
	 */
	private async tryAcquireSessionLock(): Promise<void> {
		// Idempotent: once the lock is held by this manager instance, the
		// on-disk lockfile is ours and a second `ensureDir` call must not
		// race against itself by observing the file as held and
		// resetting `lockHeld` to false.
		if (this.lockHeld) {
			// Refresh the lock's timestamp so a long-lived session never
			// trips the MAX_LOCK_AGE_MS guard while it is still running.
			// Best-effort: a failed refresh must not block the capture.
			try {
				if (await refreshTimelineLock(this.timelineDir)) {
					return;
				}
			} catch {
				// ignore - the live PID probe still protects the session
				return;
			}
			// No lock of ours on disk: another process's prune reaped it
			// (e.g. after a >24h idle). Drop the stale claim and fall
			// through to re-acquire, otherwise the session runs unprotected.
			this.lockHeld = false;
		}
		try {
			// Self-healing: a resumed session may inherit a lockfile left by
			// a crashed predecessor under the same id. `acquireTimelineLock`
			// refuses on any present file without probing, so reap a dead
			// lock first — this is the caller contract documented in
			// `timeline-lock.spec.ts`. A live lock is left untouched and the
			// acquire below will correctly return false.
			await isTimelineLockLive(this.timelineDir);
			const acquired = await acquireTimelineLock(this.timelineDir, {
				pid: process.pid,
				startedAt: this.sessionStartedAt,
			});
			this.lockHeld = acquired;
		} catch (error) {
			notifyWarning('Could not acquire timeline session lock', true, {
				context: {
					sessionId: this.sessionId,
					error: formatError(error),
				},
			});
		}
	}

	/**
	 * Release the per-session lock. Idempotent. A later capture on the
	 * same manager re-acquires it.
	 */
	async dispose(): Promise<void> {
		if (!this.lockHeld) {
			return;
		}
		this.lockHeld = false;
		try {
			await releaseTimelineLock(this.timelineDir);
		} catch (error) {
			notifyWarning('Could not release timeline session lock', true, {
				context: {
					sessionId: this.sessionId,
					error: formatError(error),
				},
			});
		}
	}

	toRelativePath(filePath: string): string | null {
		const absolutePath = path.resolve(this.workspaceRoot, filePath); // nosemgrep
		const relative = path.relative(this.workspaceRoot, absolutePath);
		if (relative.startsWith('..') || path.isAbsolute(relative)) {
			return null;
		}
		const normalized = relative.split(path.sep).join('/');
		if (EXCLUDED_PREFIXES.some(prefix => normalized.startsWith(prefix))) {
			return null;
		}
		return normalized;
	}

	/**
	 * Dirty files in the workspace, plus whether the scan can be trusted as a
	 * complete picture. See `FileSnapshotService.getModifiedFilesResult`.
	 */
	getModifiedFiles(): TimelineScanResult {
		return this.fileSnapshotService.getModifiedFilesResult();
	}

	/**
	 * The commit HEAD points at, or null when git is unavailable or HEAD is
	 * unborn. Two probes around a tool call tell whether that call moved HEAD
	 * (`git commit`, `git reset`, `git checkout`) and therefore whether HEAD
	 * still describes the state the call started from.
	 */
	getHeadCommit(): string | null {
		return this.fileSnapshotService.getHeadCommit();
	}

	/**
	 * The before-image for a file that was clean when the tool started, as the
	 * bytes HEAD holds. `text` only means "not binary": the content is never
	 * decoded, so a file in another encoding restores byte for byte.
	 *
	 * `absent` means the path is not in HEAD, so the tool created it and a
	 * revert should delete it. `binary` is distinct from `absent` on purpose:
	 * collapsing the two would make a revert delete a tracked binary the tool
	 * merely edited.
	 */
	readHeadSnapshot(
		relativePath: string,
	): {kind: 'text'; content: Buffer} | {kind: 'binary'} | {kind: 'absent'} {
		const content = this.fileSnapshotService.getHeadContent(relativePath);
		if (content === null) {
			return {kind: 'absent'};
		}
		if (isProbablyBinary(content)) {
			return {kind: 'binary'};
		}
		if (this.fileSnapshotService.isExecutableInHead(relativePath)) {
			this.executablePaths.add(relativePath);
		} else {
			this.executablePaths.delete(relativePath);
		}
		return {kind: 'text', content};
	}

	fileExists(relativePath: string): boolean {
		const absolutePath = path.resolve(this.workspaceRoot, relativePath); // nosemgrep
		return existsSync(absolutePath);
	}

	/**
	 * Snapshot the given paths. Missing files are recorded as `null` so a
	 * revert deletes them. Binary files are dropped entirely: a corrupt
	 * before-image is worse than no undo point.
	 *
	 * Contents stay as bytes. Decoding them as UTF-8 replaced every invalid
	 * sequence in a Latin-1 or other non-UTF-8 file with U+FFFD, and a revert
	 * then wrote that back over the file (#2653).
	 */
	async snapshotPaths(
		filePaths: string[],
	): Promise<Map<string, Buffer | null>> {
		const result = new Map<string, Buffer | null>();
		const existing: string[] = [];

		for (const filePath of filePaths) {
			const relative = this.toRelativePath(filePath);
			if (!relative) {
				continue;
			}
			// A tool writes through a symlink, so the file that changes is the
			// link's target. Restores refuse to write through a link, so record
			// the target itself. A link that leaves the workspace, dangles or
			// names a directory has nothing to record.
			const linked = this.fileSnapshotService.followSymlink(relative);
			const target = linked === null ? null : this.toRelativePath(linked);
			if (target === null) {
				continue;
			}
			if (this.fileExists(target)) {
				existing.push(target);
			} else {
				result.set(target, null);
			}
		}

		if (existing.length > 0) {
			const {snapshots: captured, executable} =
				await this.fileSnapshotService.captureFiles(existing);
			for (const relative of captured.keys()) {
				this.executablePaths.delete(relative);
			}
			for (const relative of executable) {
				this.executablePaths.add(relative);
			}

			for (const [relative, snapshot] of captured) {
				if (isProbablyBinary(snapshot)) {
					notifyWarning('Skipping binary file in action timeline', true, {
						context: {relativePath: relative},
					});
					continue;
				}

				result.set(relative, snapshot);
			}
		}

		return result;
	}

	/**
	 * What is at a path right now: a fingerprint of the bytes, null when nothing
	 * is there, or undefined when it cannot be read. A symlink is identified by
	 * its target, so swapping a file for a link to identical bytes still counts
	 * as a change.
	 */
	private async currentState(
		relativePath: string,
	): Promise<string | null | undefined> {
		const absolutePath = path.resolve(this.workspaceRoot, relativePath); // nosemgrep
		try {
			const stats = await fs.lstat(absolutePath);
			if (stats.isSymbolicLink()) {
				return `link:${await fs.readlink(absolutePath)}`;
			}
			return fingerprint(await fs.readFile(absolutePath));
		} catch (error) {
			// ENOTDIR: a parent is a file now, so the path cannot exist either.
			const {code} = error as NodeJS.ErrnoException;
			return code === 'ENOENT' || code === 'ENOTDIR' ? null : undefined;
		}
	}

	/** The before-image of one path in an entry, as `currentState` spells it. */
	private async beforeState(
		entry: TimelineIndexEntry,
		relativePath: string,
	): Promise<string | null | undefined> {
		if (entry.createdFiles.includes(relativePath)) return null;
		if (!ENTRY_ID_PATTERN.test(entry.id)) return undefined;
		if (this.toRelativePath(relativePath) !== relativePath) return undefined;
		try {
			const saved = path.join(this.entryFilesDir(entry.id), relativePath); // nosemgrep
			return fingerprint(await fs.readFile(saved));
		} catch {
			return undefined;
		}
	}

	private async statesAfter(
		relativePaths: string[],
	): Promise<Record<string, string | null>> {
		const after: Record<string, string | null> = {};
		for (const relativePath of relativePaths) {
			const state = await this.currentState(relativePath);
			if (state !== undefined) after[relativePath] = state;
		}
		return after;
	}

	/**
	 * Record what a finished tool call left behind, and forget the paths it did
	 * not change. A failed edit changes nothing, and keeping its before-image
	 * would make a later revert undo the user's own work on that file. Returns
	 * null when that leaves nothing to revert, in which case the checkpoint is
	 * dropped.
	 */
	async recordAfter(checkpointId: string): Promise<TimelineEntryMeta | null> {
		const index = await this.loadIndex();
		const position = index.entries.findIndex(
			candidate => candidate.id === checkpointId,
		);
		const entry = index.entries[position];
		if (!entry) return null;

		const after = await this.statesAfter(entry.filesChanged);
		const changed: string[] = [];
		for (const relativePath of entry.filesChanged) {
			const before = await this.beforeState(entry, relativePath);
			if (before === undefined || before !== after[relativePath]) {
				changed.push(relativePath);
			}
		}

		if (changed.length === 0) {
			index.entries.splice(position, 1);
			await this.saveIndex(index);
			await this.removeEntryDir(entry.id);
			return null;
		}

		entry.after = after;
		entry.filesChanged = changed;
		entry.createdFiles = entry.createdFiles.filter(file =>
			changed.includes(file),
		);
		await this.saveIndex(index);
		return this.toMeta(entry);
	}

	async list(): Promise<TimelineEntryMeta[]> {
		const index = await this.loadIndex();
		return index.entries.map(entry => this.toMeta(entry));
	}

	/**
	 * Read-only: the contents `filePath` had just before the checkpoint's tool
	 * call. Only paths the checkpoint recorded are read, so this cannot be used
	 * to read arbitrary files; a path outside the workspace throws.
	 *
	 * Binary files are never recorded (see `snapshotPaths`), so they come back
	 * as `unavailable` along with any other path the checkpoint does not hold.
	 * So does a before-image that is not valid UTF-8: the result is text, and
	 * a client that wrote back a lossy decode would corrupt the file.
	 */
	async readBefore(
		checkpointId: string,
		filePath: string,
	): Promise<TimelineBeforeImage> {
		const relativePath = this.toRelativePath(filePath);
		if (!relativePath) {
			throw new Error(`Path is outside the workspace: '${filePath}'`);
		}

		const index = await this.loadIndex();
		const entry = index.entries.find(
			candidate => candidate.id === checkpointId,
		);
		if (!entry) {
			return {
				kind: 'unavailable',
				reason: 'The checkpoint no longer exists (reverted or pruned)',
			};
		}
		if (!entry.filesChanged.includes(relativePath)) {
			return {
				kind: 'unavailable',
				reason:
					'The checkpoint holds no before-image for this path (it is not part of the checkpoint, or it is binary)',
			};
		}
		if (entry.createdFiles.includes(relativePath)) {
			return {kind: 'created'};
		}

		// The index is user-writable JSON on disk, and `entry.id` becomes part of
		// a path below. Only an id this manager could have generated may do that.
		if (!ENTRY_ID_PATTERN.test(entry.id)) {
			notifyWarning('Ignoring unsafe checkpoint id in timeline index', true, {
				context: {checkpointId: entry.id},
			});
			return {
				kind: 'unavailable',
				reason: 'The checkpoint has an invalid id in the timeline index',
			};
		}

		let saved: Buffer;
		try {
			const filesDir = this.entryFilesDir(entry.id);
			const filePathOnDisk = path.join(filesDir, relativePath); // nosemgrep
			saved = await fs.readFile(filePathOnDisk);
		} catch {
			return {
				kind: 'unavailable',
				reason: 'The saved before-image is missing',
			};
		}

		const content = decodeUtf8(saved);
		if (content === null) {
			return {
				kind: 'unavailable',
				reason: 'The saved before-image is not valid UTF-8 text',
			};
		}
		return {kind: 'text', content};
	}

	async capture(
		input: TimelineCaptureInput,
	): Promise<TimelineEntryMeta | null> {
		// A `/rewind` point exists even when the prompt changed nothing: the
		// conversation still needs restoring. Tool checkpoints keep requiring a
		// file, so an ACP capture with no paths stays a no-op.
		if (input.files.size === 0 && !input.promptText) {
			return null;
		}

		await this.ensureDir();
		const index = await this.loadIndex();

		const createdFiles: string[] = [];
		const existing = new Map<string, Buffer>();

		for (const [relative, content] of input.files) {
			const normalized = this.toRelativePath(relative);
			if (!normalized) {
				continue;
			}
			if (content === null) {
				createdFiles.push(normalized);
			} else {
				existing.set(normalized, content);
			}
		}

		if (createdFiles.length === 0 && existing.size === 0 && !input.promptText) {
			return null;
		}

		const executableFiles = [...existing.keys()].filter(file =>
			this.executablePaths.has(file),
		);
		const id = crypto.randomUUID();
		const entry: TimelineIndexEntry = {
			id,
			seq: index.nextSeq,
			toolCallId: input.toolCallId,
			toolName: input.toolName,
			title: input.title,
			timestamp: new Date().toISOString(),
			truncateToMessageIndex: input.truncateToMessageIndex,
			filesChanged: [...existing.keys(), ...createdFiles],
			createdFiles,
			...(input.turnId ? {turnId: input.turnId} : {}),
			...(input.promptText ? {promptText: input.promptText} : {}),
			...(input.messageId ? {messageId: input.messageId} : {}),
			...(executableFiles.length > 0 ? {executableFiles} : {}),
			...(input.finished
				? {after: await this.statesAfter([...existing.keys(), ...createdFiles])}
				: {}),
		};

		if (existing.size > 0) {
			const filesDir = this.entryFilesDir(id);
			await fs.mkdir(filesDir, {recursive: true});
			for (const [relativePath, content] of existing) {
				const filePath = path.join(filesDir, relativePath); // nosemgrep
				await fs.mkdir(path.dirname(filePath), {recursive: true});
				await fs.writeFile(filePath, content);
			}
		}

		index.entries.push(entry);
		index.nextSeq += 1;
		await this.pruneOldest(index);
		await this.saveIndex(index);

		return this.toMeta(entry);
	}

	/**
	 * The files reverting to `checkpointId` would write and delete, computed
	 * without touching the workspace so the picker can ask first.
	 *
	 * Entries are walked oldest-first: the first entry that mentions a path
	 * decides whether it is restored or deleted, because `revertTo` applies
	 * them newest-first and the oldest before-image is the one left on disk.
	 *
	 * A path goes to `keep` instead when something other than the agent may have
	 * changed it, either since the agent's last call or between two of them:
	 * restoring or deleting it would destroy work no checkpoint holds.
	 */
	async describeRevert(checkpointId: string): Promise<TimelineRevertPlan> {
		const index = await this.loadIndex();
		const found = index.entries.findIndex(entry => entry.id === checkpointId);
		if (found === -1) {
			throw new Error(`Timeline checkpoint '${checkpointId}' does not exist`);
		}

		const targetIndex = this.expandToTurnStart(index, found);
		const byPath = new Map<string, TimelineIndexEntry[]>();
		for (const entry of index.entries.slice(targetIndex)) {
			for (const filePath of entry.filesChanged) {
				const touching = byPath.get(filePath);
				if (touching) touching.push(entry);
				else byPath.set(filePath, [entry]);
			}
		}

		const restore: string[] = [];
		const remove: string[] = [];
		const keep: TimelineKeptFile[] = [];
		for (const [filePath, touching] of byPath) {
			const action = touching[0].createdFiles.includes(filePath)
				? 'delete'
				: 'restore';
			const reason = await this.foreignChange(filePath, touching);
			if (reason) keep.push({path: filePath, action, reason});
			else if (action === 'delete') remove.push(filePath);
			else restore.push(filePath);
		}

		return {restore, remove, keep};
	}

	/**
	 * Whether reverting `touching` (every entry that changed `filePath`, oldest
	 * first) could discard a change the agent did not make. Each entry must start
	 * from what the previous one left, and the disk must still hold what the last
	 * one left.
	 */
	private async foreignChange(
		filePath: string,
		touching: TimelineIndexEntry[],
	): Promise<TimelineKeptFile['reason'] | null> {
		const current = await this.currentState(filePath);
		// Already as the revert would leave it: nothing to lose.
		if (
			current !== undefined &&
			current === (await this.beforeState(touching[0], filePath))
		) {
			return null;
		}

		let unknown = false;
		for (const [position, entry] of touching.entries()) {
			const left =
				entry.after && Object.hasOwn(entry.after, filePath)
					? entry.after[filePath]
					: undefined;
			const next = touching[position + 1];
			const found = next ? await this.beforeState(next, filePath) : current;
			if (left === undefined || found === undefined) unknown = true;
			else if (left !== found) return 'changed';
		}
		return unknown ? 'unknown' : null;
	}

	/**
	 * Revert, but leave every file that may hold someone else's work as it is.
	 * `overwrite` names the ones the user chose to overwrite anyway, or `'all'`.
	 */
	async revertKeepingChanges(
		checkpointId: string,
		overwrite: readonly string[] | 'all' = [],
	): Promise<TimelineRevertResult> {
		const {keep} = await this.describeRevert(checkpointId);
		return this.revertTo(
			checkpointId,
			overwrite === 'all'
				? []
				: keep.map(file => file.path).filter(file => !overwrite.includes(file)),
		);
	}

	/** Revert every entry from `checkpointId` on, leaving `keep` untouched. */
	async revertTo(
		checkpointId: string,
		keep: readonly string[] = [],
	): Promise<TimelineRevertResult> {
		const index = await this.loadIndex();
		const found = index.entries.findIndex(entry => entry.id === checkpointId);

		if (found === -1) {
			throw new Error(`Timeline checkpoint '${checkpointId}' does not exist`);
		}

		// One assistant turn can issue several tool calls, and the conversation
		// can only be truncated to the whole turn. Reverting just the second
		// call of a turn would erase the first call from history while leaving
		// its edits on disk, so widen the range to the start of the turn.
		// Entries from the same turn share a `turnId`; older entries without
		// one fall back to the truncation index.
		const targetIndex = this.expandToTurnStart(index, found);

		const toRevert = index.entries.slice(targetIndex).reverse();
		const revertedTo = this.toMeta(toRevert[toRevert.length - 1]);
		const keepSet = new Set(keep);
		const filesRestored: string[] = [];
		const filesFailed: string[] = [];
		// Retryable failures keyed by entry, so snapshots for blocked writes or
		// deletes survive for a later retry instead of being discarded (#2915).
		const retryableByEntry = new Map<TimelineIndexEntry, Set<string>>();

		for (const entry of toRevert) {
			const result = await this.restoreEntry(entry, keepSet);
			filesRestored.push(...result.restored);
			filesFailed.push(...result.failed);

			// Entries run newest-first, so once an older entry succeeds on a
			// path, the file is already at an earlier state and any newer
			// entry's failure on that path is superseded.
			for (const pending of retryableByEntry.values()) {
				for (const restoredPath of result.restored) {
					pending.delete(restoredPath);
				}
			}

			if (result.retryableFailed.length > 0) {
				retryableByEntry.set(entry, new Set(result.retryableFailed));
			}
		}

		// Narrow retained entries to only their retryable-failed paths so a
		// retry never replays already-restored or kept files. Keep a prompt
		// marker when a tool checkpoint under it is retained so `/rewind` can
		// still list and retry that prompt.
		const retainedReversed: TimelineIndexEntry[] = [];
		const dirsToRemove: string[] = [];
		let hasRetainedSincePrompt = false;

		for (const entry of toRevert) {
			const retryable = retryableByEntry.get(entry);
			const isPromptMarker = typeof entry.promptText === 'string';
			if (retryable && retryable.size > 0) {
				retainedReversed.push(this.narrowEntry(entry, retryable));
				hasRetainedSincePrompt = !isPromptMarker;
			} else if (isPromptMarker && hasRetainedSincePrompt) {
				retainedReversed.push(this.narrowEntry(entry, new Set()));
				hasRetainedSincePrompt = false;
				dirsToRemove.push(entry.id);
			} else {
				dirsToRemove.push(entry.id);
			}
		}

		index.entries = [
			...index.entries.slice(0, targetIndex),
			...retainedReversed.reverse(),
		];
		await this.saveIndex(index);

		for (const id of dirsToRemove) {
			await this.removeEntryDir(id);
		}

		return {
			revertedTo,
			filesRestored: [...new Set(filesRestored)],
			filesFailed: [...new Set(filesFailed)],
			filesKept: [...keep],
		};
	}

	/**
	 * Drop `checkpointId` and every entry after it without restoring files.
	 * Used when only the conversation is rewound. Matching on the entry's
	 * position rather than a message index keeps this correct after compaction
	 * renumbers the history.
	 */
	async truncateFrom(checkpointId: string): Promise<void> {
		const index = await this.loadIndex();
		const found = index.entries.findIndex(entry => entry.id === checkpointId);
		if (found === -1) return;

		const removed = index.entries.slice(found);
		index.entries = index.entries.slice(0, found);
		await this.saveIndex(index);

		for (const entry of removed) {
			await this.removeEntryDir(entry.id);
		}
	}

	async clear(): Promise<void> {
		this.index = {
			nextSeq: 1,
			entries: [],
		};

		if (existsSync(this.timelineDir)) {
			await fs.rm(this.timelineDir, {
				recursive: true,
				force: true,
			});
		}
		// The rm above deleted the `.lock` file along with the directory,
		// so our in-memory claim is void. Reset it so the next `ensureDir`
		// re-acquires instead of early-returning into a no-op refresh.
		this.lockHeld = false;
	}

	/**
	 * Drop every checkpoint whose `truncateToMessageIndex` is at or beyond
	 * `messageIndex`. Used by `AcpAgent.retryTurn` so timeline entries from
	 * tool calls that ran inside the retried turn do not linger and offer
	 * themselves for revert after the conversation has moved past them.
	 */
	async truncateAfter(messageIndex: number): Promise<void> {
		const index = await this.loadIndex();
		const kept = index.entries.filter(
			entry => entry.truncateToMessageIndex < messageIndex,
		);
		const removed = index.entries.filter(
			entry => entry.truncateToMessageIndex >= messageIndex,
		);
		if (removed.length === 0) return;
		index.entries = kept;
		await this.saveIndex(index);
		for (const entry of removed) {
			await this.removeEntryDir(entry.id);
		}
	}

	/**
	 * Index of the first checkpoint belonging to the same assistant turn as
	 * `entryIndex`.
	 *
	 * Grouped by `turnId`, not `truncateToMessageIndex`: compaction renumbers
	 * the history, and a later prompt's index can then equal an earlier
	 * prompt's last tool checkpoint. Matching on the index would widen the
	 * later rewind over the earlier prompt's files. Checkpoints recorded before
	 * `turnId` existed fall back to the index, which is all they carry.
	 */
	private expandToTurnStart(index: TimelineIndex, entryIndex: number): number {
		const entry = index.entries[entryIndex];
		const turnId = entry.turnId;
		let start = entryIndex;

		while (start > 0) {
			const previous = index.entries[start - 1];
			const sameTurn =
				turnId !== undefined
					? previous.turnId === turnId
					: previous.turnId === undefined &&
						previous.truncateToMessageIndex === entry.truncateToMessageIndex;
			if (!sameTurn) break;
			start -= 1;
		}

		return start;
	}

	/**
	 * Narrow a retained entry to only its retryable-failed paths. Dropping
	 * restored, kept and permanently failed paths prevents a retry from
	 * replaying them, while preserving `after` fingerprints for the remaining
	 * paths so `describeRevert` can still distinguish user edits on retry.
	 */
	private narrowEntry(
		entry: TimelineIndexEntry,
		paths: ReadonlySet<string>,
	): TimelineIndexEntry {
		const filesChanged = entry.filesChanged.filter(file => paths.has(file));
		const createdFiles = entry.createdFiles.filter(file => paths.has(file));
		const executableFiles = entry.executableFiles?.filter(file =>
			paths.has(file),
		);
		const after = entry.after
			? Object.fromEntries(
					Object.entries(entry.after).filter(([file]) => paths.has(file)),
				)
			: undefined;

		const narrowed: TimelineIndexEntry = {
			...entry,
			filesChanged,
			createdFiles,
		};
		if (executableFiles && executableFiles.length > 0) {
			narrowed.executableFiles = executableFiles;
		} else {
			delete narrowed.executableFiles;
		}
		if (after && Object.keys(after).length > 0) {
			narrowed.after = after;
		} else {
			delete narrowed.after;
		}
		return narrowed;
	}

	private async restoreEntry(
		entry: TimelineIndexEntry,
		keep: ReadonlySet<string>,
	): Promise<{
		restored: string[];
		failed: string[];
		retryableFailed: string[];
	}> {
		const restored: string[] = [];
		const failed: string[] = [];
		// Failures that still have recovery data (a readable snapshot or a
		// created-file deletion) can succeed once the workspace obstacle is
		// cleared. Unsafe paths and missing/unreadable snapshots are permanent:
		// retaining them would strand an entry that can never succeed.
		const retryableFailed: string[] = [];
		const created = new Set(entry.createdFiles);
		const snapshots = new Map<string, Buffer>();
		const filesDir = this.entryFilesDir(entry.id);

		for (const indexedPath of entry.filesChanged) {
			if (keep.has(indexedPath)) continue;
			// The index is user-writable JSON on disk. Re-validate every path
			// before it reaches a write or an unlink, rather than trusting the
			// normalisation that happened at capture time.
			const relativePath = this.toRelativePath(indexedPath);
			if (!relativePath || relativePath !== indexedPath) {
				failed.push(indexedPath);
				notifyWarning('Ignoring unsafe path in timeline index', true, {
					context: {relativePath: indexedPath},
				});
				continue;
			}

			if (created.has(relativePath)) {
				try {
					await this.fileSnapshotService.deleteFile(relativePath);
					restored.push(relativePath);
				} catch (error) {
					failed.push(relativePath);
					retryableFailed.push(relativePath);
					notifyWarning('Could not delete created timeline file', true, {
						context: {
							relativePath,
							error: formatError(error),
						},
					});
				}
				continue;
			}

			try {
				const filePath = path.join(filesDir, relativePath); // nosemgrep
				const content = await fs.readFile(filePath);

				snapshots.set(relativePath, content);
			} catch (error) {
				failed.push(relativePath);
				notifyWarning('Could not load timeline file snapshot', true, {
					context: {
						relativePath,
						error: formatError(error),
					},
				});
			}
		}

		if (snapshots.size > 0) {
			// Per-path results: a failure part way must report what already
			// landed, not discard the whole batch.
			const result = await this.fileSnapshotService.restoreFilesDetailed(
				snapshots,
				entry.executableFiles,
			);
			restored.push(...result.restored);
			failed.push(...result.failed);
			retryableFailed.push(...result.failed);
		}

		return {restored, failed, retryableFailed};
	}

	private async pruneOldest(index: TimelineIndex): Promise<void> {
		while (index.entries.length > MAX_TIMELINE_ENTRIES) {
			const oldest = index.entries.shift();
			if (oldest) {
				await this.removeEntryDir(oldest.id);
			}
		}
	}

	private async removeEntryDir(id: string): Promise<void> {
		const dir = path.join(this.timelineDir, 'entries', id); // nosemgrep

		if (existsSync(dir)) {
			await fs.rm(dir, {
				recursive: true,
				force: true,
			});
		}
	}

	private entryFilesDir(id: string): string {
		return path.join(this.timelineDir, 'entries', id, 'files'); // nosemgrep
	}

	private toMeta(entry: TimelineIndexEntry): TimelineEntryMeta {
		return {
			id: entry.id,
			seq: entry.seq,
			toolCallId: entry.toolCallId,
			toolName: entry.toolName,
			title: entry.title,
			timestamp: entry.timestamp,
			truncateToMessageIndex: entry.truncateToMessageIndex,
			filesChanged: entry.filesChanged,
			createdFiles: entry.createdFiles,
			...(entry.turnId ? {turnId: entry.turnId} : {}),
			...(entry.promptText ? {promptText: entry.promptText} : {}),
			...(entry.messageId ? {messageId: entry.messageId} : {}),
		};
	}

	private async ensureDir(): Promise<void> {
		await ensureNanocoderGitignore(this.workspaceRoot);
		await this.pruneStaleSessions();

		// Try to acquire the session lock before any writes land. The
		// session directory may not exist yet, so mkdir is the safe path.
		if (!existsSync(this.timelineDir)) {
			await fs.mkdir(this.timelineDir, {recursive: true});
		}
		await this.tryAcquireSessionLock();
		await this.touchSessionDir();
	}

	/**
	 * Refresh the session directory's mtime so it stays out of both the
	 * age-based and the count-based prune windows. utimes is a single
	 * syscall and never throws on a directory we just created.
	 */
	private async touchSessionDir(): Promise<void> {
		try {
			const now = new Date();
			await fs.utimes(this.timelineDir, now, now);
		} catch {
			// Best-effort: a stale mtime may let pruning take this
			// session out of rotation, but the live-lock check below
			// still prevents the directory from being deleted out
			// from under us.
		}
	}

	/**
	 * Drop before-images left behind by sessions that were never cleared or
	 * deleted. Without this the timeline root grows without bound inside the
	 * user's workspace. Runs at most once per manager, and never removes the
	 * session this manager owns.
	 */
	private async pruneStaleSessions(): Promise<void> {
		if (this.prunedStaleSessions) {
			return;
		}
		this.prunedStaleSessions = true;

		try {
			const names = await fs.readdir(this.timelineRoot);
			const others: Array<{dir: string; mtimeMs: number}> = [];

			for (const name of names) {
				const dir = path.join(this.timelineRoot, name); // nosemgrep

				if (dir === this.timelineDir) {
					continue;
				}

				const stats = await fs.stat(dir);

				if (stats.isDirectory()) {
					others.push({
						dir,
						mtimeMs: stats.mtimeMs,
					});
				}
			}

			const cutoff = Date.now() - MAX_TIMELINE_SESSION_AGE_MS;

			// Newest first, so the slice past the cap is the oldest sessions.
			others.sort((a, b) => b.mtimeMs - a.mtimeMs);

			const stale = others.filter(
				(entry, position) =>
					entry.mtimeMs < cutoff || position >= MAX_TIMELINE_SESSIONS,
			);

			for (const entry of stale) {
				// An active session may have stale mtimeMs (mid-tool-call
				// with no recent capture) but still be writing. Probe its
				// lockfile before removing the directory.
				const lockInfo = await isTimelineLockLive(entry.dir);
				if (lockInfo.live) {
					continue;
				}
				await fs.rm(entry.dir, {
					recursive: true,
					force: true,
				});
			}
		} catch {
			// The root may not exist yet, or may not be readable. Pruning is
			// housekeeping; never let it block a capture.
		}
	}

	private indexPath(): string {
		return path.join(this.timelineDir, 'timeline.json'); // nosemgrep
	}

	private async loadIndex(): Promise<TimelineIndex> {
		if (this.index) {
			return this.index;
		}

		const indexPath = this.indexPath();

		if (!existsSync(indexPath)) {
			this.index = {
				nextSeq: 1,
				entries: [],
			};
			return this.index;
		}

		try {
			const raw = await fs.readFile(indexPath, 'utf-8');
			const parsed = JSON.parse(raw) as TimelineIndex;

			if (
				!Array.isArray(parsed.entries) ||
				typeof parsed.nextSeq !== 'number'
			) {
				throw new Error('Invalid timeline index');
			}

			this.index = parsed;
			return this.index;
		} catch (error) {
			notifyWarning('Could not read timeline index, starting empty', true, {
				context: {
					error: formatError(error),
				},
			});

			this.index = {
				nextSeq: 1,
				entries: [],
			};

			return this.index;
		}
	}

	private async saveIndex(index: TimelineIndex): Promise<void> {
		this.index = index;
		await this.ensureDir();
		try {
			// The index is the session's only record of its checkpoints, so a
			// torn write must never replace a readable index with a truncated
			// one. This covers process death mid-save; rename without fsync
			// does not cover power loss.
			await atomicWriteFile(this.indexPath(), JSON.stringify(index, null, 2));
		} catch (error) {
			// The rename either never ran or failed before replacing the live
			// file, so the previous on-disk index is still the source of truth.
			// Drop the unpersisted cache entry or later reads would report
			// checkpoints that were never saved.
			this.index = null;
			await this.loadIndex();
			throw error;
		}
	}

	private assertSafeId(id: string): void {
		if (!id || id.length > 100 || id.includes('..') || id.startsWith('.')) {
			throw new Error(`Invalid timeline session id: '${id}'`);
		}

		if (/[<>:"/\\|?*]/.test(id)) {
			throw new Error(`Invalid timeline session id: '${id}'`);
		}
	}
}
