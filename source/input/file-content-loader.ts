import {readdir, readFile, stat} from 'node:fs/promises';
import {extname, join, relative, resolve} from 'node:path';
import {BINARY_FILE_EXTENSIONS, MAX_FILE_TAG_SIZE_BYTES} from '@/constants.js';
import {getProjectRoot} from '@/services/session-cwd';
import {formatError} from '@/utils/error-formatter';
import {addNestedGitignore, loadGitignore} from '@/utils/fs/gitignore-loader';
import {isPathInside} from '@/utils/fs/path-validation';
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

const MAX_DIRECTORY_ENTRIES = 200;
const MAX_DIRECTORY_DEPTH = 3;

interface DirectoryWalkEntry {
	relativePath: string;
	isDirectory: boolean;
}

async function loadDirectoryContent(
	filePath: string,
	absPath: string,
): Promise<FileContentResult> {
	try {
		const root = getProjectRoot();
		const isInsideRoot = isPathInside(absPath, root);
		const ignoreBase = isInsideRoot ? root : absPath;
		const ig = loadGitignore(ignoreBase);

		const listingHiddenDir = /(^|[/\\])\.[^./\\]/.test(
			relative(ignoreBase, absPath),
		);

		if (isInsideRoot) {
			const listedSegments = relative(root, absPath)
				.split(/[/\\]/)
				.filter(Boolean);
			for (let depth = 1; depth < listedSegments.length; depth++) {
				const ancestor = listedSegments.slice(0, depth);
				await addNestedGitignore(
					ig,
					join(root, ...ancestor),
					ancestor.join('/'),
				);
			}
		}

		const entries: DirectoryWalkEntry[] = [];
		let hitCap = false;

		const walk = async (
			currentPath: string,
			relativeTo: string,
			depth: number,
		): Promise<void> => {
			if (depth > MAX_DIRECTORY_DEPTH || hitCap) return;

			try {
				await addNestedGitignore(
					ig,
					currentPath,
					relative(ignoreBase, currentPath).replace(/\\/g, '/'),
				);
				const items = await readdir(currentPath, {withFileTypes: true});

				// Sort items: directories first, then files, alphabetically
				items.sort((a, b) => {
					if (a.isDirectory() && !b.isDirectory()) return -1;
					if (!a.isDirectory() && b.isDirectory()) return 1;
					return a.name.localeCompare(b.name);
				});

				for (const item of items) {
					if (entries.length >= MAX_DIRECTORY_ENTRIES) {
						hitCap = true;
						return;
					}

					// Skip hidden files unless explicitly listing a hidden dir
					if (item.name.startsWith('.') && !listingHiddenDir) {
						continue;
					}

					const fullPath = join(currentPath, item.name);
					const isDir = item.isDirectory();
					const ignorePath = relative(ignoreBase, fullPath).replace(/\\/g, '/');

					if (
						ig.ignores(ignorePath) ||
						(isDir && ig.ignores(`${ignorePath}/`))
					) {
						continue;
					}

					const relPath = relativeTo ? `${relativeTo}/${item.name}` : item.name;
					entries.push({
						relativePath: relPath,
						isDirectory: isDir,
					});

					if (isDir && depth < MAX_DIRECTORY_DEPTH) {
						await walk(fullPath, relPath, depth + 1);
					}
				}
			} catch (error: unknown) {
				if (
					error instanceof Error &&
					'code' in error &&
					error.code === 'EACCES'
				) {
					return;
				}
				throw error;
			}
		};

		await walk(absPath, '', 0);

		const normalizedDisplayPath = filePath.replace(/\\/g, '/');
		const displayPath = normalizedDisplayPath.endsWith('/')
			? normalizedDisplayPath
			: `${normalizedDisplayPath}/`;

		let body = '';
		if (entries.length === 0) {
			body = '(empty directory)';
		} else {
			body = entries
				.map(e => (e.isDirectory ? `${e.relativePath}/` : e.relativePath))
				.join('\n');
			if (hitCap) {
				body += `\n\n[Showing first ${MAX_DIRECTORY_ENTRIES} entries up to depth ${MAX_DIRECTORY_DEPTH}]`;
			}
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
			},
		};
	}
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
