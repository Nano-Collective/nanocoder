import {createRequire} from 'node:module';
import chalk from 'chalk';
import {DEFAULT_TERMINAL_WIDTH} from '@/constants';
import type {Colors} from '../types/markdown-parser';
import {stripMarkdown} from './utils';

type TableConstructor = typeof import('cli-table3');
type ColumnAlignment = 'left' | 'center' | 'right';

let tableConstructor: TableConstructor | undefined;

function isEscapedPipe(text: string, pipeIndex: number): boolean {
	let backslashCount = 0;
	for (let index = pipeIndex - 1; index >= 0 && text[index] === '\\'; index--) {
		backslashCount++;
	}
	return backslashCount % 2 === 1;
}

function splitTableRow(line: string): string[] {
	let row = line.trim();
	if (row.startsWith('|')) row = row.slice(1);
	const lastCharacter = row.length - 1;
	if (row.endsWith('|') && !isEscapedPipe(row, lastCharacter)) {
		row = row.slice(0, -1);
	}

	const cells: string[] = [];
	let cell = '';
	for (let index = 0; index < row.length; index++) {
		const character = row[index];
		if (character === '|' && !isEscapedPipe(row, index)) {
			cells.push(cell.trim());
			cell = '';
		} else {
			cell += character;
		}
	}
	cells.push(cell.trim());
	return cells;
}

// A table row only ever needs a pipe that is not escaped; a line without one
// cannot be a header, separator or body row.
function hasUnescapedPipe(line: string): boolean {
	for (let index = 0; index < line.length; index++) {
		if (line[index] === '|' && !isEscapedPipe(line, index)) return true;
	}
	return false;
}

// Leading whitespace of a candidate table line. Four or more spaces (or a
// tab) mean an indented code block or a deeper container, not a table.
function getIndentPrefix(line: string): string | null {
	const indent = /^[ \t]*/.exec(line)?.[0] ?? '';
	if (indent.includes('\t')) return null;
	if (indent.length > 3) return null;
	return indent;
}

// A closing fence line: up to three leading spaces, then a run of the
// opening fence character at least as long as the opening run, then nothing
// but horizontal whitespace (an optional carriage return included).
function isFenceCloser(
	line: string,
	fence: {character: string; run: number},
): boolean {
	const body = line.replace(/^ {0,3}/, '');
	let run = 0;
	let index = 0;
	while (body[index] === fence.character) {
		run++;
		index++;
	}
	if (run < fence.run) return false;
	return /^[ \t]*\r?$/.test(body.slice(index));
}

// Lines that open another block-level structure: fences, headings, list
// markers and block quotes. A table header cannot start with any of them, and
// such a line ends a table body.
const blockStarterRegex =
	/^(?:`{3,}|~{3,}|#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s|>\s?)/;

function separatorAlignment(cell: string): ColumnAlignment | null {
	const match = /^(:?)(-+)(:?)$/.exec(cell);
	if (!match) return null;
	if (match[1] && match[3]) return 'center';
	if (match[3]) return 'right';
	return 'left';
}

let rendererStringWidth: ((text: string) => number) | undefined;

// cli-table3 measures cells with its own nested string-width (v4), whose
// zero-width, combining and wide-character handling differs from the
// app-level v8. Ask the renderer's own dependency for the exact metric so a
// cell is never planned narrower than the renderer will draw it. Resolving
// through cli-table3's entry keeps this working under pnpm without hardcoded
// store paths, and require.resolve does not load cli-table3 itself.
function getRendererStringWidth(): (text: string) => number {
	if (!rendererStringWidth) {
		const platformRequire = createRequire(import.meta.url);
		rendererStringWidth = createRequire(platformRequire.resolve('cli-table3'))(
			'string-width',
		) as (text: string) => number;
	}
	return rendererStringWidth;
}

function measureCellWidth(cell: string): number {
	return getRendererStringWidth()(cell);
}

function longestWordWidth(cell: string): number {
	return Math.max(0, ...cell.split(/\s+/).map(measureCellWidth));
}

// Columns up to this wide keep their full content width, and longer words are
// allowed to break, so one long column cannot crush the short ones.
const PROTECTED_COLUMN_WIDTH = 20;

/**
 * Content width of each column, never wider than its content. When everything
 * does not fit, short columns are kept whole first and the rest is shared
 * between the long ones in proportion to what they are still missing.
 */
function planColumnWidths(
	contentWidths: number[],
	wordWidths: number[],
	budget: number,
): number[] {
	const sum = (widths: number[]) => widths.reduce((a, b) => a + b, 0);
	const natural = contentWidths.map(width => Math.max(1, width));
	if (sum(natural) <= budget) return natural;

	const wordFloors = natural.map((width, index) =>
		Math.min(width, Math.max(1, wordWidths[index]), PROTECTED_COLUMN_WIDTH),
	);
	const wholeFloors = natural.map((width, index) =>
		width <= PROTECTED_COLUMN_WIDTH ? width : wordFloors[index],
	);
	const widths = sum(wholeFloors) <= budget ? wholeFloors : wordFloors;

	// Even one word per column is too much: narrow the widest columns.
	for (let excess = sum(widths) - budget; excess > 0; excess--) {
		widths[widths.indexOf(Math.max(...widths))]--;
	}

	const missing = natural.map((width, index) => width - widths[index]);
	const spare = budget - sum(widths);
	const totalMissing = sum(missing);
	return widths.map(
		(width, index) =>
			width + Math.floor((missing[index] / totalMissing) * spare),
	);
}

/** Split a word into pieces that fit `width`, after a separator if possible. */
function breakLongWord(word: string, width: number): string[] {
	const pieces: string[] = [];
	let piece = '';
	for (const {segment} of new Intl.Segmenter().segment(word)) {
		if (piece !== '' && measureCellWidth(piece + segment) > width) {
			const separator = piece.search(/[/\\_.,:;-][^/\\_.,:;-]*$/) + 1;
			const cut = separator > piece.length / 2 ? separator : piece.length;
			pieces.push(piece.slice(0, cut));
			piece = piece.slice(cut);
		}
		piece += segment;
	}
	pieces.push(piece);
	return pieces;
}

function getTableConstructor(): TableConstructor {
	if (!tableConstructor) {
		tableConstructor = createRequire(import.meta.url)(
			'cli-table3',
		) as TableConstructor;
	}

	return tableConstructor;
}

// Parse markdown tables using cli-table3
export function parseMarkdownTable(
	tableText: string,
	themeColors: Colors,
	width?: number,
	entityPipePrefix?: string,
): string {
	const lines = tableText.trim().split('\n');
	if (lines.length < 2) return tableText;

	// Split only on unescaped pipes; optional outer pipes are removed by the row parser.
	const rows = lines.map(splitTableRow);

	// Check if second row is a separator (e.g., |---|---|) and read the
	// column alignment from its markers (:---, :---:, ---:)
	const separatorRow = rows[1];
	const alignments = separatorRow?.map(cell => separatorAlignment(cell));
	const isSeparator =
		alignments !== undefined &&
		alignments.every(alignment => alignment !== null);
	if (!isSeparator || rows.length < 3) return tableText;

	// Only strip real HTML tags (not TypeScript generics like Promise<Config>, Foo<A>, or comparisons like a < b > c)
	const multiLetterHtmlTagRegex =
		/<\/?(?:br|em|strong|code|kbd|sub|sup|span|div|del|ins|mark|small|pre|tt|var|samp)(?:\s[^>]*)?\/?>/gi;
	const singleLetterHtmlTagRegex = /<\/?(?:b|i|a|p|u|s)(?:\s[^>]*)?\/?>/g;

	// Helper to clean cell content - preserve inline code spans verbatim, strip HTML/markdown outside them
	const cleanCell = (text: string): string => {
		// Treat escaped table pipes as literal pipes in the rendered cell
		// (including inside code spans per GFM), and restore entity-encoded
		// pipes held as placeholders: they are cell content, never structure,
		// and must be measured before the column widths are planned.
		let unescaped = text.replace(/\\\|/g, '|');
		if (entityPipePrefix) {
			unescaped = unescaped.split(entityPipePrefix).join('|');
		}

		let ns = 0;
		let codePrefix = `__NANOCODER_TBL_CODE_${ns}_`;
		while (unescaped.includes(codePrefix)) {
			ns++;
			codePrefix = `__NANOCODER_TBL_CODE_${ns}_`;
		}

		const codeSpans: string[] = [];
		const withPlaceholders = unescaped.replace(
			/`([^`]+)`/g,
			(_match, code: string) => {
				const idx = codeSpans.length;
				codeSpans.push(code);
				return `${codePrefix}${idx}__`;
			},
		);

		let result = withPlaceholders
			.replace(multiLetterHtmlTagRegex, '')
			.replace(singleLetterHtmlTagRegex, '');
		result = stripMarkdown(result);
		const placeholderRegex = new RegExp(`${codePrefix}(\\d+)__`, 'g');
		result = result.replace(
			placeholderRegex,
			(_match, idx: string) => codeSpans[Number(idx)] ?? '',
		);
		return result.trim();
	};

	// Extract header and data rows - clean all content
	const header = rows[0].map(cell => cleanCell(cell));
	const dataRows = rows.slice(2).map(row => row.map(cell => cleanCell(cell)));
	// Normalize every body row to the header column count: missing cells pad
	// with an empty string, extras are dropped, so the width budget is stable.
	for (const row of dataRows) {
		while (row.length < header.length) row.push('');
		row.length = header.length;
	}

	const terminalWidth =
		width || process.stdout.columns || DEFAULT_TERMINAL_WIDTH;
	const numCols = header.length;

	// Get max content width for each column, measured in terminal columns
	// (not code units) so wide characters size their column correctly.
	const contentWidths = header.map((cell, colIdx) => {
		let maxWidth = measureCellWidth(cell);
		for (const row of dataRows) {
			const cellWidth = measureCellWidth(row[colIdx] ?? '');
			if (cellWidth > maxWidth) maxWidth = cellWidth;
		}
		return maxWidth;
	});
	if (contentWidths.every(cellWidth => cellWidth === 0)) return tableText;

	// cli-table3's colWidths include the 1-space padding on each side of a
	// column, so the budget for them is the terminal width minus the vertical
	// borders (one per column plus both edges).
	const borderWidth = numCols + 1;
	const paddingWidth = 2;
	const availableWidth = terminalWidth - borderWidth;
	// A column needs one content column plus its two padding columns; if even
	// that cannot fit, leave the markdown as-is rather than draw borders that wrap.
	if (availableWidth < numCols * 3) return tableText;

	const contentBudget = availableWidth - paddingWidth * numCols;
	const wordWidths = header.map((cell, colIdx) =>
		Math.max(
			...[cell, ...dataRows.map(row => row[colIdx] ?? '')].map(
				longestWordWidth,
			),
		),
	);
	const cellWidths = planColumnWidths(contentWidths, wordWidths, contentBudget);
	const colWidths = cellWidths.map(cellWidth => cellWidth + paddingWidth);
	// cli-table3 truncates a word wider than its column with `…`; break it
	// across lines instead so no cell content is lost.
	const fitCell = (cell: string, colIdx: number) =>
		cell.replace(/\S+/g, word =>
			breakLongWord(word, cellWidths[colIdx] ?? 1).join('\n'),
		);

	// Create table with cli-table3 - full borders, alignment from the separator row
	const Table = getTableConstructor();
	const table = new Table({
		head: header.map((cell, colIdx) =>
			chalk.hex(themeColors.primary).bold(fitCell(cell, colIdx)),
		),
		colWidths: colWidths,
		colAligns: alignments as ColumnAlignment[],
		style: {
			head: [], // Don't apply default styles, we're using chalk
			border: ['gray'], // Subtle border color
			'padding-left': 1,
			'padding-right': 1,
		},
		chars: {
			top: '─',
			'top-mid': '┬',
			'top-left': '┌',
			'top-right': '┐',
			bottom: '─',
			'bottom-mid': '┴',
			'bottom-left': '└',
			'bottom-right': '┘',
			left: '│',
			'left-mid': '├',
			mid: '─',
			'mid-mid': '┼',
			right: '│',
			'right-mid': '┤',
			middle: '│',
		},
		wordWrap: true,
		wrapOnWordBoundary: true,
	});

	// Add data rows - don't style them, let cli-table3 handle layout
	for (const row of dataRows) {
		table.push(row.map(fitCell));
	}

	return table.toString();
}

// Scan text line by line for GFM tables and render each one. Unlike the old
// single-regex detector this accepts rows without outer pipes and tables
// indented by one to three spaces under a list item, while skipping lines
// inside fences that the fenced-code extraction did not consume (tilde
// fences and unterminated backtick fences).
export function renderMarkdownTables(
	text: string,
	themeColors: Colors,
	width?: number,
	protectedMarkerPrefix?: string,
	entityPipePrefix?: string,
): string {
	const lines = text.split('\n');
	const output: string[] = [];
	let index = 0;
	// Resolve the terminal budget once, so the leading indent is subtracted
	// from the default width as well, not only from an explicit one.
	const resolvedWidth =
		width ?? process.stdout.columns ?? DEFAULT_TERMINAL_WIDTH;
	// Residual fence state: set after an opening fence that the extraction
	// step left in place, cleared by the matching closing fence.
	let fence: {character: string; run: number} | null = null;

	while (index < lines.length) {
		const line = lines[index];

		if (fence) {
			output.push(line);
			if (isFenceCloser(line, fence)) fence = null;
			index++;
			continue;
		}

		const fenceStart = /^ {0,3}(`{3,}|~{3,})/.exec(line);
		if (fenceStart) {
			fence = {
				character: fenceStart[1][0],
				run: fenceStart[1].length,
			};
			output.push(line);
			index++;
			continue;
		}

		const indent = getIndentPrefix(line);
		const dedented = indent === null ? line : line.slice(indent.length);
		const headerCandidate =
			indent !== null &&
			line.trim() !== '' &&
			!isProtected(line, protectedMarkerPrefix) &&
			!blockStarterRegex.test(dedented) &&
			hasUnescapedPipe(dedented);

		if (headerCandidate && indent !== null) {
			const headerCells = splitTableRow(dedented);

			// The separator must be the next line, with the same indentation.
			const nextLine = lines[index + 1];
			let alignments: ColumnAlignment[] | null = null;
			if (
				nextLine !== undefined &&
				getIndentPrefix(nextLine) === indent &&
				!isProtected(nextLine, protectedMarkerPrefix)
			) {
				const separatorDedented = nextLine.slice(indent.length);
				if (hasUnescapedPipe(separatorDedented)) {
					const separatorCells = splitTableRow(separatorDedented);
					if (separatorCells.length === headerCells.length) {
						const parsed = separatorCells.map(cell => separatorAlignment(cell));
						if (parsed.every(alignment => alignment !== null)) {
							alignments = parsed as ColumnAlignment[];
						}
					}
				}
			}

			if (alignments !== null) {
				// Collect body rows: same indentation, an unescaped pipe, no
				// protected marker, and not the start of another block.
				let end = index + 2;
				while (end < lines.length) {
					const bodyLine = lines[end];
					const bodyIndent = getIndentPrefix(bodyLine);
					const bodyDedented =
						bodyIndent === null ? bodyLine : bodyLine.slice(bodyIndent.length);
					if (
						bodyIndent !== indent ||
						bodyLine.trim() === '' ||
						!hasUnescapedPipe(bodyDedented) ||
						blockStarterRegex.test(bodyDedented) ||
						isProtected(bodyLine, protectedMarkerPrefix)
					) {
						break;
					}
					end++;
				}

				// A header with a separator but no body row is not a table.
				if (end > index + 2) {
					const blockText = lines
						.slice(index, end)
						.map(line => line.slice(indent.length))
						.join('\n');
					const rendered = parseMarkdownTable(
						blockText,
						themeColors,
						Math.max(resolvedWidth - indent.length, 1),
						entityPipePrefix,
					);
					if (rendered === blockText) {
						// The renderer declined (too narrow or all empty): keep the source lines.
						output.push(...lines.slice(index, end));
					} else {
						output.push(
							...rendered
								.split('\n')
								.map(renderedLine => indent + renderedLine),
						);
					}
					index = end;
					continue;
				}
			}
		}

		output.push(line);
		index++;
	}

	return output.join('\n');
}

function isProtected(
	line: string,
	protectedMarkerPrefix: string | undefined,
): boolean {
	return (
		protectedMarkerPrefix !== undefined && line.includes(protectedMarkerPrefix)
	);
}
