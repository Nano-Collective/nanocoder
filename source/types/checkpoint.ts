import type {Message} from '@/types/core';

/** A file git reported as modified that the checkpoint could not capture. */
export interface SkippedFile {
	path: string;
	reason: string;
}

/** What captureFiles took, and what it had to leave behind. */
export interface CaptureResult {
	snapshots: Map<string, Buffer>;
	skipped: SkippedFile[];
	/** The captured paths that had their executable bit set. */
	executable: string[];
}

/**
 * How clean tracked files and newly created files were covered when a
 * workspace-wide checkpoint (no explicit `modifiedFiles`) was captured.
 */
export type WorkspaceTrackingMode =
	| 'git-head'
	| 'git-unborn'
	| 'truncated'
	| 'unavailable';

export interface CheckpointMetadata {
	name: string;
	timestamp: string; // ISO 8601 format
	messageCount: number;
	filesChanged: string[]; // Relative file paths
	// Paths that did not exist when the checkpoint was taken. Restoring means
	// deleting them, which is how a revert undoes file creation and not only
	// file edits. Disjoint from filesChanged by construction.
	filesMissing?: string[];
	provider: {
		name: string;
		model: string;
	};
	description?: string; // Optional: first message or custom
	gitCommitHash?: string; // HEAD commit recorded for workspace-wide checkpoints
	workspaceTracking?: WorkspaceTrackingMode;
	// A checkpoint can come out incomplete two ways: a file was unreadable at
	// capture (an editor or antivirus holding a lock, permissions), or the
	// MAX_CHECKPOINT_FILES cap dropped files before capture began. Both are
	// recorded so restore can say so - a partial restore that reports success is
	// the failure this exists to prevent. Optional, so older checkpoints load.
	skippedFiles?: SkippedFile[];
	truncatedFileCount?: number;
	// The untracked listing was too large to read, so no new file was captured
	// and their number is unknown.
	untrackedOmitted?: boolean;
	// Captured files that had their executable bit set, so recreating a deleted
	// script leaves it runnable.
	executableFiles?: string[];
}

export interface CheckpointRestoreResult {
	gaps: string[];
	restoredCount: number;
	removedCount: number;
	deletedPaths: string[];
}

export interface CheckpointConversation {
	messages: Message[];
	toolExecutions?: Array<{
		tool: string;
		args: Record<string, unknown>;
		result: unknown;
		timestamp: string;
	}>;
}

export interface CheckpointData {
	metadata: CheckpointMetadata;
	conversation: CheckpointConversation;
	// Raw bytes, so a checkpoint round-trip preserves binaries as faithfully as
	// text. Nothing downstream reads a snapshot as a string.
	fileSnapshots: Map<string, Buffer>;
}

export interface CheckpointListItem {
	name: string;
	metadata: CheckpointMetadata;
	sizeBytes?: number;
}

export interface CheckpointValidationResult {
	valid: boolean;
	errors: string[];
	warnings?: string[];
}

export interface CheckpointRestoreOptions {
	createBackup?: boolean;
	backupName?: string;
	validateIntegrity?: boolean;
}
