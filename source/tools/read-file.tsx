import {constants} from 'node:fs';
import {access, lstat, stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Box, Text} from 'ink';
import React from 'react';
import ToolMessage from '@/components/tool-message';
import {
	BINARY_DETECTION_CHUNK_CHARS,
	EMPTY_CONTENT_MARKER,
	FILE_READ_PREVIEW_LINES,
	FILE_READ_PREVIEW_THRESHOLD_LINES,
	MAX_LINE_LENGTH_CHARS,
	MAX_TOOL_RESULT_CHARS,
} from '@/constants';
import {ThemeContext} from '@/hooks/useTheme';
import {
	MAX_IMAGE_BYTES,
	mediaTypeForPath,
	readImageFile,
} from '@/input/clipboard-image';
import {
	assertReadAllowed,
	isReadDenied,
	readDenyError,
} from '@/services/read-deny';
import {getSafeSessionCwd} from '@/services/session-cwd';
import {getWorkingRoots} from '@/services/working-directories';
import {
	formatNotebookRead,
	getNotebookRevision,
	isNotebookPath,
	type NotebookRange,
	parseNotebook,
	readNotebookText,
	validateNotebookRange,
} from '@/tools/file-ops/notebook';
import {
	clearStaleFilePath,
	markFileSeen,
	matchReadContent,
	READ_STUB_MARKER,
	recordVisibilityReceipt,
	rememberFileSnapshot,
	rememberReadContent,
} from '@/tools/runtime/read-tracker';
import type {NanocoderToolExport, VisualToolOutput} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {getCachedFileContent} from '@/utils/fs/file-cache';
import {getFileType} from '@/utils/fs/file-type-detector';
import {isValidFilePath, resolveFilePath} from '@/utils/fs/path-validation';
import {estimateTokens} from '@/utils/token-calculator';

function formatReadStub(path: string, lineCount: number, size: number): string {
	return `[file: ${path} — ${READ_STUB_MARKER} (${lineCount} lines, ${size} bytes). pass start_line/end_line to read the body again.]`;
}

interface ReadFileArgs extends NotebookRange {
	path: string;
	start_line?: number;
	end_line?: number;
	metadata_only?: boolean;
}

/**
 * Strict tool schemas make some models fill every optional argument, so a
 * text read arrives with `start_cell: 0` and a notebook read with
 * `start_line`. Arguments that do not apply to the file are dropped.
 */
function dropUnusedRangeArgs(args: ReadFileArgs): void {
	// A fractional line number would index between two lines and read blanks.
	if (typeof args.start_line === 'number') {
		args.start_line = Math.floor(args.start_line);
	}
	if (typeof args.end_line === 'number') {
		args.end_line = Math.floor(args.end_line);
	}
	if (!isNotebookPath(args.path)) {
		delete args.start_cell;
		delete args.end_cell;
		delete args.source_offset;
		return;
	}
	if (args.start_cell !== undefined || args.end_cell !== undefined) {
		delete args.start_line;
		delete args.end_line;
	}
	if (args.source_offset === 0) delete args.source_offset;
}

function validateNotebookReadArgs(args: ReadFileArgs): boolean {
	const notebook = isNotebookPath(args.path);
	if (notebook) {
		if (args.start_line !== undefined || args.end_line !== undefined) {
			throw new Error('Use start_cell and end_cell to read a notebook range.');
		}
		validateNotebookRange(args);
	} else if (
		args.start_cell !== undefined ||
		args.end_cell !== undefined ||
		args.source_offset !== undefined
	) {
		throw new Error(
			'Cell range arguments are only supported for .ipynb notebooks.',
		);
	}
	return notebook;
}

const executeReadFile = async (
	args: ReadFileArgs,
): Promise<string | VisualToolOutput> => {
	const absPath = resolve(getSafeSessionCwd(), args.path);

	// The validator already refuses a denied path. Checked again here, before
	// any read, so no caller that skips validation can get the contents.
	assertReadAllowed(absPath, args.path);

	try {
		// Handle explicit metadata_only request
		if (args.metadata_only) {
			const stats = await lstat(absPath);

			// Determine file type
			let type: 'file' | 'directory' | 'symlink' = 'file';
			if (stats.isSymbolicLink()) {
				type = 'symlink';
			} else if (stats.isDirectory()) {
				type = 'directory';
			}

			const lastModified = new Date(stats.mtime).toISOString();
			const size = stats.size;

			let output = `File Information for "${args.path}"\n`;
			output += `${'='.repeat(50)}\n\n`;

			output += `Type: ${type}\n`;
			output += `Size: ${size} bytes\n`;
			output += `Last Modified: ${lastModified}\n`;

			// For regular files, try to get additional info
			if (type === 'file') {
				output += `Readable: yes\n`;

				// Try to detect encoding and line count
				try {
					const cached = await getCachedFileContent(absPath);
					const content = cached.content;
					const totalLines = cached.totalLines;

					output += `Lines: ${totalLines}\n`;
					output += `Estimated Tokens: ~${estimateTokens(content)}\n`;

					// Detect file type from extension
					const fileType = getFileType(absPath);
					output += `File Type: ${fileType}\n`;

					// `derived` and `notUtf8` record what the cache actually found for
					// this path, so the label cannot disagree with the content above.
					// Reading the file as UTF-8 never fails, since Node replaces bytes
					// that don't decode with U+FFFD, so only the raw bytes can tell.
					const encoding = cached.derived
						? 'Binary (Converted to Markdown)'
						: cached.notUtf8
							? 'Not valid UTF-8 (a legacy encoding such as Latin-1, Windows-1252 or Shift-JIS, or binary data)'
							: 'UTF-8';
					output += `Encoding: ${encoding}\n`;
				} catch (error: unknown) {
					// If we can't read it, mark as not readable
					output += `Readable: no\n`;
					const errorMessage = formatError(error);
					output += `Note: Could not read file - ${errorMessage}\n`;
				}
			} else if (type === 'directory') {
				output += `Note: Use list_directory tool to see directory contents\n`;
			} else if (type === 'symlink') {
				output += `Note: This is a symbolic link. Size reflects link metadata, not target.\n`;
			}

			output += `\n[Use read_file to view file contents]\n`;

			return output;
		}

		if (validateNotebookReadArgs(args)) {
			resolveFilePath(args.path, getSafeSessionCwd(), getWorkingRoots());
			const content = await readNotebookText(absPath);
			const output = formatNotebookRead(
				await parseNotebook(content),
				getNotebookRevision(content),
				args,
			);
			markFileSeen(absPath);
			return output;
		}

		// stat, not lstat: a symlink's own mtime/size never change when its
		// target does, so the stub check must compare the target's.
		const stats = await stat(absPath);

		// Images are sent as image parts so a vision-capable model can see them.
		// This runs before the text path below: decoding image bytes as UTF-8
		// yields garbage, and the read-tracker/stub logic only applies to text.
		if (mediaTypeForPath(absPath) && stats.isFile()) {
			const image = readImageFile(absPath);
			if (!image) {
				throw new Error(
					`"${args.path}" could not be read as an image. Its contents are not PNG, JPEG, GIF or WebP data; it may be a Git LFS pointer, an incomplete download or a different kind of file.`,
				);
			}
			return {
				llmContent: `[image: ${args.path} — ${image.mediaType}, ${stats.size} bytes]`,
				images: [image],
			};
		}

		if (stats.isFile()) {
			const stub = matchReadContent(
				absPath,
				stats,
				args.start_line,
				args.end_line,
			);
			if (stub) {
				return formatReadStub(args.path, stub.lineCount, stub.size);
			}
		}

		const cached = await getCachedFileContent(absPath);
		const content = cached.content;
		const totalLines = cached.totalLines;
		const effectiveLineCount = content.endsWith('\n')
			? totalLines - 1
			: totalLines;

		if (args.start_line !== undefined && args.start_line > effectiveLineCount) {
			throw new Error(
				`start_line ${args.start_line} exceeds file length (${effectiveLineCount} lines)`,
			);
		}

		if (content.length === 0) {
			// An empty file has been seen in full; allow edits/overwrites against it.
			markFileSeen(absPath);
			clearStaleFilePath(absPath);
			if (!cached.derived && !cached.notUtf8) {
				rememberFileSnapshot(absPath, content);
			}
			rememberReadContent(absPath, stats, 0, args.start_line, args.end_line);
			recordVisibilityReceipt(absPath, stats, undefined, undefined, content);
			return EMPTY_CONTENT_MARKER;
		}

		const lines = cached.lines;

		const previewOnly =
			args.start_line === undefined &&
			args.end_line === undefined &&
			totalLines > FILE_READ_PREVIEW_THRESHOLD_LINES;

		// Line ranges (or a large-file preview) — return content within the
		// tool-result character budget so the generic truncator cannot hide
		// lines that we already recorded as read.
		const startLine = args.start_line ? Math.max(1, args.start_line) : 1;
		let endLine = args.end_line
			? Math.min(totalLines, args.end_line)
			: totalLines;
		if (previewOnly) endLine = Math.min(FILE_READ_PREVIEW_LINES, totalLines);

		const linesToReturn: string[] = [];
		const hint = (lastLine: number) =>
			`\n\n[Truncated at line ${lastLine} of ${totalLines}. Use read_file with start_line: ${lastLine + 1} and end_line: ${totalLines} to continue.]`;
		// Reserve room for the continuation hint so the generic result cap
		// cannot remove content after we have recorded it as read.
		const budget = MAX_TOOL_RESULT_CHARS - hint(endLine).length;
		let length = 0;
		for (let i = startLine - 1; i < endLine; i++) {
			const line = lines[i] ?? '';
			const nextLength = length + (linesToReturn.length ? 1 : 0) + line.length;
			if (
				nextLength > budget &&
				!(
					i === endLine - 1 &&
					!previewOnly &&
					nextLength <= MAX_TOOL_RESULT_CHARS
				)
			) {
				if (linesToReturn.length === 0) {
					throw new Error(
						`Line ${startLine} is too long to return within read_file's output limit. Use execute_bash to inspect a smaller portion.`,
					);
				}
				endLine = i;
				break;
			}
			linesToReturn.push(line);
			length = nextLength;
		}
		const requestedEnd = args.end_line
			? Math.min(totalLines, args.end_line)
			: totalLines;
		const truncated = previewOnly || endLine < requestedEnd;
		const fullFileReturned =
			!truncated &&
			args.start_line === undefined &&
			args.end_line === undefined;

		// Content (full file or an explicit range) has been returned to the model,
		// so it has now "seen" this file for read-before-edit purposes.
		markFileSeen(absPath);
		clearStaleFilePath(absPath);
		rememberReadContent(
			absPath,
			stats,
			totalLines,
			truncated ? startLine : args.start_line,
			truncated ? endLine : args.end_line,
		);
		// Only the lines actually returned are visible. A complete full-file
		// read keeps the empty-range "whole file" receipt; everything else is
		// recorded as an explicit range so truncated content cannot hide.
		recordVisibilityReceipt(
			absPath,
			stats,
			fullFileReturned ? undefined : startLine,
			fullFileReturned ? undefined : endLine,
			content,
		);
		// Only a complete, editable text body proves the exact version needed by
		// write_file. A preview or range read may still authorize bounded edits,
		// but it cannot safely authorize a whole-file replacement.
		if (
			startLine === 1 &&
			endLine === totalLines &&
			!cached.derived &&
			!cached.notUtf8
		) {
			rememberFileSnapshot(absPath, content);
		}

		// Return content without line numbers for clean content-based editing
		return linesToReturn.join('\n') + (truncated ? hint(endLine) : '');
	} catch (error: unknown) {
		// Handle file not found and other filesystem errors
		if (
			error &&
			typeof error === 'object' &&
			'code' in error &&
			error.code === 'ENOENT'
		) {
			throw new Error(`File "${args.path}" does not exist`);
		}

		throw error;
	}
};

const readFileCoreTool = tool({
	description:
		'Read file contents instead of using shell commands. Request independent files together in one response. For a whole file, pass only path. PROGRESSIVE DISCLOSURE: Files ≤1500 lines return content directly when it fits the output limit. Larger files return a preview of up to 250 lines. Any truncated read includes a continuation hint - use start_line/end_line to read additional sections. Use metadata_only=true for file info (size, lines, type) without reading content. Repeating the same path and line range while the file is unchanged returns a short stub; pass start_line/end_line to read the body again. Image files (png, jpg, jpeg, gif, webp, up to 10 MB) are returned as images that a vision-capable model can see. Jupyter .ipynb files return a page of cells with source, saved output summaries and the revision for edit_notebook. Use start_cell/end_cell for notebook ranges.',
	inputSchema: jsonSchema<ReadFileArgs>({
		type: 'object',
		properties: {
			path: {
				type: 'string',
				description: 'The path to the file to read.',
			},
			start_line: {
				type: 'number',
				description:
					'Optional: Line number to start reading from (1-indexed). Use with end_line to read a specific range or continue a large-file preview.',
			},
			end_line: {
				type: 'number',
				description:
					'Optional: Line number to stop reading at (inclusive). Use with start_line to read a specific range or continue a large-file preview.',
			},
			start_cell: {
				type: 'integer',
				description: 'First notebook cell to read (zero-based).',
			},
			end_cell: {
				type: 'integer',
				description:
					'Last notebook cell to read (zero-based, inclusive). Results may be paginated.',
			},
			source_offset: {
				type: 'integer',
				description:
					'Continue long cell source at the provided UTF-16 offset. Set start_cell and end_cell to the same cell.',
			},
			metadata_only: {
				type: 'boolean',
				description:
					'Optional: If true, returns only file metadata (size, line count, type, encoding, modification time) without content. Useful for quickly checking file properties.',
			},
		},
		required: ['path'],
	}),
	execute: async (
		args: ReadFileArgs,
		_options: {toolCallId: string; messages: unknown[]},
	) => {
		dropUnusedRangeArgs(args);
		return await executeReadFile(args);
	},
});

const ReadFileFormatter = React.memo(
	({
		args,
		fileInfo,
	}: {
		args: {
			path?: string;
			file_path?: string;
			start_line?: number;
			end_line?: number;
			metadata_only?: boolean;
		};
		fileInfo: {
			totalLines: number;
			readLines: number;
			readEndLine: number;
			tokens: number;
			isPartialRead: boolean;
			isMetadataOnly: boolean;
			isTruncated: boolean;
			isImage: boolean;
		};
	}) => {
		const themeContext = React.useContext(ThemeContext);
		if (!themeContext) {
			throw new Error('ReadFileFormatter must be used within a ThemeProvider');
		}
		const {colors} = themeContext;
		const path = args.path || args.file_path || 'unknown';

		const messageContent = (
			<Box flexDirection="column">
				<Text color={colors.tool}>⚒ read_file</Text>

				<Box>
					<Text color={colors.secondary}>Path: </Text>
					<Box marginLeft={1} flexShrink={1}>
						<Text wrap="truncate-end" color={colors.text}>
							{path}
						</Text>
					</Box>
				</Box>

				{fileInfo.isMetadataOnly && (
					<Box>
						<Text color={colors.info}>(metadata only)</Text>
					</Box>
				)}

				{fileInfo.isImage && (
					<Box>
						<Text color={colors.info}>(image)</Text>
					</Box>
				)}

				{fileInfo.isImage ? null : fileInfo.isMetadataOnly ? (
					<>
						<Box>
							<Text color={colors.secondary}>Total lines: </Text>
							<Text color={colors.text}>
								{fileInfo.totalLines.toLocaleString('en-US')}
							</Text>
						</Box>
					</>
				) : (
					<>
						<Box>
							<Text color={colors.secondary}>Lines: </Text>
							<Text color={colors.text}>
								{args.start_line || 1} - {fileInfo.readEndLine}
								{fileInfo.isTruncated ? ` of ${fileInfo.totalLines}` : ''}
							</Text>
						</Box>
					</>
				)}

				{!fileInfo.isMetadataOnly && !fileInfo.isImage && (
					<Box>
						<Text color={colors.secondary}>Tokens: </Text>
						<Text color={colors.text}>
							~{fileInfo.tokens.toLocaleString('en-US')}
						</Text>
					</Box>
				)}
			</Box>
		);

		return <ToolMessage message={messageContent} hideBox={true} />;
	},
);

const readFileFormatter = async (
	args: {
		path?: string;
		file_path?: string;
		start_line?: number;
		end_line?: number;
		metadata_only?: boolean;
	},
	result?: string,
): Promise<React.ReactElement> => {
	// If result is an error message, don't try to read the file
	if (result && result.startsWith('Error:')) {
		return <></>;
	}

	// The flag that selects the metadata response shape in executeReadFile.
	// Boolean() rather than === true so the XML fallback's string 'true'
	// matches, and set before the read so a directory still renders the
	// metadata layout.
	const isMetadataOnly = Boolean(args.metadata_only);

	const requestedPath = args.path || args.file_path;
	if (!isMetadataOnly && requestedPath && isNotebookPath(requestedPath)) {
		return (
			<ToolMessage
				title="read_file"
				message={[requestedPath, result?.split('\n', 1)[0]]
					.filter(Boolean)
					.join('\n')}
			/>
		);
	}
	// An image read returns pixels, not lines, so there is no line range or
	// token count to show (and decoding the bytes as text would be wrong).
	const isImage =
		!isMetadataOnly &&
		typeof requestedPath === 'string' &&
		mediaTypeForPath(requestedPath) !== undefined;

	let fileInfo = {
		totalLines: 0,
		readLines: 0,
		readEndLine: 0,
		tokens: 0,
		isPartialRead: false,
		isMetadataOnly,
		isTruncated: false,
		isImage,
	};

	try {
		const path = args.path || args.file_path;
		if (!isImage && path && typeof path === 'string') {
			const absPath = resolve(getSafeSessionCwd(), path);
			// A denied file is not even read for the line counts shown here.
			if (isReadDenied(absPath)) throw new Error('read denied');
			const cached = await getCachedFileContent(absPath);
			const totalLines = cached.totalLines;

			const truncation = result?.match(
				/(?:^|\n)\[Truncated at line (\d+) of \d+\./,
			);
			const isTruncated = Boolean(truncation);

			// Calculate what was actually read
			const startLine = args.start_line || 1;
			const readEndLine = truncation
				? Number(truncation[1])
				: args.end_line || totalLines;
			const readLines = readEndLine - startLine + 1;
			const isPartialRead = startLine > 1 || readEndLine < totalLines;

			const tokens = isMetadataOnly ? 0 : result ? estimateTokens(result) : 0;

			fileInfo = {
				totalLines,
				readLines,
				readEndLine,
				tokens,
				isPartialRead,
				isMetadataOnly,
				isTruncated,
				isImage,
			};
		}
	} catch {
		// File doesn't exist or can't be read - keep default fileInfo
	}

	return <ReadFileFormatter args={args} fileInfo={fileInfo} />;
};

const readFileValidator = async (
	args: ReadFileArgs,
): Promise<{valid: true} | {valid: false; error: string}> => {
	dropUnusedRangeArgs(args);
	// Validate path boundary first to prevent directory traversal
	const cwd = getSafeSessionCwd();
	const root = getWorkingRoots();
	if (!isValidFilePath(args.path, root)) {
		return {
			valid: false,
			error: `Invalid file path: "${args.path}". Path must be within the project directory.`,
		};
	}

	// Verify the resolved path stays within project boundaries
	try {
		resolveFilePath(args.path, cwd, root);
	} catch (error) {
		const errorMessage = formatError(error);
		return {
			valid: false,
			error: `Path validation failed: ${errorMessage}`,
		};
	}

	const absPath = resolve(getSafeSessionCwd(), args.path);

	// denyRead (nanocoder.permissions.denyRead): refused before the existence
	// check, so the error is the same whether or not the file exists.
	const denied = readDenyError(absPath, args.path);
	if (denied) {
		return {valid: false, error: denied};
	}

	try {
		await access(absPath, constants.F_OK);
		if (!args.metadata_only && validateNotebookReadArgs(args)) {
			return {valid: true};
		}

		// Images are read as bytes, not text, so the line and minified-content
		// checks below do not apply. Only the size cap does.
		if (mediaTypeForPath(absPath)) {
			const imageStats = await stat(absPath);
			if (imageStats.isFile() && imageStats.size > MAX_IMAGE_BYTES) {
				return {
					valid: false,
					error: `Image "${args.path}" is ${imageStats.size} bytes, over the ${MAX_IMAGE_BYTES}-byte limit for images. Resize or compress it and try again.`,
				};
			}
			if (imageStats.isFile()) {
				return {valid: true};
			}
		}

		// Validate line range parameters
		if (args.start_line !== undefined && args.start_line < 1) {
			return {
				valid: false,
				error: 'start_line must be >= 1',
			};
		}

		if (args.end_line !== undefined && args.end_line < 0) {
			return {
				valid: false,
				error: 'end_line must be >= 1',
			};
		}

		if (
			args.start_line !== undefined &&
			args.end_line !== undefined &&
			args.end_line < args.start_line
		) {
			return {
				valid: false,
				error: 'end_line must be >= start_line',
			};
		}

		// Auto-clamp end_line to file length instead of erroring
		if (args.end_line !== undefined) {
			const cached = await getCachedFileContent(absPath);
			const totalLines = cached.totalLines;

			if (args.end_line > totalLines) {
				args.end_line = totalLines;
			}
		}

		// Check for minified/binary content (very long lines)
		// Skip this check for metadata_only requests
		if (!args.metadata_only) {
			const cached = await getCachedFileContent(absPath);

			// Binary files (images, archives, compiled output) decode to U+FFFD and
			// control characters. A NUL byte in the leading chunk is the usual tell.
			// Derived content (PDF/DOCX) is a markdown transcript, not the raw bytes.
			if (
				!cached.derived &&
				cached.content.slice(0, BINARY_DETECTION_CHUNK_CHARS).includes('\0')
			) {
				return {
					valid: false,
					error: `File "${args.path}" is a binary file and cannot be read as text. Use metadata_only to inspect its size and type.`,
				};
			}

			const allLines = cached.lines;
			const totalLines = cached.totalLines;
			const startLine = args.start_line ? Math.max(1, args.start_line) : 1;
			const endLine = args.end_line
				? Math.min(totalLines, args.end_line)
				: totalLines;

			for (let i = startLine - 1; i < endLine; i++) {
				const line = allLines[i];
				if (line && line.length > MAX_LINE_LENGTH_CHARS) {
					return {
						valid: false,
						error: `File "${args.path}" contains minified or binary content (line ${i + 1} has ${line.length} characters). This file cannot be read as it would consume excessive tokens without providing useful information.`,
					};
				}
			}
		}

		return {valid: true};
	} catch (error: unknown) {
		if (
			error &&
			typeof error === 'object' &&
			'code' in error &&
			error.code === 'ENOENT'
		) {
			return {
				valid: false,
				error: `File "${args.path}" does not exist`,
			};
		}
		const errorMessage = formatError(error);
		return {
			valid: false,
			error: `Cannot access file "${args.path}": ${errorMessage}`,
		};
	}
};

export const readFileTool: NanocoderToolExport = {
	name: 'read_file' as const,
	tool: readFileCoreTool,
	formatter: readFileFormatter,
	validator: readFileValidator,
	readOnly: true,
};
