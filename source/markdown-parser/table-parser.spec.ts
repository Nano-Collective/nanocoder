import {stripVTControlCharacters} from 'node:util';
import test from 'ava';
import type {Colors} from '../types/markdown-parser';
import {parseMarkdown} from './index';
import {parseMarkdownTable} from './table-parser';

console.log(`\ntable-parser.spec.ts`);

const mockColors: Colors = {
	primary: '#3b82f6',
	secondary: '#6b7280',
	success: '#10b981',
	error: '#ef4444',
	warning: '#f59e0b',
	info: '#3b82f6',
	text: '#ffffff',
	tool: '#8b5cf6',
};

function getRenderedCells(output: string): string[][] {
	return stripVTControlCharacters(output)
		.split('\n')
		.filter(line => line.startsWith('│'))
		.map(line =>
			line
				.slice(1, -1)
				.split('│')
				.map(cell => cell.trim()),
		);
}

test('parseMarkdownTable handles simple two-column table', t => {
	const table = `| Name | Age |
|------|-----|
| John | 25  |
| Jane | 30  |`;
	const result = parseMarkdownTable(table, mockColors);
	t.true(result.includes('Name'));
	t.true(result.includes('Age'));
	t.true(result.includes('John'));
	t.true(result.includes('Jane'));
	t.true(result.includes('25'));
	t.true(result.includes('30'));
});

test('parseMarkdownTable handles table with varying cell lengths', t => {
	const table = `| Short | Very Long Column Name |
|-------|----------------------|
| A     | This is a much longer text |
| B     | Short |`;
	const result = parseMarkdownTable(table, mockColors);
	t.true(result.includes('Short'));
	t.true(result.includes('Very Long Column Name'));
	t.true(result.includes('This is a much longer text'));
});

test('parseMarkdownTable returns original text for invalid table', t => {
	const table = `Not a table at all`;
	const result = parseMarkdownTable(table, mockColors);
	t.is(result, table);
});

test('parseMarkdownTable returns original text for table without data rows', t => {
	const table = `| Name | Age |
|------|-----|`;
	const result = parseMarkdownTable(table, mockColors);
	t.is(result, table);
});

test('parseMarkdownTable handles table with empty cells', t => {
	const table = `| Name | Age |
|------|-----|
| John |     |
|      | 30  |`;
	const result = parseMarkdownTable(table, mockColors);
	t.deepEqual(getRenderedCells(result), [
		['Name', 'Age'],
		['John', ''],
		['', '30'],
	]);
});

test('parseMarkdownTable preserves column alignment when middle cell is empty', t => {
	const table = `| Name | Age | City  |
|------|-----|-------|
| John |     | Paris |`;
	const result = parseMarkdownTable(table, mockColors, 80);
	t.deepEqual(getRenderedCells(result), [
		['Name', 'Age', 'City'],
		['John', '', 'Paris'],
	]);
});

test('parseMarkdownTable preserves column alignment when last cell is empty', t => {
	const table = `| Col1 | Col2 | Col3 |
|------|------|------|
| 1    | 2    |      |`;
	const result = parseMarkdownTable(table, mockColors, 80);
	t.deepEqual(getRenderedCells(result), [
		['Col1', 'Col2', 'Col3'],
		['1', '2', ''],
	]);
});

test('parseMarkdownTable preserves empty middle cell without outer pipes', t => {
	const table = `A | B | C
---|---|---
1 |  | 3`;
	const result = parseMarkdownTable(table, mockColors, 80);
	t.deepEqual(getRenderedCells(result), [
		['A', 'B', 'C'],
		['1', '', '3'],
	]);
});

test('parseMarkdownTable preserves column alignment when header corner cell is empty', t => {
	const table = `|   | Mon | Tue |
|---|-----|-----|
| A | 1   | 2   |`;
	const result = parseMarkdownTable(table, mockColors, 80);
	t.deepEqual(getRenderedCells(result), [
		['', 'Mon', 'Tue'],
		['A', '1', '2'],
	]);
});

test('parseMarkdownTable keeps escaped pipes inside their cells', t => {
	const table = `| Option | Type |
|---|---|
| timeout | \`number \\| null\` |
| cmd | \`ls \\| wc -l\` |`;
	const result = parseMarkdownTable(table, mockColors, 80);
	t.deepEqual(getRenderedCells(result), [
		['Option', 'Type'],
		['timeout', 'number | null'],
		['cmd', 'ls | wc -l'],
	]);
});

test('parseMarkdownTable returns original text when separator row has blank cells', t => {
	const partialBlankSep = `| A | B |
|---|---|
| 1 | 2 |`;
	const oneBlankCellSep = `| A | B |
|---|   |
| 1 | 2 |`;
	const allBlankSep = `| A | B |
|   |   |
| 1 | 2 |`;

	t.not(parseMarkdownTable(partialBlankSep, mockColors, 80), partialBlankSep);
	t.is(parseMarkdownTable(oneBlankCellSep, mockColors, 80), oneBlankCellSep);
	t.is(parseMarkdownTable(allBlankSep, mockColors, 80), allBlankSep);
});

test('parseMarkdownTable returns original text when all headers and cells are empty', t => {
	const table = `|   |   |
|---|---|
|   |   |`;
	t.is(parseMarkdownTable(table, mockColors, 80), table);
});

test('parseMarkdownTable normalizes column count', t => {
	const table = `| A | B | C |
|---|---|---|
| 1 | 2 |
| 3 | 4 | 5 | 6 |`;
	const result = parseMarkdownTable(table, mockColors);
	// Should handle mismatched columns gracefully
	t.true(typeof result === 'string');
	t.true(result.length > 0);
});

test('parseMarkdownTable strips markdown from cells', t => {
	const table = `| Command | Description |
|---------|-------------|
| \`npm install\` | Install **dependencies** |
| \`npm start\` | Start the *application* |`;
	const result = parseMarkdownTable(table, mockColors);
	// Should have plain text (backticks and formatting removed)
	t.true(result.includes('npm install'));
	t.true(result.includes('npm start'));
	t.true(result.includes('dependencies'));
	t.true(result.includes('application'));
	// Should NOT have markdown syntax
	t.false(result.includes('`npm install`'));
	t.false(result.includes('**dependencies**'));
	t.false(result.includes('*application*'));
});

test('parseMarkdownTable strips HTML from cells', t => {
	const table = `| Name | Description |
|------|-------------|
| Test | Text with <br> tag |
| Another | Text with <b>bold</b> |`;
	const result = parseMarkdownTable(table, mockColors);
	t.true(result.includes('Text with  tag')); // HTML tag removed
	t.true(result.includes('Text with bold')); // HTML tags removed
	t.false(result.includes('<br>'));
	t.false(result.includes('<b>'));
});

test('parseMarkdownTable handles links in cells', t => {
	const table = `| Name | Link |
|------|------|
| Google | [Visit](https://google.com) |`;
	const result = parseMarkdownTable(table, mockColors);
	t.true(result.includes('Visit'));
	t.false(result.includes('[Visit]'));
	t.false(result.includes('(https://google.com)'));
});

test('parseMarkdownTable handles alignment markers', t => {
	const table = `| Left | Center | Right |
|:-----|:------:|------:|
| A    | B      | C     |`;
	const result = parseMarkdownTable(table, mockColors);
	t.true(result.includes('Left'));
	t.true(result.includes('Center'));
	t.true(result.includes('Right'));
});

test('parseMarkdownTable creates table with borders', t => {
	const table = `| A | B |
|---|---|
| 1 | 2 |`;
	const result = parseMarkdownTable(table, mockColors);
	// Should contain table border characters
	t.true(result.includes('─') || result.includes('│'));
});

const wideTable = `| Name | License | Stars | Language | Updated | Maintainer | Bundle | Downloads |
|------|---------|-------|----------|---------|------------|--------|-----------|
| solidjs | MIT | 32000 | TypeScript | 2024-05-01 | Ryan Carniato | 7kb | 1200000 |`;

test('parseMarkdownTable keeps a many-column table within the terminal width', t => {
	const result = parseMarkdownTable(wideTable, mockColors, 80);
	const lines = stripVTControlCharacters(result).split('\n');
	t.true(lines.every(line => line.length <= 80));
	t.true(lines[0].startsWith('┌'));
});

test('parseMarkdownTable leaves a table that cannot fit as markdown', t => {
	t.is(parseMarkdownTable(wideTable, mockColors, 20), wideTable);
});
test('parseMarkdownTable preserves generic types and angle-bracket comparisons in cells', t => {
	const table = `| Function | Returns |
|---|---|
| \`load()\` | \`Promise<Config>\` |
| \`keys()\` | \`Map<string, number>\` |
| fn | Promise<Config> |
| single | Foo<A> |
| \`cmp(a, b)\` | a < b > c |`;
	const result = parseMarkdownTable(table, mockColors, 100);
	t.deepEqual(getRenderedCells(result), [
		['Function', 'Returns'],
		['load()', 'Promise<Config>'],
		['keys()', 'Map<string, number>'],
		['fn', 'Promise<Config>'],
		['single', 'Foo<A>'],
		['cmp(a, b)', 'a < b > c'],
	]);
});

const renderPlain = (markdown: string, width = 80): string =>
	stripVTControlCharacters(parseMarkdown(markdown, mockColors, width));

test('renders a table without outer pipes', t => {
	const output = renderPlain('Name | Size\n--- | ---:\na.ts | 12\n');
	t.deepEqual(getRenderedCells(output), [
		['Name', 'Size'],
		['a.ts', '12'],
	]);
});

test('renders an indented table and keeps its indentation', t => {
	const output = renderPlain(
		'- Files:\n\n  | Name | Size |\n  | --- | --- |\n  | a.ts | 12 |\n',
		20,
	);
	const tableLines = output.split('\n').filter(line => /[┌│├└]/.test(line));
	t.is(tableLines.length, 5);
	t.true(tableLines.every(line => /^ {2}[┌│├└]/.test(line)));
	t.true(tableLines.every(line => line.length <= 20));
});

test('applies the alignment markers of the separator row', t => {
	const output = renderPlain(
		'| Left | Center | Right |\n| :--- | :---: | ---: |\n| a | b | c |\n',
	);
	t.true(output.includes('│ a    │   b    │     c │'));
});

test('draws a small table only as wide as its content', t => {
	const output = renderPlain('| A | B |\n|---|---|\n| 1 | 漢字 |\n', 200);
	t.true(output.includes('│ 1 │ 漢字 │'));
});

test('leaves table-like lines inside an unrecognised code fence alone', t => {
	const markdown = '~~~\nName | Size\n--- | ---\na.ts | 12\n~~~\n';
	t.is(renderPlain(markdown), markdown);
});

test('does not treat a line with a pipe above a thematic break as a table', t => {
	const markdown = 'run a | b\n---\nthen c | d\n';
	t.is(renderPlain(markdown), markdown);
});

test('ends a table without outer pipes at a list item', t => {
	const output = renderPlain('A | B\n--- | ---\n1 | 2\n- use x | y\n');
	t.is(getRenderedCells(output).length, 2);
	t.true(output.includes('• use x | y'));
});
