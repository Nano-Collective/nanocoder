import type {Stats} from 'node:fs';
import {readFile, stat} from 'node:fs/promises';
import {extname, resolve} from 'node:path';
import {
	BINARY_FILE_EXTENSIONS,
	MAX_DIRECTORY_ENTRIES,
	MAX_DIRECTORY_MENTION_DEPTH,
	MAX_FILE_TAG_SIZE_BYTES,
} from '@/constants.js';
import {getProjectRoot} from '@/services/session-cwd';
import {getContainingWorkingRoot} from '@/services/working-directories';
import {formatError} from '@/utils/error-formatter';
import {walkDirectory} from '@/utils/fs/directory-walker';
import {realResolvedPrefix} from '@/utils/fs/path-validation';
import {findOverlongLine, looksBinary} from '@/utils/text-content-checks';
import {estimateTokens} from '@/utils/token-calculator';

interface FileContentResult {
	success: boolean;
	content?: string;
	error?: string;
	metadata: {
		path: string;
		absolutePath: string;
		size: number;
		lineCount: number;
		lineRange?: {start: number; end?: number};
		tokens: number;
		isDirectory?: boolean;
		truncated?: boolean;
	};
}

/**
 * Load file content with optional line range
 * Silently handles errors - returns success: false instead of throwing
 */
export async function loadFileContent(
	filePath: string,
	lineRange?: {start: number; end?: number},
): Promise<FileContentResult> {
	try {
		const absPath = resolve(getProjectRoot(), filePath);

		// Check if file exists and get stats
		const fileStats = await stat(absPath);

		if (fileStats.isDirectory()) {
			return loadDirectoryContent(filePath, absPath);
		}

		// Check if it's a file (not directory)
		if (!fileStats.isFile()) {
			return {
				success: false,
				error: 'Path is not a file',
				metadata: {
					path: filePath,
					absolutePath: absPath,
					size: 0,
					lineCount: 0,
					lineRange,
					tokens: 0,
				},
			};
		}

		// Binary extension check
		const ext = extname(absPath).toLowerCase();
		if (BINARY_FILE_EXTENSIONS.has(ext)) {
			return binaryFileResult(filePath, absPath, fileStats, lineRange);
		}

		// Size check
		if (fileStats.size > MAX_FILE_TAG_SIZE_BYTES && !lineRange) {
			const estimatedLines = Math.round(fileStats.size / 40);
			const metadataContent = [
				`[Large file: ${filePath}]`,
				`Size: ${fileStats.size} bytes (${formatBytes(fileStats.size)})`,
				`Lines: ~${estimatedLines}`,
				`Last Modified: ${fileStats.mtime.toISOString()}`,
				'',
				`(File exceeds ${formatBytes(MAX_FILE_TAG_SIZE_BYTES)} limit for inline tagging. Use @file:1-100 to tag specific line ranges)`,
			].join('\n');

			return {
				success: true,
				content: metadataContent,
				metadata: {
					path: filePath,
					absolutePath: absPath,
					size: fileStats.size,
					lineCount: 0,
					lineRange,
					tokens: estimateTokens(metadataContent),
				},
			};
		}

		// Read file content
		let content: string;
		try {
			content = await readFile(absPath, 'utf-8');
		} catch {
			// File might be binary or unreadable
			return {
				success: false,
				error: 'Failed to read file (might be binary)',
				metadata: {
					path: filePath,
					absolutePath: absPath,
					size: fileStats.size,
					lineCount: 0,
					lineRange,
					tokens: 0,
				},
			};
		}

		// Content checks shared with read_file: an extension the list above does
		// not know (an extensionless executable, .sqlite, .jar) still decodes to
		// NULs and replacement characters, and a minified bundle is one huge line.
		if (looksBinary(content)) {
			return binaryFileResult(filePath, absPath, fileStats, lineRange);
		}

		// Split into lines
		const allLines = content.split('\n');
		if (content.endsWith('\n')) {
			allLines.pop();
		}
		const totalLines = allLines.length;

		// Extract line range if specified
		let selectedLines: string[];
		let actualLineRange: {start: number; end?: number} | undefined;

		if (lineRange) {
			const start = Math.max(1, lineRange.start);
			const end = lineRange.end ? Math.min(totalLines, lineRange.end) : start;

			// Validate range
			if (start > totalLines) {
				// Invalid range, return empty
				selectedLines = [];
			} else {
				// Arrays are 0-indexed, but line numbers are 1-indexed
				selectedLines = allLines.slice(start - 1, end);
				actualLineRange = {start, end: lineRange.end ? end : undefined};
			}
		} else {
			// No line range, use all lines
			selectedLines = allLines;
		}

		const overlong = findOverlongLine(selectedLines);
		if (overlong) {
			const lineNumber = (actualLineRange?.start ?? 1) + overlong.index;
			return binaryFileResult(
				filePath,
				absPath,
				fileStats,
				lineRange,
				`(Line ${lineNumber} has ${overlong.length} characters: minified or binary content cannot be included as text content)`,
			);
		}

		// Format with path header (no line numbers)
		const formattedContent = formatFileContent(
			lineRange && !actualLineRange
				? [`[Line ${lineRange.start} is past the end: ${totalLines} lines]`]
				: selectedLines,
			filePath,
			actualLineRange,
		);

		// Calculate metadata
		const size = content.length;
		const tokens = estimateTokens(formattedContent);

		return {
			success: true,
			content: formattedContent,
			metadata: {
				path: filePath,
				absolutePath: absPath,
				size,
				lineCount: selectedLines.length,
				lineRange: actualLineRange,
				tokens,
			},
		};
	} catch (error) {
		// Preserve metadata when the explicitly mentioned file cannot be loaded.
		const absPath = resolve(getProjectRoot(), filePath);
		return {
			success: false,
			error: formatError(error),
			metadata: {
				path: filePath,
				absolutePath: absPath,
				size: 0,
				lineCount: 0,
				lineRange,
				tokens: 0,
			},
		};
	}
}

/**
 * The metadata block a mention gets in place of content that cannot be
 * included as text: a binary extension, binary bytes, or a minified line.
 */
function binaryFileResult(
	filePath: string,
	absPath: string,
	fileStats: Stats,
	lineRange: {start: number; end?: number} | undefined,
	reason = '(Binary files cannot be included as text content)',
): FileContentResult {
	const ext = extname(absPath).toLowerCase();
	const metadataContent = [
		`[Binary file: ${filePath}]`,
		`Type: ${ext ? ext.slice(1).toUpperCase() : 'Unknown'}`,
		`Size: ${fileStats.size} bytes (${formatBytes(fileStats.size)})`,
		`Last Modified: ${fileStats.mtime.toISOString()}`,
		'',
		reason,
	].join('\n');

	return {
		success: true,
		content: metadataContent,
		metadata: {
			path: filePath,
			absolutePath: absPath,
			size: fileStats.size,
			lineCount: 0,
			lineRange,
			tokens: estimateTokens(metadataContent),
		},
	};
}

/**
 * Format file content with path header (no line numbers for clean content-based editing)
 */
function formatFileContent(
	lines: string[],
	filePath: string,
	actualLineRange?: {start: number; end?: number},
): string {
	const rangeText = actualLineRange
		? ` (lines ${actualLineRange.start}-${actualLineRange.end ?? actualLineRange.start})`
		: '';

	return `Path: ${filePath}${rangeText}\n\n${lines.join('\n')}`;
}

async function loadDirectoryContent(
	filePath: string,
	absPath: string,
): Promise<FileContentResult> {
	try {
		const root = realResolvedPrefix(getContainingWorkingRoot(absPath));
		const {entries, hitCap, isIgnored, omitted} = await walkDirectory({
			root,
			dirPath: absPath,
			getContainingRoot: getContainingWorkingRoot,
			recursive: true,
			maxDepth: MAX_DIRECTORY_MENTION_DEPTH,
			showHiddenFiles: false,
			showSizes: false,
			maxEntries: MAX_DIRECTORY_ENTRIES,
		});

		const normalizedDisplayPath = filePath.replace(/\\/g, '/');
		const displayPath = normalizedDisplayPath.endsWith('/')
			? normalizedDisplayPath
			: `${normalizedDisplayPath}/`;

		let body = '';
		if (entries.length === 0) {
			body = isIgnored
				? '(ignored directory)'
				: omitted.hidden + omitted.ignored > 0
					? '(only hidden or ignored files)'
					: '(empty directory)';
		} else {
			body = entries
				.map(e =>
					e.type === 'directory' ? `${e.relativePath}/` : e.relativePath,
				)
				.join('\n');
		}

		const formattedContent = `Directory: ${displayPath}\n\n${body}`;
		const tokens = estimateTokens(formattedContent);

		return {
			success: true,
			content: formattedContent,
			metadata: {
				path: filePath,
				absolutePath: absPath,
				size: formattedContent.length,
				lineCount: formattedContent.split('\n').length,
				tokens,
				isDirectory: true,
				truncated: hitCap,
			},
		};
	} catch (error) {
		return {
			success: false,
			error: formatError(error),
			metadata: {
				path: filePath,
				absolutePath: absPath,
				size: 0,
				lineCount: 0,
				tokens: 0,
				isDirectory: true,
			},
		};
	}
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
