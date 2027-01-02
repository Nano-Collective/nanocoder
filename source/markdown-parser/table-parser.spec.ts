import {stripVTControlCharacters} from 'node:util';
import test from 'ava';
import type {Colors} from '../types/markdown-parser';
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

test('parseMarkdownTable pads short rows and drops extra cells to the header count', t => {
	const table = `| A | B | C |
|---|---|---|
| 1 | 2 |
| 3 | 4 | 5 | 6 |`;
	const result = parseMarkdownTable(table, mockColors, 80);
	t.deepEqual(getRenderedCells(result), [
		['A', 'B', 'C'],
		['1', '2', ''],
		['3', '4', '5'],
	]);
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

test('parseMarkdownTable right-aligns columns marked with ---:', t => {
	const table = `| Name | Size |
| --- | ---: |
| a.ts | 12 |
| b.ts | 3400 |`;
	const result = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 80));
	const dataRow = result.split('\n').find(line => line.includes('a.ts'));
	t.truthy(dataRow);
	// The Size cell keeps its left pad and pushes the value against the right pad
	t.regex(dataRow!.split('│')[2]!, /^ +12 $/);
});

test('parseMarkdownTable centres columns marked with :---:', t => {
	const table = `| Name | Size |
| --- | :---: |
| a | 12 |`;
	const result = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 80));
	const dataRow = result.split('\n').find(line => line.includes('12'));
	t.truthy(dataRow);
	const cell = dataRow!.split('│')[2]!;
	const leading = (cell.match(/^ +/) ?? [''])[0].length;
	const trailing = (cell.match(/ +$/) ?? [''])[0].length;
	t.true(Math.abs(leading - trailing) <= 1);
});

test('parseMarkdownTable draws a small table at its natural width', t => {
	const table = `| Name | Size |
| --- | ---: |
| a.ts | 12 |
| b.ts | 3400 |`;
	const at80 = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 80));
	const at120 = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 120));
	// No proportional upscale to the terminal: both render identically
	t.is(at80, at120);
	// content widths 4 and 4 => borders (3) + (4 + 2 padding) * 2 = 15 columns
	t.is(at80.split('\n')[0]!.length, 15);
	t.true(at80.trimEnd().endsWith('┘'));
	t.is(at80.split('\n').filter(line => line.startsWith('│')).length, 3);
});

test('parseMarkdownTable sizes columns by terminal width, not code units', t => {
	const table = `| W | N |
|---|---|
| 界界界 | 😀 |`;
	const result = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 80));
	t.true(result.includes('界界界'));
	t.true(result.includes('😀'));
	// 界界界 is 6 terminal columns wide, so the top border is 8 + 4 + 3 = 15
	t.is(result.split('\n')[0]!.length, 15);
});

test('parseMarkdownTable fits a minimal two-column table exactly at width 9', t => {
	const table = `| A | B |
|---|---|
| a | b |`;
	const result = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 9));
	t.true(result.split('\n').every(line => line.length <= 9));
	t.true(result.includes('┌'));
});

test('parseMarkdownTable keeps wider content wider when shrinking', t => {
	const table = `| AAAA | BB |  |  |  |  |
|---|---|---|---|---|---|
| ab |  |  |  |  |  |`;
	const result = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 28));
	const dataRow = result.split('\n').find(line => line.includes('ab'));
	t.truthy(dataRow);
	const cells = dataRow!.split('│');
	t.true(cells[1]!.length >= cells[2]!.length);
});

test('parseMarkdownTable does not truncate cells the renderer measures wider', t => {
	const table = '| X |\n|---|\n| a\u200Bb |';
	const result = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 80));
	t.true(result.includes('a\u200Bb'));
});

test('parseMarkdownTable does not truncate mixed-width cells the renderer measures wider', t => {
	const table = '| X |\n|---|\n| 界\u200Ba |';
	const result = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 80));
	t.true(result.includes('界\u200Ba'));
});

test('parseMarkdownTable wraps overflowing words within the terminal width', t => {
	const table = `| alpha | beta |
|---|---|
| one two three four | five six seven eight |`;
	const result = stripVTControlCharacters(parseMarkdownTable(table, mockColors, 40));
	t.true(result.split('\n').every(line => line.length <= 40));
	for (const word of ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight']) {
		t.true(result.includes(word), word);
	}
	t.true(result.includes('┌'));
});

test('parseMarkdownTable keeps short columns whole beside a long one', t => {
	const table = `| File | Status | Description |
|---|---|---|
| source/agent-loop/turn.ts | in progress | ${'Holds the retry loop and the guard rails. '.repeat(6)} |
| README.md | new | short |`;
	for (const width of [110, 100, 60]) {
		const result = stripVTControlCharacters(parseMarkdownTable(table, mockColors, width));
		t.true(result.split('\n').every(line => line.length <= width));
		t.false(result.includes('…'), result);
		t.regex(result, /│ File +│ Status +│ Description +│/);
		t.true(result.includes('│ in progress │'), result);
	}
});

test('parseMarkdownTable breaks long words instead of truncating them', t => {
	const word = 'https://example.com/a/very/long/path/that/never/ends/index.html';
	const result = stripVTControlCharacters(
		parseMarkdownTable(`| a | url |\n|---|---|\n| alpha | ${word} |`, mockColors, 40),
	);
	t.false(result.includes('…'), result);
	t.true(result.includes('│ alpha │'), result);
	t.true(result.replace(/[│\s]/g, '').includes(word), result);
});
