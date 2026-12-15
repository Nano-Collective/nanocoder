import {isAbsolute, relative, resolve} from 'node:path';
import {Box, Text} from 'ink';
import React from 'react';
import ToolMessage, {CappedLines} from '@/components/tool-message';
import {getColors} from '@/config/index';
import {getSyntaxTheme} from '@/config/themes';
import {DEFAULT_TERMINAL_COLUMNS} from '@/constants';
import {getProjectRoot, getSafeSessionCwd} from '@/services/session-cwd';
import {truncateAnsi} from '@/terminal/ansi-truncate';
import {highlight} from '@/terminal/highlighter';
import {normalizeIndentation} from '@/terminal/indentation-normalizer';
import {areLinesSimilar, computeInlineDiff} from '@/tools/file-ops/inline-diff';
import {fitEditToLineEndings} from '@/tools/file-ops/line-endings';
import {countLiteralOccurrences} from '@/tools/file-ops/literal-replace';
import {getLanguageFromExtension} from '@/tools/file-ops/programming-language-helper';
import type {Colors} from '@/types/index';
import {formatError} from '@/utils/error-formatter';
import {getCachedFileContent} from '@/utils/fs/file-cache';
import {truncateText} from '@/utils/truncate-text';

interface StringReplaceArgs {
	path: string;
	old_str: string;
	new_str: string;
	description?: string;
}

/**
 * The file the preview describes, as the user should see it. A relative
 * `path` resolves against the session cwd, which a bash `cd` moves, so show
 * it relative to the project root (or absolute outside it) instead of
 * echoing the argument.
 */
export function stringReplaceDisplayPath(path: string): string {
	const absPath = resolve(getSafeSessionCwd(), path);
	const fromRoot = relative(getProjectRoot(), absPath);
	if (fromRoot === '') return absPath;
	return fromRoot.startsWith('..') || isAbsolute(fromRoot) ? absPath : fromRoot;
}

/** Truncate a plain line to fit terminal width */
const truncateLine = (line: string, maxWidth: number): string =>
	truncateText(line, maxWidth, {unit: 'code-units'});

/**
 * Draw a line's leading and trailing whitespace as visible marks (· for a
 * space, → for a tab). Used for rows whose only change is whitespace at the
 * start or end, which would otherwise draw as two identical lines.
 */
const showEdgeWhitespace = (line: string): string =>
	line.replace(/^[ \t]+|[ \t]+$/g, whitespace =>
		whitespace.replace(/ /g, '·').replace(/\t/g, '→'),
	);

export async function formatStringReplacePreview(
	args: StringReplaceArgs,
	result?: string,
	colors?: Colors,
): Promise<React.ReactElement> {
	const themeColors = colors || getColors();
	const {path} = args;

	const terminalWidth = process.stdout.columns || DEFAULT_TERMINAL_COLUMNS;
	const lineNumPrefixWidth = 8;
	const availableWidth = Math.max(terminalWidth - lineNumPrefixWidth - 2, 20);

	const isResult = result !== undefined;
	const displayPath = stringReplaceDisplayPath(path);

	try {
		const absPath = resolve(getSafeSessionCwd(), path);
		const cached = await getCachedFileContent(absPath);
		const fileContent = cached.content;
		const fitted = fitEditToLineEndings(
			fileContent,
			args.old_str,
			args.new_str,
		);
		// After the write the file no longer holds old_str, so the fit cannot
		// tell an edit kept as sent (LF region of a mixed file). Use the text
		// that is actually in the file.
		const keptAsSent =
			isResult &&
			!fileContent.includes(fitted.newStr) &&
			fileContent.includes(args.new_str);
		const old_str = keptAsSent ? args.old_str : fitted.oldStr;
		const new_str = keptAsSent ? args.new_str : fitted.newStr;
		const ext = path.split('.').pop()?.toLowerCase() ?? '';
		const language = getLanguageFromExtension(ext);

		// Preview mode - validate old_str exists and is unique
		if (!isResult) {
			const occurrences = countLiteralOccurrences(fileContent, old_str);

			if (occurrences === 0) {
				return (
					<ToolMessage
						message={
							<Box flexDirection="column" marginBottom={1}>
								<Text color={themeColors.tool}>⚒ string_replace</Text>
								<Box>
									<Text color={themeColors.secondary}>Path: </Text>
									<Text wrap="truncate-end" color={themeColors.primary}>
										{displayPath}
									</Text>
								</Box>
								<Box flexDirection="column" marginTop={1}>
									<Text color={themeColors.error}>
										✗ Error: Content not found in file. The file may have
										changed since you last read it.
									</Text>
								</Box>
							</Box>
						}
						hideBox={true}
					/>
				);
			}

			if (occurrences > 1) {
				return (
					<ToolMessage
						message={
							<Box flexDirection="column">
								<Text color={themeColors.tool}>⚒ string_replace</Text>
								<Box>
									<Text color={themeColors.secondary}>Path: </Text>
									<Text wrap="truncate-end" color={themeColors.primary}>
										{displayPath}
									</Text>
								</Box>
								<Box flexDirection="column" marginTop={1}>
									<Text color={themeColors.error}>
										✗ Error: Found {occurrences} matches
									</Text>
									<Text color={themeColors.secondary}>
										Add more surrounding context to make the match unique.
									</Text>
								</Box>
							</Box>
						}
						hideBox={true}
					/>
				);
			}
		}

		// Find location of the match in the file
		const searchStr = isResult ? new_str : old_str;
		const matchIndex = fileContent.indexOf(searchStr);
		const beforeContent = fileContent.substring(0, matchIndex);
		const beforeLines = beforeContent.split('\n');
		const startLine = beforeLines.length;

		const oldStrLines = old_str.split('\n');
		const newStrLines = new_str.split('\n');
		const contentLines = isResult ? newStrLines : oldStrLines;
		const endLine = startLine + contentLines.length - 1;

		const allLines = fileContent.split('\n');
		const contextLines = 3;
		const showStart = Math.max(0, startLine - 1 - contextLines);
		const showEnd = Math.min(allLines.length - 1, endLine - 1 + contextLines);

		// Collect all lines for normalization
		const linesToNormalize: string[] = [];

		for (let i = showStart; i < startLine - 1; i++) {
			linesToNormalize.push(allLines[i] || '');
		}
		for (let i = 0; i < oldStrLines.length; i++) {
			linesToNormalize.push(oldStrLines[i] || '');
		}
		if (isResult) {
			for (let i = 0; i < newStrLines.length; i++) {
				linesToNormalize.push(allLines[startLine - 1 + i] || '');
			}
		} else {
			for (let i = 0; i < newStrLines.length; i++) {
				linesToNormalize.push(newStrLines[i] || '');
			}
		}
		const contextAfterStart = isResult
			? startLine - 1 + newStrLines.length
			: endLine;
		for (let i = contextAfterStart; i <= showEnd; i++) {
			linesToNormalize.push(allLines[i] || '');
		}

		const normalizedLines = normalizeIndentation(linesToNormalize);

		// Split normalized lines back into sections
		let lineIndex = 0;
		const contextBeforeCount = startLine - 1 - showStart;
		const normalizedContextBefore = normalizedLines.slice(
			lineIndex,
			lineIndex + contextBeforeCount,
		);
		lineIndex += contextBeforeCount;
		const normalizedOldLines = normalizedLines.slice(
			lineIndex,
			lineIndex + oldStrLines.length,
		);
		lineIndex += oldStrLines.length;
		const normalizedNewLines = normalizedLines.slice(
			lineIndex,
			lineIndex + newStrLines.length,
		);
		lineIndex += newStrLines.length;
		const normalizedContextAfter = normalizedLines.slice(lineIndex);

		// The diff compares the raw lines: normalized lines that differ only in
		// indentation are equal, which would hide an indentation-only edit.
		const rawOldLines = linesToNormalize.slice(
			contextBeforeCount,
			contextBeforeCount + oldStrLines.length,
		);
		const rawNewLines = linesToNormalize.slice(
			contextBeforeCount + oldStrLines.length,
			contextBeforeCount + oldStrLines.length + newStrLines.length,
		);

		// Render context before
		const contextBefore = normalizedContextBefore.map((line, i) => {
			const actualLineNum = showStart + i;
			const lineNumStr = String(actualLineNum + 1).padStart(4, ' ');
			let displayLine: string;
			try {
				displayLine = truncateAnsi(
					highlight(line, {language, theme: getSyntaxTheme(themeColors)}),
					availableWidth,
				);
			} catch {
				displayLine = truncateLine(line, availableWidth);
			}
			return (
				<Box key={`before-${i}`}>
					<Text color={themeColors.secondary}>{lineNumStr} </Text>
					<Text wrap="truncate-end">{displayLine}</Text>
				</Box>
			);
		});

		// Build unified diff
		const diffLines: React.ReactElement[] = [];
		// Indexes into diffLines of lines the replacement leaves as they were.
		const unchangedDiffRows = new Set<number>();
		let oldIdx = 0;
		let newIdx = 0;
		let diffKey = 0;

		while (
			oldIdx < normalizedOldLines.length ||
			newIdx < normalizedNewLines.length
		) {
			const oldLine =
				oldIdx < normalizedOldLines.length ? normalizedOldLines[oldIdx] : null;
			const newLine =
				newIdx < normalizedNewLines.length ? normalizedNewLines[newIdx] : null;

			const rawOldLine =
				oldIdx < rawOldLines.length ? rawOldLines[oldIdx] : null;
			const rawNewLine =
				newIdx < rawNewLines.length ? rawNewLines[newIdx] : null;

			if (oldLine !== null && newLine !== null && rawOldLine === rawNewLine) {
				unchangedDiffRows.add(diffLines.length);
				const lineNumStr = String(startLine + oldIdx).padStart(4, ' ');
				diffLines.push(
					<Box key={`diff-${diffKey++}`}>
						<Text color={themeColors.secondary}>{lineNumStr} </Text>
						<Text wrap="truncate-end">
							{truncateLine(oldLine, availableWidth)}
						</Text>
					</Box>,
				);
				oldIdx++;
				newIdx++;
			} else if (
				oldLine !== null &&
				newLine !== null &&
				areLinesSimilar(oldLine, newLine)
			) {
				// Only whitespace at the start or end changed, so show it.
				const whitespaceOnly =
					rawOldLine !== null &&
					rawNewLine !== null &&
					rawOldLine.trim() === rawNewLine.trim();
				const shownOldLine = whitespaceOnly
					? showEdgeWhitespace(rawOldLine)
					: oldLine;
				const shownNewLine = whitespaceOnly
					? showEdgeWhitespace(rawNewLine)
					: newLine;
				const truncatedOldLine = truncateLine(shownOldLine, availableWidth);
				const truncatedNewLine = truncateLine(shownNewLine, availableWidth);
				const segments = computeInlineDiff(truncatedOldLine, truncatedNewLine);
				const lineNumStr = String(startLine + oldIdx).padStart(4, ' ');

				const oldParts = segments
					.filter(seg => seg.type === 'unchanged' || seg.type === 'removed')
					.map((seg, s) => (
						<Text
							key={`old-seg-${s}`}
							bold={seg.type === 'removed'}
							underline={seg.type === 'removed'}
						>
							{seg.text}
						</Text>
					));

				diffLines.push(
					<Box key={`diff-${diffKey++}`}>
						<Text
							backgroundColor={themeColors.diffRemoved}
							color={themeColors.diffRemovedText}
						>
							{lineNumStr} -
						</Text>
						<Text
							wrap="truncate-end"
							backgroundColor={themeColors.diffRemoved}
							color={themeColors.diffRemovedText}
						>
							{oldParts}
						</Text>
					</Box>,
				);

				const newParts = segments
					.filter(seg => seg.type === 'unchanged' || seg.type === 'added')
					.map((seg, s) => (
						<Text
							key={`new-seg-${s}`}
							bold={seg.type === 'added'}
							underline={seg.type === 'added'}
						>
							{seg.text}
						</Text>
					));

				diffLines.push(
					<Box key={`diff-${diffKey++}`}>
						<Text
							backgroundColor={themeColors.diffAdded}
							color={themeColors.diffAddedText}
						>
							{lineNumStr} +
						</Text>
						<Text
							wrap="truncate-end"
							backgroundColor={themeColors.diffAdded}
							color={themeColors.diffAddedText}
						>
							{newParts}
						</Text>
					</Box>,
				);

				oldIdx++;
				newIdx++;
			} else if (oldLine !== null) {
				const lineNumStr = String(startLine + oldIdx).padStart(4, ' ');
				diffLines.push(
					<Box key={`diff-${diffKey++}`}>
						<Text
							backgroundColor={themeColors.diffRemoved}
							color={themeColors.diffRemovedText}
						>
							{lineNumStr} -
						</Text>
						<Text
							wrap="truncate-end"
							backgroundColor={themeColors.diffRemoved}
							color={themeColors.diffRemovedText}
						>
							{truncateLine(oldLine, availableWidth)}
						</Text>
					</Box>,
				);
				oldIdx++;
			} else if (newLine !== null) {
				const lineNumStr = String(startLine + newIdx).padStart(4, ' ');
				diffLines.push(
					<Box key={`diff-${diffKey++}`}>
						<Text
							backgroundColor={themeColors.diffAdded}
							color={themeColors.diffAddedText}
						>
							{lineNumStr} +
						</Text>
						<Text
							wrap="truncate-end"
							backgroundColor={themeColors.diffAdded}
							color={themeColors.diffAddedText}
						>
							{truncateLine(newLine, availableWidth)}
						</Text>
					</Box>,
				);
				newIdx++;
			}
		}

		// Render context after
		const lineDelta = newStrLines.length - oldStrLines.length;
		const contextAfter = normalizedContextAfter.map((line, i) => {
			const actualLineNum = endLine + i;
			const lineNumStr = String(actualLineNum + lineDelta + 1).padStart(4, ' ');
			let displayLine: string;
			try {
				displayLine = truncateAnsi(
					highlight(line, {language, theme: getSyntaxTheme(themeColors)}),
					availableWidth,
				);
			} catch {
				displayLine = truncateLine(line, availableWidth);
			}
			return (
				<Box key={`after-${i}`}>
					<Text color={themeColors.secondary}>{lineNumStr} </Text>
					<Text wrap="truncate-end">{displayLine}</Text>
				</Box>
			);
		});

		const rangeDesc =
			startLine === endLine
				? `line ${startLine}`
				: `lines ${startLine}-${endLine}`;

		return (
			<ToolMessage
				message={
					<Box flexDirection="column">
						<Text color={themeColors.tool}>⚒ string_replace</Text>
						{args.description && (
							<Box flexDirection="column">
								<Text color={themeColors.secondary}>Description:</Text>
								<Text color={themeColors.text}> {args.description}</Text>
							</Box>
						)}
						<Box>
							<Text color={themeColors.secondary}>Path: </Text>
							<Text wrap="truncate-end" color={themeColors.primary}>
								{displayPath}
							</Text>
						</Box>
						<Box>
							<Text color={themeColors.secondary}>Location: </Text>
							<Text color={themeColors.text}>{rangeDesc}</Text>
						</Box>
						<Box flexDirection="column" marginTop={1} marginBottom={1}>
							<Text color={themeColors.success}>
								{isResult ? '✓ Replace completed' : '✓ Replacing'}{' '}
								{oldStrLines.length} line{oldStrLines.length > 1 ? 's' : ''}{' '}
								with {newStrLines.length} line
								{newStrLines.length > 1 ? 's' : ''}
							</Text>
							<Box flexDirection="column">
								<CappedLines
									items={[...contextBefore, ...diffLines, ...contextAfter]}
									renderItem={line => line}
									isChange={(_, index) => {
										const row = index - contextBefore.length;
										return (
											row >= 0 &&
											row < diffLines.length &&
											!unchangedDiffRows.has(row)
										);
									}}
								/>
							</Box>
						</Box>
					</Box>
				}
				hideBox={true}
			/>
		);
	} catch (error) {
		return (
			<ToolMessage
				message={
					<Box flexDirection="column">
						<Text color={themeColors.tool}>⚒ string_replace</Text>
						<Box>
							<Text color={themeColors.secondary}>Path: </Text>
							<Text wrap="truncate-end" color={themeColors.primary}>
								{displayPath}
							</Text>
						</Box>
						<Box>
							<Text color={themeColors.error}>Error: </Text>
							<Text color={themeColors.error}>{formatError(error)}</Text>
						</Box>
					</Box>
				}
				hideBox={true}
			/>
		);
	}
}
