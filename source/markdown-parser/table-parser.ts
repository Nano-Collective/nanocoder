import {createRequire} from 'node:module';
import chalk from 'chalk';
import {DEFAULT_TERMINAL_WIDTH, TABLE_COLUMN_MIN_WIDTH} from '@/constants';
import type {Colors} from '../types/markdown-parser';
import {stripMarkdown} from './utils';

type TableConstructor = typeof import('cli-table3');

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
): string {
	const lines = tableText.trim().split('\n');
	if (lines.length < 2) return tableText;

	// Split only on unescaped pipes; optional outer pipes are removed by the row parser.
	const rows = lines.map(splitTableRow);

	// Check if second row is separator (e.g., |---|---|)
	const separatorRow = rows[1];
	const isSeparator = separatorRow?.every(cell => /^:?-+:?$/.test(cell));
	if (!isSeparator || rows.length < 3) return tableText;

	// Only strip real HTML tags (not TypeScript generics like Promise<Config>, Foo<A>, or comparisons like a < b > c)
	const multiLetterHtmlTagRegex =
		/<\/?(?:br|em|strong|code|kbd|sub|sup|span|div|del|ins|mark|small|pre|tt|var|samp)(?:\s[^>]*)?\/?>/gi;
	const singleLetterHtmlTagRegex = /<\/?(?:b|i|a|p|u|s)(?:\s[^>]*)?\/?>/g;

	// Helper to clean cell content - preserve inline code spans verbatim, strip HTML/markdown outside them
	const cleanCell = (text: string): string => {
		// Treat escaped table pipes as literal pipes in the rendered cell (including inside code spans per GFM).
		const unescaped = text.replace(/\\\|/g, '|');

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

	// Calculate widths from cleaned content
	const headerWidths = header.map(cell => cell.length);
	const dataWidths = dataRows.map(row => row.map(cell => cell.length));

	// Calculate column widths properly
	const terminalWidth =
		width || process.stdout.columns || DEFAULT_TERMINAL_WIDTH;
	const numCols = header.length;

	// Get max content width for each column
	const contentWidths = headerWidths.map((headerWidth, colIdx) => {
		let maxWidth = headerWidth;
		for (const rowWidths of dataWidths) {
			if (rowWidths[colIdx]) {
				maxWidth = Math.max(maxWidth, rowWidths[colIdx]);
			}
		}
		return maxWidth;
	});

	// Calculate available width (accounting for borders and padding)
	const borderWidth = numCols + 1; // vertical bars
	const paddingWidth = numCols * 2; // 1 space on each side of each column
	const availableWidth = terminalWidth - borderWidth - paddingWidth;

	// Distribute width proportionally
	const totalContentWidth = contentWidths.reduce((a, b) => a + b, 0);
	if (totalContentWidth === 0) return tableText;

	const colWidths = contentWidths.map(width =>
		Math.max(
			TABLE_COLUMN_MIN_WIDTH,
			Math.floor((width / totalContentWidth) * availableWidth),
		),
	);

	// With enough columns the minimum-width floor pushes the total past the
	// terminal, so take the excess back from the widest columns. A column needs
	// 3 cells (1 character plus padding); if even that can't fit, leave the
	// markdown as-is rather than draw borders that wrap.
	let excess = colWidths.reduce((a, b) => a + b, 0) - availableWidth;
	while (excess > 0) {
		const widest = Math.max(...colWidths);
		if (widest <= 3) return tableText;
		colWidths[colWidths.indexOf(widest)]--;
		excess--;
	}

	// Create table with cli-table3 - full borders, proper alignment
	const Table = getTableConstructor();
	const table = new Table({
		head: header.map(cell => chalk.hex(themeColors.primary).bold(cell)),
		colWidths: colWidths,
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
		table.push(row);
	}

	return table.toString();
}
