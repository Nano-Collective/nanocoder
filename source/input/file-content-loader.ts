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
import {
	formatNotebookRead,
	getNotebookRevision,
	isNotebookPath,
	parseNotebook,
	readNotebookText,
} from '@/tools/file-ops/notebook';
import {formatError} from '@/utils/error-formatter';
import {walkDirectory} from '@/utils/fs/directory-walker';
import {realResolvedPrefix} from '@/utils/fs/path-validation';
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

		// Render notebooks before the binary and size checks so large saved
		// plot outputs do not trigger raw JSON inlining or line-range fallback.
		if (isNotebookPath(absPath)) {
			const notebookResult = await loadNotebookContent(
				filePath,
				absPath,
				fileStats.size,
				lineRange,
			);
			if (notebookResult) {
				return notebookResult;
			}
		}

		// Binary extension check
		const ext = extname(absPath).toLowerCase();
		if (BINARY_FILE_EXTENSIONS.has(ext)) {
			const fileType = ext.slice(1).toUpperCase();
			const metadataContent = [
				`[Binary file: ${filePath}]`,
				`Type: ${fileType}`,
				`Size: ${fileStats.size} bytes (${formatBytes(fileStats.size)})`,
				`Last Modified: ${fileStats.mtime.toISOString()}`,
				'',
				'(Binary files cannot be included as text content)',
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

		// Format with path header (no line numbers)
		const formattedContent = formatFileContent(
			selectedLines,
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

async function loadNotebookContent(
	filePath: string,
	absPath: string,
	size: number,
	lineRange?: {start: number; end?: number},
): Promise<FileContentResult | undefined> {
	try {
		const text = await readNotebookText(absPath);
		const notebook = await parseNotebook(text);
		let body = formatNotebookRead(notebook, getNotebookRevision(text), {});
		const truncated = body.includes('[More cells:');
		if (lineRange) {
			body +=
				'\n\n[Note: line ranges do not apply to notebooks; showing the first page of cells. Use read_file with start_cell/end_cell for specific cells.]';
		}
		const formattedContent = `Path: ${filePath}\n\n${body}`;
		return {
			success: true,
			content: formattedContent,
			metadata: {
				path: filePath,
				absolutePath: absPath,
				size,
				lineCount: body.split('\n').length,
				lineRange,
				tokens: estimateTokens(formattedContent),
				...(truncated ? {truncated: true} : {}),
			},
		};
	} catch {
		// Fall back to regular text/size handling for malformed or unsupported files.
		return undefined;
	}
}

async function loadDirectoryContent(
	filePath: string,
	absPath: string,
): Promise<FileContentResult> {
	try {
		const root = realResolvedPrefix(getContainingWorkingRoot(absPath));
		const {entries, hitCap, isIgnored} = await walkDirectory({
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
			body = isIgnored ? '(ignored directory)' : '(empty directory)';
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
