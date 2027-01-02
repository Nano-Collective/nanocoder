import {existsSync} from 'fs';
import * as fs from 'fs/promises';
import * as path from 'path';
import {TRUNCATION_DESCRIPTION_LENGTH} from '@/constants';
import {
	describeCheckpointGaps,
	formatBaselineSkippedGap,
	formatSkippedGap,
	validateCheckpointName,
} from '@/services/checkpoint-utils';
import {getSafeSessionCwd} from '@/services/session-cwd';
import type {
	CheckpointConversation,
	CheckpointData,
	CheckpointListItem,
	CheckpointMetadata,
	CheckpointRestoreOptions,
	CheckpointRestoreResult,
	CheckpointValidationResult,
	SkippedFile,
	WorkspaceTrackingMode,
} from '@/types/checkpoint';
import type {Message} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {ensureNanocoderGitignore} from '@/utils/fs/ensure-nanocoder-gitignore';
import {isPathInside, realResolvedPrefix} from '@/utils/fs/path-validation';
import {notifyWarning} from '@/utils/message-queue-core';
import {stripTurnContext} from '@/utils/turn-context';
import {FileSnapshotService} from './file-snapshot';
import {collectBaselineRestoreChanges, getHeadCommitHash} from './git-baseline';
/**
 * Service for managing conversation checkpoints.
 * Checkpoints are stored in .nanocoder/checkpoints/ within the workspace root.
 */
export class CheckpointManager {
	private readonly checkpointsDir: string;
	private readonly fileSnapshotService: FileSnapshotService;

	private readonly workspaceRoot: string;

	constructor(workspaceRoot: string = process.cwd()) {
		this.workspaceRoot = workspaceRoot;
		// nosemgrep
		this.checkpointsDir = path.join(workspaceRoot, '.nanocoder', 'checkpoints'); // nosemgrep
		this.fileSnapshotService = new FileSnapshotService(workspaceRoot);
	}

	/**
	 * Initialize the checkpoints directory
	 */
	private async ensureCheckpointsDir(): Promise<void> {
		await ensureNanocoderGitignore(this.workspaceRoot);

		if (!existsSync(this.checkpointsDir)) {
			await fs.mkdir(this.checkpointsDir, {recursive: true});
		}
	}

	/**
	 * Generate a checkpoint name based on timestamp
	 */
	private generateCheckpointName(): string {
		const now = new Date();
		const timestamp = now
			.toISOString()
			.replace(/[:.]/g, '-')
			.replace('T', '-')
			.split('.')[0];
		return `checkpoint-${timestamp}`;
	}

	/**
	 * Get the directory path for a specific checkpoint.
	 *
	 * Every read/mutate method routes through here, so this is the single
	 * place that guards against a name escaping the checkpoints directory
	 * (e.g. `../../etc`). The name is validated for unsafe characters and the
	 * resolved path is checked to stay inside checkpointsDir.
	 */
	private getCheckpointDir(name: string): string {
		this.validateName(name);
		const dir = path.join(this.checkpointsDir, name); // nosemgrep
		const base = path.resolve(this.checkpointsDir); // nosemgrep
		const resolved = path.resolve(dir); // nosemgrep
		if (resolved !== base && !resolved.startsWith(base + path.sep)) {
			throw new Error(`Invalid checkpoint name: '${name}'`);
		}
		return dir;
	}

	/**
	 * Validate checkpoint name using shared utility
	 */
	private validateName(name: string): void {
		const result = validateCheckpointName(name);
		if (!result.valid) {
			throw new Error(result.error || 'Invalid checkpoint name');
		}
	}

	/**
	 * Generate metadata description from messages
	 */
	private generateDescription(messages: Message[]): string {
		const userMessages = messages.filter(m => m.role === 'user');
		if (userMessages.length === 0) {
			return 'Empty conversation';
		}

		// Only the text the user typed: the per-turn context block (#1574) is
		// long enough to fill the truncation window on its own, which would
		// leave every checkpoint described by its recalled memories.
		const firstMessage = stripTurnContext(userMessages[0].content);
		// Take first characters and add ellipsis if longer
		return firstMessage.length > TRUNCATION_DESCRIPTION_LENGTH
			? `${firstMessage.substring(0, TRUNCATION_DESCRIPTION_LENGTH)}...`
			: firstMessage;
	}

	/**
	 * Determine which base directory relative paths should resolve against:
	 * an explicit `cwd` if supplied, otherwise the active session cwd when it
	 * sits inside `workspaceRoot`, falling back to `workspaceRoot`.
	 */
	private resolveBaseCwd(cwd?: string): string {
		if (cwd) {
			return cwd;
		}
		const sessionCwd = getSafeSessionCwd();
		if (isPathInside(sessionCwd, this.workspaceRoot)) {
			return sessionCwd;
		}
		try {
			if (
				isPathInside(
					realResolvedPrefix(sessionCwd),
					realResolvedPrefix(this.workspaceRoot),
				)
			) {
				return sessionCwd;
			}
		} catch {
			// Fall back to workspaceRoot when a path cannot be realpath'd.
		}
		return this.workspaceRoot;
	}

	/**
	 * Resolve `filePaths` against `baseCwd` and deduplicate by the normalized
	 * workspace-relative key `captureFiles` uses.
	 */
	private normalizeModifiedPaths(
		filePaths: string[],
		baseCwd: string,
	): string[] {
		const seen = new Set<string>();
		const normalized: string[] = [];
		for (const filePath of filePaths) {
			if (!filePath) {
				continue;
			}
			const resolved = this.fileSnapshotService.resolveWorkspaceKey(
				filePath,
				baseCwd,
			);
			// A tool given a symlink edits the file behind it.
			const key = this.fileSnapshotService.followSymlink(resolved) ?? resolved;
			if (!seen.has(key)) {
				seen.add(key);
				normalized.push(key);
			}
		}
		return normalized;
	}

	/**
	 * Save a checkpoint
	 */
	async saveCheckpoint(
		name: string | undefined,
		messages: Message[],
		provider: string,
		model: string,
		modifiedFiles?: string[],
		cwd?: string,
	): Promise<CheckpointMetadata> {
		await this.ensureCheckpointsDir();

		// Generate name if not provided
		const checkpointName = name || this.generateCheckpointName();
		this.validateName(checkpointName);

		const checkpointDir = this.getCheckpointDir(checkpointName);

		// Check if checkpoint already exists
		if (existsSync(checkpointDir)) {
			throw new Error(`Checkpoint '${checkpointName}' already exists`);
		}

		// Get modified files if not provided. An explicit list is normalized
		// against the session cwd so keys match captureFiles and filesMissing
		// stays consistent across path spellings.
		const baseCwd = this.resolveBaseCwd(cwd);
		const isWorkspaceCapture = modifiedFiles === undefined;
		const scan = isWorkspaceCapture
			? this.fileSnapshotService.getModifiedFilesResult()
			: {
					files: this.normalizeModifiedPaths(modifiedFiles, baseCwd),
					truncated: false,
					truncatedCount: 0,
					available: true,
				};
		const filesToSnapshot = scan.files;
		const truncated = scan.truncated;
		const truncatedCount = scan.truncatedCount;

		let gitCommitHash: string | undefined;
		let workspaceTracking: WorkspaceTrackingMode | undefined;
		if (isWorkspaceCapture) {
			if (!scan.available) {
				workspaceTracking = 'unavailable';
			} else if (scan.truncated) {
				workspaceTracking = 'truncated';
			} else {
				const headCommit = getHeadCommitHash(this.workspaceRoot);
				if (headCommit) {
					gitCommitHash = headCommit;
					workspaceTracking = 'git-head';
				} else {
					workspaceTracking = 'git-unborn';
				}
			}
		}

		// Capture file snapshots
		const {
			snapshots: fileSnapshots,
			skipped,
			executable,
		} = await this.fileSnapshotService.captureFiles(filesToSnapshot);

		// Create metadata
		const metadata: CheckpointMetadata = {
			name: checkpointName,
			timestamp: new Date().toISOString(),
			messageCount: messages.length,
			filesChanged: Array.from(fileSnapshots.keys()),
			filesMissing: filesToSnapshot.filter(
				filePath =>
					!fileSnapshots.has(filePath) &&
					!skipped.some(skippedFile => skippedFile.path === filePath),
			),
			provider: {name: provider, model},
			description: this.generateDescription(messages),
			...(gitCommitHash && {gitCommitHash}),
			...(workspaceTracking && {workspaceTracking}),
			// Only recorded when the checkpoint really is incomplete, so a clean
			// capture writes the same metadata it always did.
			...(skipped.length > 0 && {skippedFiles: skipped}),
			...(truncatedCount > 0 && {truncatedFileCount: truncatedCount}),
			// Truncated without a count: the untracked listing itself overflowed.
			...(truncated && truncatedCount === 0 && {untrackedOmitted: true}),
			...(executable.length > 0 && {executableFiles: executable}),
		};

		// Create conversation data
		const conversation: CheckpointConversation = {
			messages: messages.map(msg => ({...msg})), // Deep copy
		};

		// Create checkpoint directory and files
		await fs.mkdir(checkpointDir, {recursive: true});

		// nosemgrep
		// Save metadata
		await fs.writeFile(
			path.join(checkpointDir, 'metadata.json'), // nosemgrep
			JSON.stringify(metadata, null, 2),
			'utf-8',
		);

		// nosemgrep
		// Save conversation
		await fs.writeFile(
			path.join(checkpointDir, 'conversation.json'), // nosemgrep
			JSON.stringify(conversation, null, 2),
			'utf-8',
		);

		// nosemgrep
		// Save file snapshots. No encoding argument: Node writes a Buffer verbatim,
		// which is what keeps binary files intact at rest inside the checkpoint.
		if (fileSnapshots.size > 0) {
			const filesDir = path.join(checkpointDir, 'files'); // nosemgrep
			await fs.mkdir(filesDir, {recursive: true});

			for (const [relativePath, snapshot] of fileSnapshots) {
				const filePath = path.join(filesDir, relativePath); // nosemgrep
				const fileDir = path.dirname(filePath);

				await fs.mkdir(fileDir, {recursive: true});
				await fs.writeFile(filePath, snapshot);
			}
		}

		return metadata;
	}
	/**
	 * Extend an existing checkpoint with file snapshots that were not
	 * known when the checkpoint was originally created.
	 *
	 * This keeps a single logical checkpoint for an Architect turn while
	 * ensuring files first encountered by later tool calls are captured
	 * before they are mutated.
	 */
	async extendCheckpoint(
		name: string,
		modifiedFiles: string[],
		cwd?: string,
	): Promise<CheckpointMetadata> {
		const checkpointDir = this.getCheckpointDir(name);

		if (!existsSync(checkpointDir)) {
			return this.getCheckpointMetadata(name);
		}

		// Load current metadata.
		const metadataPath = path.join(checkpointDir, 'metadata.json'); // nosemgrep
		const metadataContent = await fs.readFile(metadataPath, 'utf-8');
		const metadata = JSON.parse(metadataContent) as CheckpointMetadata;

		const baseCwd = this.resolveBaseCwd(cwd);
		const existingFiles = new Set(metadata.filesChanged);
		const existingMissing = new Set(metadata.filesMissing ?? []);
		const existingSkipped = new Set(
			(metadata.skippedFiles ?? []).map(entry => entry.path),
		);

		const newFiles = this.normalizeModifiedPaths(modifiedFiles, baseCwd).filter(
			relativePath =>
				!existingFiles.has(relativePath) && !existingMissing.has(relativePath),
		);

		// Nothing new to capture.
		if (newFiles.length === 0) {
			return metadata;
		}

		// Capture the new paths BEFORE their mutations execute.
		const {
			snapshots: fileSnapshots,
			skipped,
			executable,
		} = await this.fileSnapshotService.captureFiles(newFiles);
		const filesDir = path.join(checkpointDir, 'files'); // nosemgrep
		await fs.mkdir(filesDir, {recursive: true});

		const newlyCapturedKeys: string[] = [];
		for (const [relativePath, snapshot] of fileSnapshots) {
			// Never overwrite an already-captured original snapshot.
			if (existingFiles.has(relativePath)) {
				continue;
			}
			const filePath = path.join(filesDir, relativePath); // nosemgrep
			const fileDir = path.dirname(filePath);

			await fs.mkdir(fileDir, {recursive: true});
			await fs.writeFile(filePath, snapshot);
			newlyCapturedKeys.push(relativePath);
		}

		// Extend metadata while preserving the original checkpoint
		// timestamp and conversation information.
		metadata.filesChanged = [...metadata.filesChanged, ...newlyCapturedKeys];
		if (executable.length > 0) {
			metadata.executableFiles = [
				...(metadata.executableFiles ?? []),
				...executable,
			];
		}

		for (const normalizedPath of newFiles) {
			if (
				!fileSnapshots.has(normalizedPath) &&
				!skipped.some(skippedFile => skippedFile.path === normalizedPath)
			) {
				existingMissing.add(normalizedPath);
			}
		}

		metadata.filesMissing = [...existingMissing];

		const newSkipped = skipped.filter(
			entry => !existingSkipped.has(entry.path),
		);
		if (newSkipped.length > 0) {
			metadata.skippedFiles = [...(metadata.skippedFiles ?? []), ...newSkipped];
		}

		await fs.writeFile(
			metadataPath,
			JSON.stringify(metadata, null, 2),
			'utf-8',
		);
		return metadata;
	}

	/**
	 * Load a checkpoint
	 */
	async loadCheckpoint(
		name: string,
		options: CheckpointRestoreOptions = {},
	): Promise<CheckpointData> {
		const checkpointDir = this.getCheckpointDir(name);

		if (!existsSync(checkpointDir)) {
			throw new Error(`Checkpoint '${name}' does not exist`);
		}

		// Validate checkpoint if requested
		if (options.validateIntegrity) {
			const validation = await this.validateCheckpoint(name);
			if (!validation.valid) {
				throw new Error(
					`Checkpoint validation failed: ${validation.errors.join(', ')}`,
				);
			}
		}

		// nosemgrep
		// Load metadata
		const metadataPath = path.join(checkpointDir, 'metadata.json'); // nosemgrep
		const metadataContent = await fs.readFile(metadataPath, 'utf-8');
		const metadata = JSON.parse(metadataContent) as CheckpointMetadata;

		// nosemgrep
		// Load conversation
		const conversationPath = path.join(checkpointDir, 'conversation.json'); // nosemgrep
		const conversationContent = await fs.readFile(conversationPath, 'utf-8');
		const conversation = JSON.parse(
			conversationContent,
		) as CheckpointConversation;

		// nosemgrep
		// Load file snapshots
		const fileSnapshots = new Map<string, Buffer>();
		const filesDir = path.join(checkpointDir, 'files'); // nosemgrep
		const realFilesDir = existsSync(filesDir)
			? await fs.realpath(filesDir).catch(() => null)
			: null;

		const filesChanged = Array.isArray(metadata.filesChanged)
			? metadata.filesChanged
			: [];
		for (const relativePath of filesChanged) {
			if (!realFilesDir) {
				continue;
			}

			if (
				typeof relativePath !== 'string' ||
				!this.fileSnapshotService.isRelativePathSafe(relativePath)
			) {
				notifyWarning('Ignoring unsafe path in checkpoint metadata', true, {
					context: {relativePath},
				});
				continue;
			}

			const filePath = path.resolve(filesDir, relativePath); // nosemgrep
			const realFilePath = await fs.realpath(filePath).catch(() => null);
			if (realFilePath) {
				const realRel = path.relative(realFilesDir, realFilePath);
				if (
					!realRel ||
					realRel === '..' ||
					realRel.startsWith(`..${path.sep}`) ||
					path.isAbsolute(realRel)
				) {
					notifyWarning('Ignoring unsafe path in checkpoint metadata', true, {
						context: {relativePath},
					});
					continue;
				}
			}

			try {
				const content = await fs.readFile(filePath);

				fileSnapshots.set(relativePath, content);
			} catch (error) {
				notifyWarning('Could not load file snapshot', true, {
					context: {
						relativePath,
						error: formatError(error),
					},
				});
			}
		}

		return {
			metadata,
			conversation,
			fileSnapshots,
		};
	}

	/**
	 * List all available checkpoints
	 */
	async listCheckpoints(): Promise<CheckpointListItem[]> {
		await this.ensureCheckpointsDir();

		try {
			const entries = await fs.readdir(this.checkpointsDir);
			const checkpoints: CheckpointListItem[] = [];

			for (const entry of entries) {
				try {
					const checkpointDir = path.join(this.checkpointsDir, entry); // nosemgrep
					const stat = await fs.stat(checkpointDir);

					if (stat.isDirectory()) {
						const metadataPath = path.join(checkpointDir, 'metadata.json'); // nosemgrep
						if (existsSync(metadataPath)) {
							const metadataContent = await fs.readFile(metadataPath, 'utf-8');
							const metadata = JSON.parse(
								metadataContent,
							) as CheckpointMetadata;

							// Calculate directory size
							const sizeBytes =
								await this.calculateDirectorySize(checkpointDir);

							checkpoints.push({
								name: entry,
								metadata,
								sizeBytes,
							});
						}
					}
				} catch (error) {
					notifyWarning('Could not read checkpoint', true, {
						context: {
							checkpointName: entry,
							error: formatError(error),
						},
					});
				}
			}

			// Sort by timestamp (newest first)
			checkpoints.sort(
				(a, b) =>
					new Date(b.metadata.timestamp).getTime() -
					new Date(a.metadata.timestamp).getTime(),
			);

			return checkpoints;
		} catch (error) {
			throw new Error(`Failed to list checkpoints: ${formatError(error)}`);
		}
	}

	/**
	 * Delete the checkpoints whose name starts with `namePrefix` and that were
	 * saved for `provider`, beyond the newest `keep`, and return their names.
	 * A checkpoint that matches only one of the two is kept: a user can name
	 * their own provider anything, including the one the daemon uses.
	 */
	async pruneCheckpoints(
		provider: string,
		namePrefix: string,
		keep: number,
	): Promise<string[]> {
		const stale = (await this.listCheckpoints())
			.filter(
				checkpoint =>
					checkpoint.name.startsWith(namePrefix) &&
					checkpoint.metadata.provider.name === provider,
			)
			// Newest first; names break timestamp ties, since generated names
			// sort by time too.
			.sort(
				(a, b) =>
					new Date(b.metadata.timestamp).getTime() -
						new Date(a.metadata.timestamp).getTime() ||
					b.name.localeCompare(a.name),
			)
			.slice(keep);

		for (const checkpoint of stale) {
			await this.deleteCheckpoint(checkpoint.name);
		}
		return stale.map(checkpoint => checkpoint.name);
	}

	/**
	 * Delete a checkpoint
	 */
	async deleteCheckpoint(name: string): Promise<void> {
		const checkpointDir = this.getCheckpointDir(name);

		if (!existsSync(checkpointDir)) {
			throw new Error(`Checkpoint '${name}' does not exist`);
		}

		try {
			await fs.rm(checkpointDir, {recursive: true, force: true});
		} catch (error) {
			throw new Error(
				`Failed to delete checkpoint '${name}': ${formatError(error)}`,
			);
		}
	}

	/**
	 * Validate checkpoint integrity
	 */
	async validateCheckpoint(name: string): Promise<CheckpointValidationResult> {
		const checkpointDir = this.getCheckpointDir(name);
		const errors: string[] = [];
		const warnings: string[] = [];

		// Check if checkpoint directory exists
		if (!existsSync(checkpointDir)) {
			errors.push('Checkpoint directory does not exist');
			return {valid: false, errors, warnings};
		}

		// Check metadata file
		const metadataPath = path.join(checkpointDir, 'metadata.json'); // nosemgrep
		if (!existsSync(metadataPath)) {
			errors.push('Missing metadata.json file');
		} else {
			try {
				const metadataContent = await fs.readFile(metadataPath, 'utf-8');
				const metadata = JSON.parse(metadataContent) as CheckpointMetadata;

				// Validate metadata structure
				if (
					!metadata.name ||
					!metadata.timestamp ||
					typeof metadata.messageCount !== 'number'
				) {
					errors.push('Invalid metadata structure');
				}
				for (const field of ['filesChanged', 'filesMissing'] as const) {
					const value = metadata[field];
					if (value === undefined) {
						continue;
					}
					if (!Array.isArray(value)) {
						errors.push(`Invalid metadata.${field}: expected an array`);
						continue;
					}
					for (const entry of value) {
						if (
							typeof entry !== 'string' ||
							!this.fileSnapshotService.isRelativePathSafe(entry)
						) {
							warnings.push(
								`Unsafe or invalid path in metadata.${field}: ${String(entry)}`,
							);
						}
					}
				}
				if (metadata.skippedFiles !== undefined) {
					if (!Array.isArray(metadata.skippedFiles)) {
						errors.push('Invalid metadata.skippedFiles: expected an array');
					} else {
						for (const entry of metadata.skippedFiles) {
							if (
								typeof entry !== 'object' ||
								entry === null ||
								typeof entry.path !== 'string' ||
								typeof entry.reason !== 'string'
							) {
								warnings.push(
									`Invalid entry in metadata.skippedFiles: ${String(entry)}`,
								);
							}
						}
					}
				}
			} catch (error) {
				errors.push(`Invalid metadata.json: ${formatError(error)}`);
			}
		}

		// Check conversation file
		const conversationPath = path.join(checkpointDir, 'conversation.json'); // nosemgrep
		if (!existsSync(conversationPath)) {
			errors.push('Missing conversation.json file');
		} else {
			try {
				const conversationContent = await fs.readFile(
					conversationPath,
					'utf-8',
				);
				const conversation = JSON.parse(
					conversationContent,
				) as CheckpointConversation;

				// Validate conversation structure
				if (!Array.isArray(conversation.messages)) {
					errors.push('Invalid conversation structure');
				}
			} catch (error) {
				errors.push(`Invalid conversation.json: ${formatError(error)}`);
			}
		}

		return {
			valid: errors.length === 0,
			errors,
			warnings,
		};
	}

	private normalizeRelative(relativePath: string): string {
		const slashNormalized =
			path.sep === '\\' ? relativePath.replace(/\\/g, '/') : relativePath;
		return path.posix.normalize(slashNormalized).replace(/^\.\//, '');
	}

	/**
	 * Restore files from a checkpoint and return both any completeness gaps and
	 * counts of restored/removed files.
	 *
	 * Returns every way this restore put back less than the whole workspace, so
	 * a caller cannot report plain success over an incomplete one. Derived here
	 * rather than left to each restore path: there are three of them today and
	 * the fourth would have to remember.
	 */
	async restoreWorkspaceFiles(
		checkpointData: CheckpointData,
	): Promise<CheckpointRestoreResult> {
		const {metadata} = checkpointData;
		// Independent of whether there is anything to write back - a checkpoint
		// whose every file was skipped at capture has no snapshots and nothing
		// but gaps.
		const gaps = describeCheckpointGaps(checkpointData);

		const allSnapshots = new Map<string, Buffer>(checkpointData.fileSnapshots);
		const allRemovals = new Set<string>(
			(Array.isArray(metadata.filesMissing) ? metadata.filesMissing : [])
				.filter((file): file is string => typeof file === 'string')
				.map(file => this.normalizeRelative(file)),
		);
		let modeOverrides: ReadonlyMap<string, number> | undefined;

		const tracking = metadata.workspaceTracking;
		if (tracking === 'git-head' || tracking === 'git-unborn') {
			const coveredPaths = new Set<string>([
				...(Array.isArray(metadata.filesChanged) ? metadata.filesChanged : [])
					.filter((file): file is string => typeof file === 'string')
					.map(file => this.normalizeRelative(file)),
				...allRemovals,
				...(Array.isArray(metadata.skippedFiles) ? metadata.skippedFiles : [])
					.filter(
						(file): file is {path: string; reason: string} =>
							typeof file?.path === 'string',
					)
					.map(file => this.normalizeRelative(file.path)),
			]);

			if (tracking === 'git-head' && !metadata.gitCommitHash) {
				gaps.push(
					'Checkpoint is missing its recorded git commit hash, so clean tracked files and newly created files could not be verified or restored.',
				);
			} else {
				const baseline = collectBaselineRestoreChanges({
					workspaceRoot: this.workspaceRoot,
					commitHash:
						tracking === 'git-head' ? (metadata.gitCommitHash ?? null) : null,
					excludedPaths: coveredPaths,
					isRelativePathSafe: relativePath =>
						this.fileSnapshotService.isRelativePathSafe(relativePath),
				});
				for (const [relativePath, content] of baseline.snapshots) {
					if (!allSnapshots.has(relativePath)) {
						allSnapshots.set(relativePath, content);
					}
				}
				for (const removePath of baseline.removePaths) {
					allRemovals.add(this.normalizeRelative(removePath));
				}
				modeOverrides = baseline.modeOverrides;
				gaps.push(
					...baseline.gaps,
					...formatBaselineSkippedGap(baseline.skipped),
				);
			}
		}

		const safeRemovals: string[] = [];
		const unsafeRemovals: SkippedFile[] = [];
		for (const relativePath of allRemovals) {
			if (this.fileSnapshotService.isRelativePathSafe(relativePath)) {
				safeRemovals.push(relativePath);
			} else {
				unsafeRemovals.push({
					path: relativePath,
					reason: 'Outside the workspace',
				});
			}
		}
		gaps.push(
			...formatSkippedGap(
				unsafeRemovals,
				'post-checkpoint deletion path(s) resolved outside the workspace and were NOT deleted',
			),
		);

		// Validate snapshot destinations before deleting post-checkpoint files so
		// a validation failure never leaves the workspace partially deleted.
		if (allSnapshots.size > 0) {
			const validation =
				await this.fileSnapshotService.validateRestorePath(allSnapshots);
			if (!validation.valid) {
				throw new Error(
					`Cannot restore files: ${validation.errors.join(', ')}`,
				);
			}

			await this.fileSnapshotService.restoreFiles(
				allSnapshots,
				metadata.executableFiles,
				modeOverrides,
			);
		}

		// Files absent at capture are restored by being absent again, also when
		// there was nothing to write back. Last, so a restore that cannot go ahead
		// deletes nothing.
		const {removedCount, removedPaths} =
			await this.fileSnapshotService.removeFiles(safeRemovals);

		return {
			gaps,
			restoredCount: allSnapshots.size,
			removedCount,
			deletedPaths: removedPaths,
		};
	}

	async restoreFiles(checkpointData: CheckpointData): Promise<string[]> {
		const {gaps} = await this.restoreWorkspaceFiles(checkpointData);
		return gaps;
	}

	/**
	 * The files restoring this checkpoint deletes: absent when it was taken and
	 * present now. Ask before restoring.
	 */
	filesToDelete(checkpointData: CheckpointData): string[] {
		return (checkpointData.metadata.filesMissing ?? []).filter(
			relativePath => existsSync(path.join(this.workspaceRoot, relativePath)), // nosemgrep
		);
	}

	/**
	 * Calculate the total size of a directory
	 */
	private async calculateDirectorySize(dirPath: string): Promise<number> {
		let totalSize = 0;

		try {
			const entries = await fs.readdir(dirPath, {withFileTypes: true});

			for (const entry of entries) {
				const fullPath = path.join(dirPath, entry.name); // nosemgrep

				if (entry.isDirectory()) {
					totalSize += await this.calculateDirectorySize(fullPath);
				} else {
					const stat = await fs.stat(fullPath);
					totalSize += stat.size;
				}
			}
		} catch (error) {
			// If we can't read the directory, just return 0
			notifyWarning('Could not calculate directory size', true, {
				context: {
					dirPath,
					error: formatError(error),
				},
			});
		}

		return totalSize;
	}

	/**
	 * Check if a checkpoint exists
	 */
	checkpointExists(name: string): boolean {
		const checkpointDir = this.getCheckpointDir(name);
		return existsSync(checkpointDir);
	}

	/**
	 * The checkpointed paths that differ on disk now: snapshotted files whose
	 * bytes changed or that were deleted, and paths absent at capture that now
	 * exist. A checkpoint records every path a tool was ABOUT to touch, so its
	 * own lists include edits that failed or changed nothing.
	 */
	async getChangesSince(
		name: string,
	): Promise<{filesChanged: string[]; filesMissing: string[]}> {
		const {metadata, fileSnapshots} = await this.loadCheckpoint(name);

		const filesChanged: string[] = [];
		for (const relativePath of metadata.filesChanged) {
			const snapshot = fileSnapshots.get(relativePath);
			const absolutePath = path.join(this.workspaceRoot, relativePath); // nosemgrep
			let current: Buffer | null = null;
			try {
				current = await fs.readFile(absolutePath);
			} catch {
				current = null;
			}
			// No snapshot to compare against (unreadable at load): report it
			// rather than hide a change we cannot rule out.
			if (!snapshot || !current || !snapshot.equals(current)) {
				filesChanged.push(relativePath);
			}
		}

		const filesMissing = (metadata.filesMissing ?? []).filter(
			relativePath => existsSync(path.join(this.workspaceRoot, relativePath)), // nosemgrep
		);

		return {filesChanged, filesMissing};
	}

	/**
	 * Get checkpoint metadata without loading full data
	 */
	async getCheckpointMetadata(name: string): Promise<CheckpointMetadata> {
		const checkpointDir = this.getCheckpointDir(name);

		if (!existsSync(checkpointDir)) {
			throw new Error(`Checkpoint '${name}' does not exist`);
		}

		const metadataPath = path.join(checkpointDir, 'metadata.json'); // nosemgrep
		const metadataContent = await fs.readFile(metadataPath, 'utf-8');
		return JSON.parse(metadataContent) as CheckpointMetadata;
	}
}
