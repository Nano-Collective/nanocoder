import {MAX_CHECKPOINT_FILES} from '@/constants';
import type {CheckpointData, SkippedFile} from '@/types/checkpoint';

/**
 * The bullet describeGapsMessage puts in front of each gap, and the indent
 * its detail lines hang under. One owner for the layout: change the bullet
 * and the detail lines follow instead of drifting out of alignment.
 */
const GAP_BULLET = '  • ';
const GAP_DETAIL_INDENT = ' '.repeat(GAP_BULLET.length + 2);

/**
 * A checkpoint can carry the file cap's worth of paths, each with a full
 * error string. Listing every one buries the summary it belongs to, so the
 * tail is counted rather than printed.
 */
const MAX_GAP_DETAIL_LINES = 10;

function formatGapDetail(lines: string[]): string {
	const shown = lines.slice(0, MAX_GAP_DETAIL_LINES);
	const rendered = shown.map(line => `${GAP_DETAIL_INDENT}- ${line}`);
	const remaining = lines.length - shown.length;
	if (remaining > 0) {
		rendered.push(`${GAP_DETAIL_INDENT}- ...and ${remaining} more`);
	}
	return rendered.join('\n');
}

/**
 * Format timestamp to relative time string
 */
export function formatRelativeTime(timestamp: string): string {
	const now = new Date();
	const checkpointTime = new Date(timestamp);
	const diffMs = now.getTime() - checkpointTime.getTime();
	const diffMinutes = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMinutes / 60);
	const diffDays = Math.floor(diffHours / 24);

	if (diffMinutes < 1) {
		return 'Just now';
	} else if (diffMinutes < 60) {
		return `${diffMinutes} min${diffMinutes === 1 ? '' : 's'} ago`;
	} else if (diffHours < 24) {
		return `${diffHours} hr${diffHours === 1 ? '' : 's'} ago`;
	} else if (diffDays < 7) {
		return `${diffDays} day${diffDays === 1 ? '' : 's'} ago`;
	} else {
		return checkpointTime.toLocaleDateString();
	}
}

/**
 * Validate checkpoint name for invalid characters and length
 */
export function validateCheckpointName(name: string): {
	valid: boolean;
	error?: string;
} {
	if (!name || name.trim().length === 0) {
		return {valid: false, error: 'Checkpoint name cannot be empty'};
	}

	if (name.length > 100) {
		return {
			valid: false,
			error: 'Checkpoint name must be 100 characters or less',
		};
	}

	// Check for invalid characters (filesystem-unsafe characters)
	const invalidChars = /[<>:"/\\|?*]/;
	if (invalidChars.test(name)) {
		return {valid: false, error: 'Checkpoint name contains invalid characters'};
	}

	// Check for reserved names (Windows)
	const reservedNames = [
		'CON',
		'PRN',
		'AUX',
		'NUL',
		'COM1',
		'COM2',
		'COM3',
		'COM4',
		'COM5',
		'COM6',
		'COM7',
		'COM8',
		'COM9',
		'LPT1',
		'LPT2',
		'LPT3',
		'LPT4',
		'LPT5',
		'LPT6',
		'LPT7',
		'LPT8',
		'LPT9',
	];
	if (reservedNames.includes(name.toUpperCase())) {
		return {valid: false, error: 'Checkpoint name is reserved by the system'};
	}

	// Check if name starts or ends with dot or space
	if (
		name.startsWith('.') ||
		name.endsWith('.') ||
		name.startsWith(' ') ||
		name.endsWith(' ')
	) {
		return {
			valid: false,
			error: 'Checkpoint name cannot start or end with a dot or space',
		};
	}

	return {valid: true};
}

/**
 * Format a list of skipped files into a single gap line using the shared detail
 * bullet layout.
 */
export function formatSkippedGap(
	skipped: SkippedFile[],
	summaryPrefix: string,
): string[] {
	if (skipped.length === 0) {
		return [];
	}

	const detail = formatGapDetail(
		skipped.map(file => `${file.path} (${file.reason})`),
	);
	return [`${skipped.length} ${summaryPrefix}:\n${detail}`];
}

/**
 * Describe every way a restore of this checkpoint puts back less than the whole
 * workspace.
 *
 * Covers gaps recorded when the checkpoint was taken (unreadable files, file-cap
 * or scan-overflow/untracked-overflow truncation, or git unavailability) and
 * captured files whose stored content could not be read back out of the
 * checkpoint. Returns one line per gap and nothing at all when complete, so
 * callers are expected to surface every line they get.
 */
export function describeCheckpointGaps(
	checkpoint: Pick<CheckpointData, 'metadata' | 'fileSnapshots'>,
): string[] {
	const {metadata, fileSnapshots} = checkpoint;
	const gaps: string[] = [];
	const rawSkipped = Array.isArray(metadata.skippedFiles)
		? metadata.skippedFiles
		: [];
	const skipped = rawSkipped.filter(
		(entry): entry is SkippedFile =>
			typeof entry === 'object' &&
			entry !== null &&
			typeof entry.path === 'string' &&
			typeof entry.reason === 'string',
	);

	gaps.push(
		...formatSkippedGap(
			skipped,
			'file(s) could not be read when this checkpoint was taken, so they were never captured and have NOT been restored',
		),
	);

	const truncatedCount = metadata.truncatedFileCount ?? 0;
	if (truncatedCount > 0) {
		const baselineNote =
			metadata.workspaceTracking === 'truncated'
				? ' Clean tracked files and newly created files were also left untouched.'
				: '';
		gaps.push(
			`${truncatedCount} further modified file(s) exceeded the ${MAX_CHECKPOINT_FILES}-file limit and were never captured, so they have NOT been restored.${baselineNote}`,
		);
	} else if (metadata.workspaceTracking === 'truncated') {
		gaps.push(
			'The workspace file scan overflowed when this checkpoint was taken, so untracked and clean files could not be tracked and have NOT been restored.',
		);
	} else if (metadata.untrackedOmitted) {
		gaps.push(
			'The list of new (untracked) files was too large to read when this checkpoint was taken, so none of them were captured and they have NOT been restored.',
		);
	}

	if (metadata.workspaceTracking === 'unavailable') {
		gaps.push(
			'Git was not available when this checkpoint was taken, so workspace files were not captured and have NOT been restored.',
		);
	}

	// Captured at the time, but gone or unreadable now: the stored copy was
	// deleted, or the whole files/ directory is missing. loadCheckpoint logs and
	// carries on, so without this the restore would report only its lower count.
	const filesChanged = Array.isArray(metadata.filesChanged)
		? metadata.filesChanged.filter(
				(file): file is string => typeof file === 'string',
			)
		: [];
	const unreadable = filesChanged.filter(file => !fileSnapshots.has(file));
	if (unreadable.length > 0) {
		const detail = formatGapDetail(unreadable);
		gaps.push(
			`${unreadable.length} file(s) recorded in this checkpoint could not be read back out of it and have NOT been restored:\n${detail}`,
		);
	}

	return gaps;
}

/**
 * Format a compact parenthetical summary of restored/deleted counts for restore
 * confirmation banners.
 */
export function formatRestoreCountsSummary(counts: {
	restoredCount: number;
	removedCount: number;
}): string {
	const {restoredCount, removedCount} = counts;
	if (removedCount > 0) {
		return ` (${restoredCount} file(s) restored, ${removedCount} file(s) created after the checkpoint deleted)`;
	}
	if (restoredCount > 0) {
		return ` (${restoredCount} file(s) restored)`;
	}
	return '';
}

/**
 * Format restore-time gaps discovered when reverting clean tracked files or
 * deleting post-checkpoint files relative to git HEAD.
 */
export function formatBaselineSkippedGap(skipped: SkippedFile[]): string[] {
	return formatSkippedGap(
		skipped,
		'baseline file(s) could not be read or restored from git and have NOT been restored',
	);
}

/**
 * The warning a restore shows when describeCheckpointGaps returned anything.
 * Shared so every restore path words an incomplete restore the same way.
 */
export function describeGapsMessage(gaps: string[]): string {
	return [
		'This restore did not put back the whole workspace:',
		...gaps.map(gap => `${GAP_BULLET}${gap}`),
	].join('\n');
}

/**
 * What a restore deleted. Restoring brings back the absence of files too, and a
 * count of restored files alone would hide that some were removed.
 */
export function describeDeletedFiles(paths: string[]): string {
	return `Deleted ${paths.length} file(s) that did not exist when the checkpoint was taken:\n${formatGapDetail(paths)}`;
}
