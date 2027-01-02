import {constants} from 'node:fs';
import {access, realpath, stat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {Box, Text} from 'ink';
import React from 'react';
import ToolMessage, {CappedLines} from '@/components/tool-message';
import {
	enforceFirewall,
	evaluateMutationEnvelope,
} from '@/firewall/mutation-firewall';
import {ThemeContext} from '@/hooks/useTheme';
import {getSafeSessionCwd} from '@/services/session-cwd';
import {EditRecoveryError} from '@/tools/file-ops/edit-recovery';
import {fitEditToLineEndings} from '@/tools/file-ops/line-endings';
import {
	countLiteralOccurrences,
	replaceFirstLiteral,
} from '@/tools/file-ops/literal-replace';
import {
	validateEditableEncoding,
	validateEditableFormat,
	validatePath,
} from '@/tools/file-ops/path-validators';
import {
	forgetReadContent,
	forgetVisibilityReceipt,
	getLineNumbersForText,
	hasSeenFile,
	hasVisibleLines,
	markFileSeen,
	matchesFileSnapshot,
	recordEditVisibility,
	rememberFileSnapshot,
} from '@/tools/runtime/read-tracker';
import {createFileToolApproval} from '@/tools/runtime/tool-approval';
import type {NanocoderToolExport} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {atomicWriteUserFile} from '@/utils/fs/atomic-write';
import {getCachedFileContent, invalidateCache} from '@/utils/fs/file-cache';
import {
	closeDiffInVSCode,
	isVSCodeConnected,
	sendFileChangeToVSCode,
} from '@/vscode/index';
import {matchesCurrentFileContent} from './file-snapshot';

interface DiffEditArgs {
	path: string;
	diff: string;
	description?: string;
}

export interface DiffEditBlock {
	search: string;
	replace: string;
}

const SEARCH_MARKER = '<<<<<<< SEARCH';
const SEPARATOR_MARKER = '=======';
const REPLACE_MARKER = '>>>>>>> REPLACE';

// Markers are recognized as complete lines only. A Markdown/reStructuredText
// underline such as `==========` contains the seven-character separator but is
// file content, and an inline `>>>>>>> REPLACE` in a string is too. Horizontal
// whitespace around a marker stays accepted for models that indent them.
const SEARCH_MARKER_LINE = /^[ \t]*<<<<<<< SEARCH[ \t]*\r?$/gm;
const SEPARATOR_MARKER_LINE = /^[ \t]*=======[ \t]*\r?$/gm;
const REPLACE_MARKER_LINE = /^[ \t]*>>>>>>> REPLACE[ \t]*\r?$/gm;

interface MarkerLine {
	// First character of the line, including its leading whitespace.
	start: number;
	// Position immediately after the line, before its LF when present.
	contentStart: number;
}

function findMarkerLine(
	diff: string,
	pattern: RegExp,
	fromIndex: number,
): MarkerLine | null {
	pattern.lastIndex = fromIndex;
	const match = pattern.exec(diff);
	if (!match) return null;
	return {
		start: match.index,
		contentStart: match.index + match[0].length,
	};
}

const DIFF_EDIT_CONTEXT_LINES = 3;
const MAX_DIFF_EDIT_RESULT_CHARS = 4000;

function capDiffEditResult(content: string): string {
	if (content.length <= MAX_DIFF_EDIT_RESULT_CHARS) return content;

	const marker = `\n... [Preview truncated: ${content.length} characters; use read_file with a narrow range to inspect omitted content] ...\n`;
	const remainingLength = MAX_DIFF_EDIT_RESULT_CHARS - marker.length;
	const headLength = Math.floor(remainingLength / 2);
	const tailLength = remainingLength - headLength;

	return `${content.slice(0, headLength)}${marker}${content.slice(-tailLength)}`;
}

function stripSingleBoundaryNewline(value: string): string {
	if (value.startsWith('\r\n')) return value.slice(2);
	if (value.startsWith('\n')) return value.slice(1);
	return value;
}

function stripTrailingBoundaryNewline(value: string): string {
	if (value.endsWith('\r\n')) return value.slice(0, -2);
	if (value.endsWith('\n')) return value.slice(0, -1);
	return value;
}

function normalizeBlockContent(value: string): string {
	return stripTrailingBoundaryNewline(stripSingleBoundaryNewline(value));
}

export function parseDiffEditBlocks(diff: string): DiffEditBlock[] {
	if (!diff || diff.trim().length === 0) {
		throw new Error(
			'diff cannot be empty. Provide at least one SEARCH/REPLACE block.',
		);
	}

	const blocks: DiffEditBlock[] = [];
	let index = 0;

	while (index < diff.length) {
		const searchMarkerMatch = findMarkerLine(diff, SEARCH_MARKER_LINE, index);
		if (!searchMarkerMatch) {
			if (diff.slice(index).trim().length > 0 && blocks.length === 0) {
				throw new Error(`Missing ${SEARCH_MARKER} marker.`);
			}
			break;
		}

		// Find the end of the block first, so a missing separator is reported
		// instead of borrowing the next block's.
		const replaceEndMatch = findMarkerLine(
			diff,
			REPLACE_MARKER_LINE,
			searchMarkerMatch.contentStart,
		);
		if (!replaceEndMatch) {
			throw new Error(
				`Diff block ${blocks.length + 1} is missing ${REPLACE_MARKER} marker.`,
			);
		}

		const separatorMatch = findMarkerLine(
			diff,
			SEPARATOR_MARKER_LINE,
			searchMarkerMatch.contentStart,
		);
		if (!separatorMatch || separatorMatch.start > replaceEndMatch.start) {
			throw new Error(
				`Diff block ${blocks.length + 1} is missing ${SEPARATOR_MARKER} separator.`,
			);
		}

		// A setext heading or a conflict marker is also a bare `=======` line.
		// Nothing says which one splits the block, and guessing wrong writes the
		// wrong text to the file.
		const secondSeparator = findMarkerLine(
			diff,
			SEPARATOR_MARKER_LINE,
			separatorMatch.contentStart,
		);
		if (secondSeparator && secondSeparator.start < replaceEndMatch.start) {
			throw new Error(
				`Diff block ${blocks.length + 1} is ambiguous: it has more than one ${SEPARATOR_MARKER} line. If a block is missing its ${REPLACE_MARKER} marker, add it. If the file itself contains a ${SEPARATOR_MARKER} line, leave that line out of the block or use string_replace.`,
			);
		}

		const search = normalizeBlockContent(
			diff.slice(searchMarkerMatch.contentStart, separatorMatch.start),
		);
		const replace = normalizeBlockContent(
			diff.slice(separatorMatch.contentStart, replaceEndMatch.start),
		);

		if (search.length === 0) {
			throw new Error(`Search block ${blocks.length + 1} cannot be empty.`);
		}

		blocks.push({search, replace});
		index = replaceEndMatch.contentStart;
	}

	if (blocks.length === 0) {
		throw new Error('No SEARCH/REPLACE blocks found in diff.');
	}

	return blocks;
}

/**
 * Fit every block to the file's line endings, so LF blocks from the model
 * match a CRLF file and replacement lines are written as CRLF.
 */
function fitBlocksToLineEndings(
	fileContent: string,
	blocks: DiffEditBlock[],
): DiffEditBlock[] {
	return blocks.map(block => {
		const {oldStr, newStr} = fitEditToLineEndings(
			fileContent,
			block.search,
			block.replace,
		);
		return {search: oldStr, replace: newStr};
	});
}

function validateBlocks(
	fileContent: string,
	blocks: DiffEditBlock[],
	path: string,
): string {
	const seenSearchBlocks = new Set<string>();

	blocks.forEach((block, index) => {
		const blockNumber = index + 1;
		if (seenSearchBlocks.has(block.search)) {
			throw new Error(
				`Search block ${blockNumber} duplicates an earlier search block. Each SEARCH block must target a distinct original file range.`,
			);
		}
		seenSearchBlocks.add(block.search);

		const occurrences = countLiteralOccurrences(fileContent, block.search);

		if (occurrences === 0) {
			throw new EditRecoveryError(
				`Search block ${blockNumber} was not found in file. The file may have changed since you last read it.`,
				path,
				fileContent,
				block.search,
				blockNumber,
			);
		}

		if (occurrences > 1) {
			throw new Error(
				`Search block ${blockNumber} matched ${occurrences} times. Add surrounding context so it is unique.`,
			);
		}
	});

	// A unique original match may disappear or become ambiguous after an edit.
	// Dry-run execution too, before approval or any file writes.
	return applyBlocks(fileContent, blocks);
}

function applyBlocks(fileContent: string, blocks: DiffEditBlock[]): string {
	let newContent = fileContent;

	blocks.forEach((block, index) => {
		const occurrences = countLiteralOccurrences(newContent, block.search);
		if (occurrences !== 1) {
			throw new Error(
				`Search block ${index + 1} could not be applied cleanly after earlier edits.`,
			);
		}

		newContent = replaceFirstLiteral(newContent, block.search, block.replace);
	});

	return newContent;
}

function formatUpdatedFileContext(
	originalContent: string,
	updatedContent: string,
	blocks: DiffEditBlock[],
): string {
	const lines = updatedContent.split('\n');
	let cumulativeOffset = 0;
	const changedRanges = blocks
		.map(block => ({
			block,
			originalIndex: originalContent.indexOf(block.search),
		}))
		.sort((a, b) => a.originalIndex - b.originalIndex)
		.map(({block, originalIndex}) => {
			const updatedIndex = originalIndex + cumulativeOffset;
			const changedStart = updatedContent
				.slice(0, updatedIndex)
				.split('\n').length;
			const replacementLineCount = Math.max(
				1,
				block.replace.split('\n').length,
			);
			const changedEnd = Math.min(
				lines.length,
				changedStart + replacementLineCount - 1,
			);

			cumulativeOffset += block.replace.length - block.search.length;
			return {
				changedStart,
				changedEnd,
				start: Math.max(1, changedStart - DIFF_EDIT_CONTEXT_LINES),
				end: Math.min(lines.length, changedEnd + DIFF_EDIT_CONTEXT_LINES),
			};
		});
	const changedRegionSummary = changedRanges
		.map(({changedStart, changedEnd}) =>
			changedStart === changedEnd
				? String(changedStart)
				: `${changedStart}-${changedEnd}`,
		)
		.join(', ');

	const contextWindows = changedRanges.reduce<
		Array<{start: number; end: number}>
	>((windows, range) => {
		const previous = windows.at(-1);
		if (previous && range.start <= previous.end + 1) {
			previous.end = Math.max(previous.end, range.end);
		} else {
			windows.push({...range});
		}
		return windows;
	}, []);

	return (
		`\n\nChanged regions: lines ${changedRegionSummary}.` +
		contextWindows
			.map(({start, end}, index) => {
				let context = `\n\nUpdated file context (lines ${start}-${end} of ${lines.length}):\n`;
				const previousEnd = contextWindows[index - 1]?.end ?? 0;
				if (start > previousEnd + 1) {
					context += `[... lines ${previousEnd + 1}-${start - 1} omitted ...]\n`;
				}

				for (let lineNumber = start; lineNumber <= end; lineNumber++) {
					const lineNumStr = String(lineNumber).padStart(4, ' ');
					context += `${lineNumStr}: ${lines[lineNumber - 1] || ''}\n`;
				}

				if (index === contextWindows.length - 1 && end < lines.length) {
					context += `[... lines ${end + 1}-${lines.length} omitted ...]\n`;
				}
				return context;
			})
			.join('')
	);
}

const executeDiffEdit = async (args: DiffEditArgs): Promise<string> => {
	const {path, diff} = args;
	const formatResult = validateEditableFormat(path);
	if (!formatResult.valid) {
		throw new Error(formatResult.error);
	}

	const absPath = resolve(getSafeSessionCwd(), path);
	const parsedBlocks = parseDiffEditBlocks(diff);
	const cached = await getCachedFileContent(absPath);
	const encodingResult = validateEditableEncoding(path, cached);
	if (!encodingResult.valid) {
		throw new Error(encodingResult.error);
	}
	const fileContent = cached.content;
	const blocks = fitBlocksToLineEndings(fileContent, parsedBlocks);
	const hadMatchingSnapshot =
		matchesFileSnapshot(absPath, fileContent) === true;

	const newContent = validateBlocks(fileContent, blocks, path);

	const firewallResult = evaluateMutationEnvelope(
		path,
		fileContent,
		newContent,
	);
	const firewallWarning = enforceFirewall(firewallResult);

	const expectedTargetPath = await realpath(absPath);
	const staleFileError = () =>
		new Error(
			`File "${path}" changed since it was read. Re-read it before editing.`,
		);
	if (
		!(await matchesCurrentFileContent(absPath, fileContent, expectedTargetPath))
	) {
		invalidateCache(absPath);
		forgetReadContent(absPath);
		forgetVisibilityReceipt(absPath);
		throw staleFileError();
	}

	await atomicWriteUserFile(absPath, newContent, async targetPath => {
		if (
			targetPath !== expectedTargetPath ||
			!(await matchesCurrentFileContent(
				absPath,
				fileContent,
				expectedTargetPath,
			))
		) {
			invalidateCache(absPath);
			forgetReadContent(absPath);
			forgetVisibilityReceipt(absPath);
			throw staleFileError();
		}
	});
	invalidateCache(absPath);
	markFileSeen(absPath);
	forgetReadContent(absPath);
	// Carry what the agent had read forward through the edit: each block
	// moves the lines below it and the written region counts as seen. Blocks
	// are applied in order, so positions follow the evolving content.
	try {
		const stats = await stat(absPath);
		if (hadMatchingSnapshot) rememberFileSnapshot(absPath, newContent);
		let working = fileContent;
		for (const block of blocks) {
			const blockLines = getLineNumbersForText(working, block.search);
			if (blockLines.length === 0) continue;
			recordEditVisibility(
				absPath,
				stats,
				blockLines[0],
				blockLines.length,
				block.replace.replace(/\r\n/g, '\n').split('\n').length,
				newContent,
			);
			working = replaceFirstLiteral(working, block.search, block.replace);
		}
	} catch {
		// If stat fails, fall back to file-level tracking only
	}

	const blockLabel = blocks.length === 1 ? 'block' : 'blocks';
	return (
		capDiffEditResult(
			`Successfully applied ${blocks.length} diff ${blockLabel}.${formatUpdatedFileContext(fileContent, newContent, blocks)}`,
		) + firewallWarning
	);
};

const diffEditCoreTool = tool({
	description:
		'Apply one or more SEARCH/REPLACE edit blocks to a file. Use this for weak local models when exact string_replace arguments are hard to produce. Every SEARCH block must match the file exactly once. Format: <<<<<<< SEARCH, old content, =======, new content, >>>>>>> REPLACE. Do not wrap the diff in a markdown code fence. Successful edits return bounded context around changed regions instead of the entire file. Missing SEARCH blocks return recovery evidence: verify the candidate and retry with its exact actualText; read the indicated range if text is omitted.',
	inputSchema: jsonSchema<DiffEditArgs>({
		type: 'object',
		properties: {
			path: {
				type: 'string',
				description: 'The path to the file to edit.',
			},
			diff: {
				type: 'string',
				description:
					'One or more SEARCH/REPLACE blocks using <<<<<<< SEARCH, =======, and >>>>>>> REPLACE markers. Do not wrap the diff in markdown code fences or backticks.',
			},
			description: {
				type: 'string',
				description:
					'Optional brief summary of the intent or purpose of this edit.',
			},
		},
		required: ['path', 'diff'],
	}),
	execute: async (args, _options) => {
		return await executeDiffEdit(args);
	},
});

function DiffEditPreview({
	args,
	result,
}: {
	args: DiffEditArgs;
	result?: string;
}) {
	const themeContext = React.useContext(ThemeContext);
	if (!themeContext) {
		throw new Error('ThemeContext is required');
	}
	const {colors} = themeContext;

	const {blocks, parseError} = React.useMemo<{
		blocks: DiffEditBlock[];
		parseError: string | null;
	}>(() => {
		try {
			return {blocks: parseDiffEditBlocks(args.diff), parseError: null};
		} catch (error) {
			return {blocks: [], parseError: formatError(error)};
		}
	}, [args.diff]);

	const messageContent = (
		<Box flexDirection="column">
			<Text color={colors.tool}>diff_edit</Text>
			{args.description && (
				<Box flexDirection="column">
					<Text color={colors.secondary}>Description:</Text>
					<Text color={colors.text}> {args.description}</Text>
				</Box>
			)}
			<Box>
				<Text color={colors.secondary}>Path: </Text>
				<Text color={colors.text}>{args.path}</Text>
			</Box>
			{result ? (
				<Text color={colors.success}>{result.split('\n\n')[0]}</Text>
			) : parseError ? (
				<Text color={colors.error}>{parseError}</Text>
			) : (
				<Box flexDirection="column" marginTop={1}>
					<CappedLines
						items={blocks.flatMap((block, index) => [
							{
								text: `Block ${index + 1}`,
								color: colors.secondary,
								changed: false,
							},
							...block.search.split('\n').map(line => ({
								text: `- ${line}`,
								color: colors.error,
								changed: true,
							})),
							...block.replace.split('\n').map(line => ({
								text: `+ ${line}`,
								color: colors.success,
								changed: true,
							})),
						])}
						isChange={row => row.changed}
						renderItem={(row, index) => (
							<Text key={index} color={row.color}>
								{row.text}
							</Text>
						)}
					/>
				</Box>
			)}
		</Box>
	);

	return <ToolMessage message={messageContent} hideBox={true} />;
}

const vscodeChangeIds = new Map<string, string>();

const diffEditFormatter = async (
	args: DiffEditArgs,
	result?: string,
): Promise<React.ReactElement> => {
	const absPath = resolve(getSafeSessionCwd(), args.path);

	if (result === undefined && isVSCodeConnected()) {
		try {
			const cached = await getCachedFileContent(absPath);
			const fileContent = cached.content;
			const blocks = fitBlocksToLineEndings(
				fileContent,
				parseDiffEditBlocks(args.diff),
			);
			const newContent = validateBlocks(fileContent, blocks, args.path);
			const changeId = sendFileChangeToVSCode(
				absPath,
				fileContent,
				newContent,
				'diff_edit',
				{path: args.path, diff: args.diff},
			);

			if (changeId) {
				const previousChangeId = vscodeChangeIds.get(absPath);
				if (previousChangeId) {
					closeDiffInVSCode(previousChangeId);
				}
				vscodeChangeIds.set(absPath, changeId);
			}
		} catch {
			// Preview rendering should not fail because VS Code diff setup failed.
		}
	} else if (result !== undefined && isVSCodeConnected()) {
		const changeId = vscodeChangeIds.get(absPath);
		if (changeId) {
			closeDiffInVSCode(changeId);
			vscodeChangeIds.delete(absPath);
		}
	}

	return <DiffEditPreview args={args} result={result} />;
};

const diffEditValidator = async (
	args: DiffEditArgs,
): Promise<{valid: true} | {valid: false; error: string}> => {
	const pathResult = validatePath(args.path);
	if (!pathResult.valid) return pathResult;

	const formatResult = validateEditableFormat(args.path);
	if (!formatResult.valid) return formatResult;

	let blocks: DiffEditBlock[];
	try {
		blocks = parseDiffEditBlocks(args.diff);
	} catch (error) {
		return {valid: false, error: formatError(error)};
	}

	const absPath = resolve(getSafeSessionCwd(), args.path);
	try {
		await access(absPath, constants.F_OK);
	} catch (error) {
		if (error && typeof error === 'object' && 'code' in error) {
			if (error.code === 'ENOENT') {
				return {
					valid: false,
					error: `File "${args.path}" does not exist`,
				};
			}
		}
		return {
			valid: false,
			error: `Cannot access file "${args.path}": ${formatError(error)}`,
		};
	}

	if (!hasSeenFile(absPath)) {
		return {
			valid: false,
			error: `You must read "${args.path}" before editing it. Call read_file on it first — if the file is over 300 lines, specify start_line and end_line to read its actual content, not just metadata — then retry diff_edit with SEARCH blocks copied from the file.`,
		};
	}

	try {
		const cached = await getCachedFileContent(absPath);
		const encodingResult = validateEditableEncoding(args.path, cached);
		if (!encodingResult.valid) return encodingResult;
		const fittedBlocks = fitBlocksToLineEndings(cached.content, blocks);
		validateBlocks(cached.content, fittedBlocks, args.path);

		// Line-level visibility check: ensure the agent has actually read the lines
		// in each SEARCH block. This prevents blind edits where the model hallucinates
		// SEARCH content it never saw.
		const allTargetLines: number[] = [];
		for (const block of fittedBlocks) {
			const blockLines = getLineNumbersForText(cached.content, block.search);
			allTargetLines.push(...blockLines);
		}

		if (allTargetLines.length > 0) {
			try {
				// stat, not lstat: read_file records a symlink target's stats.
				const stats = await stat(absPath);
				const visibilityCheck = hasVisibleLines(absPath, stats, allTargetLines);
				if (!visibilityCheck.visible) {
					return {
						valid: false,
						error:
							visibilityCheck.error ?? 'Lines in SEARCH blocks not visible',
					};
				}
			} catch {
				// If we can't stat the file, fall back to file-level check (already passed)
			}
		}
	} catch (error) {
		return {
			valid: false,
			error: formatError(error),
		};
	}

	return {valid: true};
};

export const diffEditTool: NanocoderToolExport = {
	name: 'diff_edit' as const,
	tool: diffEditCoreTool,
	formatter: diffEditFormatter,
	validator: diffEditValidator,
	approval: createFileToolApproval('diff_edit'),
};
