import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
	type ArtifactManager,
	artifactManager,
} from '@/artifacts/artifact-manager';
import {getAppConfig} from '@/config/index';
import {MAX_SESSION_NAME_LENGTH} from '@/constants';
import {isValidSessionId} from '@/session/session-id';
import {forkTitle} from '@/session/session-merge';
import {getSessionsDirectory} from '@/session/session-paths';
import {
	isValidSession,
	isValidSessionMetadata,
} from '@/session/session-validation';
import type {Message} from '@/types/core';
import {atomicWriteFile, renameWithRetry} from '@/utils/fs/atomic-write';
import {withExclusiveLock} from '@/utils/fs/exclusive-file-lock';
import {normalizeForCompare} from '@/utils/fs/path-validation';

export interface Session {
	id: string;
	title: string;
	createdAt: string;
	lastAccessedAt: string;
	messageCount: number;
	provider: string;
	model: string;
	workingDirectory: string;
	messages: Message[];
	/** True once a user has explicitly renamed this session, so autosave's
	 * auto-derived title (from the latest message) stops overwriting it. */
	titleManuallySet?: boolean;
	/** True once the background titler has named this session, so the
	 * heuristic title stops overwriting it and we never re-generate. */
	titleGenerated?: boolean;
	/** Set by a client that still references this session. Retention (age and
	 * count limits) leaves it alone; an explicit delete still removes it. */
	pinned?: boolean;
	/** `run` when `nanocoder run` created the session. `run --continue` and
	 * `run --resume last|<index>` only pick such sessions, so a script never
	 * takes over a chat the TUI may have open. The TUI clears it on save. */
	source?: 'run';
	/** Session this one was forked from, if any. Survives the parent being
	 * deleted so the history list can still say where the fork came from. */
	parentId?: string;
}

export interface SessionMetadata {
	id: string;
	title: string;
	createdAt: string;
	lastAccessedAt: string;
	messageCount: number;
	provider: string;
	model: string;
	workingDirectory: string;
	titleManuallySet?: boolean;
	titleGenerated?: boolean;
	pinned?: boolean;
	source?: 'run';
	parentId?: string;
}

/** Distinguishes a missing session file from a corrupt one and from a transient read failure. */
export type SessionReadResult =
	| {ok: true; session: Session}
	| {ok: false; reason: 'missing'}
	| {ok: false; reason: 'corrupt'; filePath: string; error: unknown}
	| {ok: false; reason: 'unreadable'; filePath: string; error: unknown};

export function formatCorruptSessionMessage(filePath: string): string {
	return `Session file is unreadable: ${filePath}`;
}

/**
 * Thrown when a manager tries to save a session that another process changed
 * after this manager last read it. Overwriting would silently discard the
 * other process's messages, so the caller must reload or explicitly recover.
 */
export class SessionSaveConflictError extends Error {
	constructor(readonly sessionId: string) {
		super(
			`Session "${sessionId}" changed on disk since it was read; refusing to overwrite the newer version.`,
		);
		this.name = 'SessionSaveConflictError';
	}
}

function fileVersionFromStats(stats: {
	dev: bigint;
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
}): string {
	return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(
		':',
	);
}

async function getFileVersion(filePath: string): Promise<string | null> {
	try {
		const stats = await fs.stat(filePath, {bigint: true});
		return fileVersionFromStats(stats);
	} catch (error) {
		if (isEnoent(error)) return null;
		throw error;
	}
}

function isEnoent(error: unknown): boolean {
	return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

function toSessionMetadata(session: Session): SessionMetadata {
	return {
		id: session.id,
		title: session.title,
		createdAt: session.createdAt,
		lastAccessedAt: session.lastAccessedAt,
		messageCount: session.messageCount,
		provider: session.provider,
		model: session.model,
		workingDirectory: session.workingDirectory,
		titleManuallySet: session.titleManuallySet,
		titleGenerated: session.titleGenerated,
		pinned: session.pinned,
		source: session.source,
		parentId: session.parentId,
	};
}

export class SessionManager {
	private sessionsDir!: string;
	private sessionsIndexPath!: string;
	private initialized = false;
	/** Serializes read-modify-write of sessions.json within this process. Other processes are kept out by the lock file in withIndexLock. */
	private indexWriteLock: Promise<void> = Promise.resolve();
	/**
	 * Version of each session file this manager last read, created or wrote.
	 * The metadata fast path deliberately does not refresh it: an autosave
	 * based on stale in-memory messages must still detect a concurrent writer.
	 */
	private knownFileVersions = new Map<string, string>();
	/** Optional explicit directory override (used by tests). */
	private readonly overrideDir?: string;

	constructor(
		sessionsDir?: string,
		private readonly artifacts: ArtifactManager = artifactManager,
	) {
		this.overrideDir = sessionsDir;
	}

	private resolveSessionsDir(): void {
		if (this.overrideDir) {
			this.sessionsDir = this.overrideDir;
			this.sessionsIndexPath = path.join(this.sessionsDir, 'sessions.json');
			return;
		}

		this.sessionsDir = getSessionsDirectory(getAppConfig().sessions?.directory);
		this.sessionsIndexPath = path.join(this.sessionsDir, 'sessions.json');
	}

	async initialize(): Promise<void> {
		if (this.initialized) return;

		this.resolveSessionsDir();

		try {
			await fs.mkdir(this.sessionsDir, {recursive: true, mode: 0o700});
			await fs.chmod(this.sessionsDir, 0o700);
			await this.withIndexLock(() => this.reconcileIndex());

			this.initialized = true;

			// Perform cleanup of old sessions if configured
			await this.cleanupOldSessions();
		} catch (error) {
			console.error('Failed to initialize session directory:', error);
			throw error;
		}
	}

	async createSession(
		sessionData: Omit<Session, 'id' | 'createdAt' | 'lastAccessedAt'> & {
			id?: string;
		},
	): Promise<Session> {
		// A caller-supplied id is used verbatim as a path segment, so validate it
		// rather than trusting it. Anything unexpected falls back to a fresh id
		// instead of reaching path.join().
		const sessionId =
			sessionData.id && isValidSessionId(sessionData.id)
				? sessionData.id
				: crypto.randomUUID();
		const timestamp = new Date().toISOString();

		const session = await this.withIndexLock(async () => {
			const sessions = await this.readIndex();
			// Autosave recreates the live session under its own id when the file
			// cannot be read. The index entry is then all that is left of the
			// pin, the creation time, a title the user or the titler chose and
			// the fork's parent, so keep them instead of resetting them.
			// A value the caller passes still wins.
			const existing = sessions.find(s => s.id === sessionId);
			const keepExistingTitle =
				existing !== undefined &&
				!sessionData.titleManuallySet &&
				!sessionData.titleGenerated &&
				(existing.titleManuallySet || existing.titleGenerated);

			const created: Session = {
				id: sessionId,
				title: keepExistingTitle ? existing.title : sessionData.title,
				createdAt: existing?.createdAt ?? timestamp,
				lastAccessedAt: timestamp,
				messageCount: sessionData.messageCount,
				provider: sessionData.provider,
				model: sessionData.model,
				workingDirectory: sessionData.workingDirectory,
				messages: sessionData.messages,
				titleManuallySet: keepExistingTitle
					? existing.titleManuallySet
					: sessionData.titleManuallySet,
				titleGenerated: keepExistingTitle
					? existing.titleGenerated
					: sessionData.titleGenerated,
				pinned: sessionData.pinned ?? existing?.pinned,
				source: sessionData.source,
				parentId: sessionData.parentId ?? existing?.parentId,
			};

			// createSession is also the intentional recovery path for a missing or
			// quarantined file, so it replaces any version known to this manager.
			await this.writeSessionLocked(created, sessions, {
				allowOverwrite: true,
			});
			return created;
		});

		await this.enforceSessionLimits();
		return session;
	}

	/**
	 * The version of the session file this manager last read or wrote. A caller
	 * that keeps the messages in memory remembers it as the version they are based
	 * on, because any later read moves this one on.
	 */
	knownVersion(sessionId: string): string | undefined {
		return this.knownFileVersions.get(sessionId);
	}

	/** The version of the session file on disk now, or null when it is gone. */
	async versionOnDisk(sessionId: string): Promise<string | null> {
		if (!isValidSessionId(sessionId)) return null;
		return getFileVersion(path.join(this.sessionsDir, `${sessionId}.json`)); // nosemgrep
	}

	/**
	 * Save a session. Throws SessionSaveConflictError when the file on disk is not
	 * the version the save is based on: `basedOn`, or else the last one this
	 * manager saw.
	 */
	async saveSession(session: Session, basedOn?: string): Promise<void> {
		if (!isValidSessionId(session.id)) {
			throw new Error(`Invalid session ID: ${session.id}`);
		}

		// File write and index update happen together under the lock
		// to prevent orphaned files if the process dies between them.
		await this.withIndexLock(async () => {
			// Capture the version before reading/rebuilding the index: an index
			// rebuild reads session files and must not refresh the base for this
			// save. Same-process queued saves run one at a time and see the version
			// written by the previous save.
			const expectedVersion = basedOn ?? this.knownFileVersions.get(session.id);
			const sessions = await this.readIndex();
			await this.writeSessionLocked(session, sessions, {expectedVersion});
		});
	}

	/** Write the session file and its index entry. Caller holds the index lock. */
	private async writeSessionLocked(
		session: Session,
		sessions: SessionMetadata[],
		options: {allowOverwrite?: boolean; expectedVersion?: string} = {},
	): Promise<void> {
		const sessionFilePath = path.join(this.sessionsDir, `${session.id}.json`);

		if (!options.allowOverwrite && options.expectedVersion !== undefined) {
			const currentVersion = await getFileVersion(sessionFilePath);
			if (currentVersion !== options.expectedVersion) {
				throw new SessionSaveConflictError(session.id);
			}
		}

		// Write session file atomically
		await atomicWriteFile(sessionFilePath, JSON.stringify(session, null, 2), {
			mode: 0o600,
		});

		const savedVersion = await getFileVersion(sessionFilePath);
		if (savedVersion) {
			this.knownFileVersions.set(session.id, savedVersion);
		} else {
			this.knownFileVersions.delete(session.id);
		}

		await this.writeIndexEntryLocked(toSessionMetadata(session), sessions);
	}

	/** Replace or add one session's index entry. Caller holds the index lock. */
	private async writeIndexEntryLocked(
		sessionMetadata: SessionMetadata,
		sessions: SessionMetadata[],
	): Promise<void> {
		const existingSessionIndex = sessions.findIndex(
			s => s.id === sessionMetadata.id,
		);

		if (existingSessionIndex >= 0) {
			sessions[existingSessionIndex] = sessionMetadata;
		} else {
			sessions.push(sessionMetadata);
		}

		await atomicWriteFile(
			this.sessionsIndexPath,
			JSON.stringify(sessions, null, 2),
			{mode: 0o600},
		);
	}

	/** Read the index file (internal helper — not locked). */
	private async readIndex(): Promise<SessionMetadata[]> {
		try {
			const data = await fs.readFile(this.sessionsIndexPath, 'utf-8');
			const parsed: unknown = JSON.parse(data);
			if (!Array.isArray(parsed)) return this.rebuildIndex();
			const valid = parsed.filter(isValidSessionMetadata);
			if (valid.length === 0 && parsed.length > 0) {
				// Index had entries but none were valid — try recovery
				return this.rebuildIndex();
			}
			return valid;
		} catch (_error) {
			return this.rebuildIndex();
		}
	}

	/**
	 * Rebuild the index by scanning session files on disk.
	 * Called when the index is corrupt, or empty despite files existing. A
	 * missing or incomplete index is repaired at startup by reconcileIndex.
	 */
	private async rebuildIndex(): Promise<SessionMetadata[]> {
		try {
			const entries = await fs.readdir(this.sessionsDir);
			const sessionFiles = entries.filter(
				e => e.endsWith('.json') && e !== 'sessions.json',
			);
			if (sessionFiles.length === 0) return [];

			const metadata: SessionMetadata[] = [];
			for (const file of sessionFiles) {
				try {
					const filePath = path.join(this.sessionsDir, file);
					const data = await fs.readFile(filePath, 'utf-8');
					const parsed: unknown = JSON.parse(data);
					// A file whose inner id differs from its name could never be
					// loaded under the listed id, so it is not indexed.
					if (
						isValidSession(parsed) &&
						parsed.id === file.slice(0, -'.json'.length)
					) {
						metadata.push(toSessionMetadata(parsed));
					}
				} catch (_fileError) {
					// Skip unreadable files
				}
			}

			// Persist rebuilt index
			if (metadata.length > 0) {
				await atomicWriteFile(
					this.sessionsIndexPath,
					JSON.stringify(metadata, null, 2),
					{mode: 0o600},
				);
			}

			return metadata;
		} catch (_error) {
			return [];
		}
	}

	/**
	 * Bring sessions.json back in line with the session files on disk.
	 *
	 * readIndex trusts any index that parses, so an entry it lost - two
	 * processes saving at once before the index had a cross-process lock, a
	 * deleted index, a crash - stayed lost: the session file was on disk, but
	 * resume, retention and pruning never saw it. Runs once per process at
	 * startup, under the index lock. Indexes valid session files the index is
	 * missing, drops entries whose file is gone, and creates the index if it
	 * does not exist. Only the unindexed files are read.
	 */
	private async reconcileIndex(): Promise<void> {
		const indexExists = await fs.access(this.sessionsIndexPath).then(
			() => true,
			() => false,
		);
		const indexed = indexExists ? await this.readIndex() : [];
		const onDisk = await this.listSessionFileIds();

		const indexedIds = new Set(indexed.map(s => s.id));
		const kept = indexed.filter(s => onDisk.has(s.id));
		const recovered: SessionMetadata[] = [];
		for (const id of onDisk) {
			if (indexedIds.has(id)) continue;
			const session = await this.readSession(id);
			if (session && session.id === id)
				recovered.push(toSessionMetadata(session));
		}

		if (
			indexExists &&
			recovered.length === 0 &&
			kept.length === indexed.length
		) {
			return;
		}

		await atomicWriteFile(
			this.sessionsIndexPath,
			JSON.stringify([...kept, ...recovered], null, 2),
			{mode: 0o600},
		);
	}

	/** Ids of the session files in the sessions directory. */
	private async listSessionFileIds(): Promise<Set<string>> {
		const ids = new Set<string>();
		for (const entry of await fs.readdir(this.sessionsDir)) {
			if (!entry.endsWith('.json') || entry === 'sessions.json') continue;
			const id = entry.slice(0, -'.json'.length);
			if (isValidSessionId(id)) ids.add(id);
		}
		return ids;
	}

	/**
	 * Delete artifact directories with no surviving session.
	 *
	 * Runs at startup regardless of the autosave setting. With autosave off no
	 * session file is ever written, so nothing else would ever reclaim these
	 * directories; with autosave on, every `/clear` retires a session id and
	 * only the persisted ones are kept.
	 *
	 * The startup caller fires this before anything has initialized the
	 * manager, and with autosave off nothing ever does. So the sessions
	 * directory is resolved here, read-only: no directory is created, no index
	 * is rewritten and retention does not run. A store that exists but cannot
	 * be read keeps every artifact directory, because treating every saved
	 * session as unknown would delete their plans, tasks and walkthroughs.
	 *
	 * Best-effort: any failure is swallowed, since reclaiming disk must never
	 * block or crash startup.
	 */
	async cleanupOrphanedArtifacts(liveSessionId?: string): Promise<void> {
		try {
			const known = await this.knownSessionIds();
			if (!known) return;
			if (liveSessionId) known.add(liveSessionId);
			await this.artifacts.cleanupOrphanedSessions(known);
		} catch {
			// Never let artifact housekeeping break startup.
		}
	}

	/**
	 * Ids of every saved session: the session files on disk plus anything the
	 * index lists, so neither a lost index entry nor a stray one decides alone.
	 * An empty set when there is no sessions directory (nothing was ever
	 * saved), and null when the store exists but cannot be read.
	 */
	private async knownSessionIds(): Promise<Set<string> | null> {
		if (!this.sessionsIndexPath) this.resolveSessionsDir();

		let known: Set<string>;
		try {
			known = await this.listSessionFileIds();
		} catch (error) {
			return isEnoent(error) ? new Set() : null;
		}

		try {
			const parsed: unknown = JSON.parse(
				await fs.readFile(this.sessionsIndexPath, 'utf-8'),
			);
			if (Array.isArray(parsed)) {
				for (const entry of parsed.filter(isValidSessionMetadata)) {
					known.add(entry.id);
				}
			}
		} catch {
			// No usable index: the session files on disk already name every
			// saved session.
		}
		return known;
	}

	async listSessions(options?: {
		workingDirectory?: string;
	}): Promise<SessionMetadata[]> {
		const sessions = await this.readIndex();
		if (options?.workingDirectory) {
			const normalized = normalizeForCompare(options.workingDirectory);
			return sessions.filter(
				s =>
					s.workingDirectory !== '' &&
					normalizeForCompare(s.workingDirectory) === normalized,
			);
		}
		return sessions;
	}

	/** Read a session from disk without updating lastAccessedAt (no write). */
	async readSession(sessionId: string): Promise<Session | null> {
		const result = await this.readSessionResult(sessionId);
		return result.ok ? result.session : null;
	}

	/**
	 * Like readSession, but lets callers tell a missing file apart from one that
	 * exists but cannot be read. Anything that may overwrite the file needs the
	 * difference so it can preserve the original first. A file that exists but
	 * is unreadable right now (EACCES, EMFILE, a sharing violation) is reported
	 * as 'unreadable', not 'corrupt', so a transient error never triggers a
	 * quarantine of otherwise healthy bytes.
	 */
	async readSessionResult(sessionId: string): Promise<SessionReadResult> {
		if (!isValidSessionId(sessionId)) return {ok: false, reason: 'missing'};

		const filePath = path.join(this.sessionsDir, `${sessionId}.json`);
		let data = '';
		let version: string | null = null;
		try {
			// A writer can atomically rename the file between readFile and stat.
			// Retry when the version changes around the read so the recorded
			// version always describes the bytes that were parsed.
			for (let attempt = 0; attempt < 3; attempt++) {
				const before = await getFileVersion(filePath);
				data = await fs.readFile(filePath, 'utf-8');
				const after = await getFileVersion(filePath);
				if (before === after && after !== null) {
					version = after;
					break;
				}
			}
			if (version === null) {
				throw new Error('Session file kept changing while it was being read');
			}
		} catch (error) {
			if (isEnoent(error)) return {ok: false, reason: 'missing'};
			return {ok: false, reason: 'unreadable', filePath, error};
		}

		try {
			const parsed: unknown = JSON.parse(data);
			if (!isValidSession(parsed)) {
				return {
					ok: false,
					reason: 'corrupt',
					filePath,
					error: new Error('Session file has invalid content'),
				};
			}
			this.knownFileVersions.set(sessionId, version);
			return {ok: true, session: parsed};
		} catch (error) {
			return {ok: false, reason: 'corrupt', filePath, error};
		}
	}

	/**
	 * One session's index entry, read without touching its session file. Null
	 * when the index has no entry for it. The entry holds every Session field
	 * except the messages, so a caller that already has the messages in memory
	 * can save without parsing what may be a very large file.
	 */
	async getSessionMetadata(sessionId: string): Promise<SessionMetadata | null> {
		if (!isValidSessionId(sessionId)) return null;
		const sessions = await this.readIndex();
		return sessions.find(s => s.id === sessionId) ?? null;
	}

	async loadSession(sessionId: string): Promise<Session | null> {
		const result = await this.readSessionResult(sessionId);
		if (!result.ok) return null;

		const readVersion = this.knownFileVersions.get(sessionId);
		const sessionFilePath = path.join(this.sessionsDir, `${sessionId}.json`); // nosemgrep

		// Record the access in the index only. Rewriting the whole session file
		// for one timestamp made resuming a large session slow; the file picks up
		// the new time on its next save. Until then, an index rebuilt from the
		// session files (rebuildIndex) falls back to the file's older time.
		const lastAccessedAt = await this.withIndexLock(async () => {
			const currentVersion = await getFileVersion(sessionFilePath);
			if (currentVersion === null) {
				this.knownFileVersions.delete(sessionId);
				return null;
			}

			const sessions = await this.readIndex();
			const existing = sessions.find(s => s.id === result.session.id);
			const accessedAt = new Date().toISOString();
			const accessedTime = Date.parse(accessedAt);

			if (existing) {
				// Update only lastAccessedAt on the locked index entry so
				// concurrent metadata updates (such as setPinned or rename)
				// are never overwritten with the pre-lock snapshot.
				const existingTime = Date.parse(existing.lastAccessedAt);
				const nextAccessedAt =
					Number.isFinite(existingTime) && existingTime > accessedTime
						? existing.lastAccessedAt
						: accessedAt;
				await this.writeIndexEntryLocked(
					{...existing, lastAccessedAt: nextAccessedAt},
					sessions,
				);
				return nextAccessedAt;
			}

			// The session file exists on disk but had no index entry. If the
			// file changed before we acquired the lock, re-read it so we index
			// the current metadata instead of the stale pre-lock snapshot.
			let metadataSource = result.session;
			if (readVersion !== undefined && currentVersion !== readVersion) {
				try {
					const freshData = await fs.readFile(sessionFilePath, 'utf-8');
					const parsed: unknown = JSON.parse(freshData);
					if (!isValidSession(parsed) || parsed.id !== sessionId) {
						return null;
					}
					metadataSource = parsed;
				} catch {
					// If the file disappeared or became unreadable mid-read, do
					// not write stale metadata into the index.
					return null;
				}
			}

			const sourceTime = Date.parse(metadataSource.lastAccessedAt);
			const nextAccessedAt =
				Number.isFinite(sourceTime) && sourceTime > accessedTime
					? metadataSource.lastAccessedAt
					: accessedAt;
			await this.writeIndexEntryLocked(
				{...toSessionMetadata(metadataSource), lastAccessedAt: nextAccessedAt},
				sessions,
			);
			return nextAccessedAt;
		});

		if (lastAccessedAt === null) return null;

		return {
			...result.session,
			lastAccessedAt,
		};
	}

	/** Persist a user-chosen title, marking it so autosave stops overwriting it. */
	async renameSession(
		sessionId: string,
		title: string,
	): Promise<Session | null> {
		const trimmed = title.trim();
		if (!trimmed) {
			throw new Error('Session name cannot be empty.');
		}
		if (trimmed.length > MAX_SESSION_NAME_LENGTH) {
			throw new Error(
				`Session name must be ${MAX_SESSION_NAME_LENGTH} characters or less.`,
			);
		}

		const session = await this.readSession(sessionId);
		if (!session) return null;

		const updatedSession: Session = {
			...session,
			title: trimmed,
			titleManuallySet: true,
			lastAccessedAt: new Date().toISOString(),
		};

		await this.saveSession(updatedSession);
		return updatedSession;
	}

	/** Mark or unmark a session as exempt from retention. */
	async setPinned(sessionId: string, pinned: boolean): Promise<Session | null> {
		const session = await this.readSession(sessionId);
		if (!session) return null;

		// Counted as access, so a session unpinned after a long time gets a
		// fresh retention window instead of expiring at the next startup.
		const updatedSession: Session = {
			...session,
			pinned: pinned || undefined,
			lastAccessedAt: new Date().toISOString(),
		};

		await this.saveSession(updatedSession);
		return updatedSession;
	}

	/**
	 * Copy a session's conversation into a new session that can diverge from
	 * the original. The original is left untouched and stays in /resume; the
	 * fork records `parentId` so the history list can show where it came from.
	 *
	 * The copied title is marked manually set: autosave derives titles from the
	 * first user message, which the fork shares with its parent, so without the
	 * flag the "(fork)" suffix would be overwritten on the next save.
	 */
	async forkSession(
		sessionId: string,
		options: {
			title?: string;
			/** Copy this conversation instead of the one on disk. */
			messages?: Message[];
		} = {},
	): Promise<Session | null> {
		const source = await this.readSession(sessionId);
		if (!source) return null;
		const messages = options.messages ?? source.messages;

		const requestedTitle = options.title?.trim();
		const title = requestedTitle || forkTitle(source.title);

		return this.createSession({
			title:
				title.length > MAX_SESSION_NAME_LENGTH
					? title.slice(0, MAX_SESSION_NAME_LENGTH)
					: title,
			messageCount: messages.length,
			provider: source.provider,
			model: source.model,
			workingDirectory: source.workingDirectory,
			messages: structuredClone(messages),
			titleManuallySet: true,
			parentId: source.id,
		});
	}

	async deleteSession(sessionId: string): Promise<void> {
		if (!isValidSessionId(sessionId)) {
			throw new Error(`Invalid session ID: ${sessionId}`);
		}

		const sessionFilePath = path.join(this.sessionsDir, `${sessionId}.json`);

		// Delete file — only ignore ENOENT
		try {
			await fs.unlink(sessionFilePath);
		} catch (error: unknown) {
			if (!isEnoent(error)) {
				throw error;
			}
		}

		this.knownFileVersions.delete(sessionId);

		// Update index — let errors propagate
		await this.withIndexLock(async () => {
			const sessions = await this.readIndex();
			const filteredSessions = sessions.filter(s => s.id !== sessionId);
			await atomicWriteFile(
				this.sessionsIndexPath,
				JSON.stringify(filteredSessions, null, 2),
				{mode: 0o600},
			);
		});

		await this.artifacts.deleteSessionArtifacts(sessionId);
	}

	getSessionDirectory(): string {
		return this.sessionsDir;
	}

	/**
	 * Move a corrupt session file aside before anything can overwrite it.
	 * Returns the backup path, or null when nothing was moved. A second
	 * corruption gets a timestamped name so it cannot destroy an earlier copy.
	 */
	async quarantineCorruptSession(sessionId: string): Promise<string | null> {
		if (!isValidSessionId(sessionId)) return null;

		const filePath = path.join(this.sessionsDir, `${sessionId}.json`);
		if (!(await pathExists(filePath))) return null;

		const backupPath = await this.nextCorruptBackupPath(filePath);
		try {
			await renameWithRetry(filePath, backupPath);
			this.knownFileVersions.delete(sessionId);
			return backupPath;
		} catch {
			return null;
		}
	}

	private async nextCorruptBackupPath(filePath: string): Promise<string> {
		const base = `${filePath}.corrupt`;
		if (!(await pathExists(base))) return base;

		const stamp = new Date().toISOString().replace(/[:.]/gu, '-');
		let candidate = `${base}-${stamp}`;
		let counter = 1;
		while (await pathExists(candidate)) {
			candidate = `${base}-${stamp}-${counter}`;
			counter++;
		}
		return candidate;
	}

	/**
	 * Run a read-modify-write on the index one at a time to avoid lost updates.
	 *
	 * The promise chain orders callers in this process. Every Nanocoder process
	 * shares the same store, though (other terminals, the VS Code extension,
	 * parallel `nanocoder run`s), so the update also holds `sessions.json.lock`.
	 * Without it, two processes saving at once each rename their own copy of the
	 * index into place, and the session the other one added is silently lost.
	 */
	private async withIndexLock<T>(fn: () => Promise<T>): Promise<T> {
		const prev = this.indexWriteLock;
		let release!: () => void;
		this.indexWriteLock = new Promise<void>(r => {
			release = r;
		});
		await prev;
		try {
			// Before initialize() there is no index path to lock, and the caller
			// fails on that missing path exactly as it did before.
			if (!this.sessionsIndexPath) return await fn();
			return await withExclusiveLock(`${this.sessionsIndexPath}.lock`, fn);
		} finally {
			release();
		}
	}

	/** The limits retention applies: the configured values, or the defaults. */
	getRetention(): {retentionDays: number; maxSessions: number} {
		const sessionConfig = getAppConfig().sessions;
		return {
			retentionDays: sessionConfig?.retentionDays || 30,
			maxSessions: sessionConfig?.maxSessions || 100,
		};
	}

	private async enforceSessionLimits(): Promise<void> {
		const {maxSessions} = this.getRetention();

		await this.withIndexLock(async () => {
			const sessions = await this.readIndex();
			// Pinned sessions neither count toward the limit nor can be removed
			// by it, so they never push an unpinned recent session out.
			const unpinned = sessions.filter(s => !s.pinned);
			if (unpinned.length <= maxSessions) return;

			// Sort by lastAccessedAt ascending (oldest first)
			const sortedSessions = unpinned.sort(
				(a, b) =>
					new Date(a.lastAccessedAt).getTime() -
					new Date(b.lastAccessedAt).getTime(),
			);

			const sessionsToDelete = sortedSessions.slice(
				0,
				unpinned.length - maxSessions,
			);
			const idsToDelete = new Set(sessionsToDelete.map(s => s.id));

			// Rewrite index first so sessions are deregistered even if
			// file deletion partially fails.
			const remaining = sessions.filter(s => !idsToDelete.has(s.id));
			await atomicWriteFile(
				this.sessionsIndexPath,
				JSON.stringify(remaining, null, 2),
				{mode: 0o600},
			);

			// Then delete files — only ignore ENOENT
			for (const session of sessionsToDelete) {
				const filePath = path.join(this.sessionsDir, `${session.id}.json`);
				try {
					await fs.unlink(filePath);
				} catch (error: unknown) {
					if (!isEnoent(error)) {
						throw error;
					}
				}
				await this.artifacts.deleteSessionArtifacts(session.id);
			}
		});
	}

	private async cleanupOldSessions(): Promise<void> {
		const {retentionDays} = this.getRetention();

		const cutoffDate = new Date();
		cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

		await this.withIndexLock(async () => {
			const sessions = await this.readIndex();
			const oldSessions = sessions.filter(
				session =>
					!session.pinned && new Date(session.lastAccessedAt) < cutoffDate,
			);

			if (oldSessions.length === 0) return;

			const idsToDelete = new Set(oldSessions.map(s => s.id));

			// Rewrite index first so sessions are deregistered even if
			// file deletion partially fails.
			const remaining = sessions.filter(s => !idsToDelete.has(s.id));
			await atomicWriteFile(
				this.sessionsIndexPath,
				JSON.stringify(remaining, null, 2),
				{mode: 0o600},
			);

			// Then delete files — only ignore ENOENT
			for (const session of oldSessions) {
				const filePath = path.join(this.sessionsDir, `${session.id}.json`);
				try {
					await fs.unlink(filePath);
				} catch (error: unknown) {
					if (!isEnoent(error)) {
						throw error;
					}
				}
				await this.artifacts.deleteSessionArtifacts(session.id);
			}
		});
	}
}

// Export singleton instance — config is deferred to initialize()
export const sessionManager = new SessionManager();
