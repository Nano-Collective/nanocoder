import {mkdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'ava';
import chalk from 'chalk';
import stripAnsi from 'strip-ansi';
import type {Colors} from '../types/markdown-parser.js';
import {parseMarkdown, parseMarkdownParts} from './index.js';

console.log(`\nindex.spec.ts`);

// Highlighting consults the `syntaxTheme` preference, so run against an empty
// config directory — a contributor who sets that preference must not change
// which colours these assertions see.
const testConfigDir = join(tmpdir(), `nanocoder-md-spec-${process.pid}`);

test.before(() => {
	mkdirSync(testConfigDir, {recursive: true});
	process.env.NANOCODER_CONFIG_DIR = testConfigDir;
});

test.after.always(() => {
	rmSync(testConfigDir, {recursive: true, force: true});
	delete process.env.NANOCODER_CONFIG_DIR;
});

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

// Inline code tests
test('parseMarkdown handles inline code', t => {
	const text = 'Use `npm install` to install packages';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('npm install'));
	t.false(result.includes('`npm install`'));
});

// Bold and italic tests
test('parseMarkdown handles bold text', t => {
	const text = 'This is **bold** text';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('bold'));
});

test('parseMarkdown handles italic text', t => {
	const text = 'This is *italic* text';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('italic'));
});

// Underscore preservation tests
test('parseMarkdown preserves underscores in identifiers', t => {
	const text =
		'Use `create_file`, `read_file`, or `search_file_contents` functions';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('create_file'));
	t.true(result.includes('read_file'));
	t.true(result.includes('search_file_contents'));
});

test('parseMarkdown preserves underscores in regular text', t => {
	const text = 'The variable_name and function_call should remain intact';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('variable_name'));
	t.true(result.includes('function_call'));
});

// Heading tests
test('parseMarkdown handles headings', t => {
	const text = '# Heading 1\n## Heading 2\n### Heading 3';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('Heading 1'));
	t.true(result.includes('Heading 2'));
	t.true(result.includes('Heading 3'));
});

// Link tests
test('parseMarkdown handles links', t => {
	const text = 'Visit [Google](https://google.com) for search';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('Google'));
	t.true(result.includes('https://google.com'));
});

// Blockquote tests
test('parseMarkdown handles blockquotes', t => {
	const text = '> This is a quote\n> Another line';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('This is a quote'));
	t.true(result.includes('Another line'));
});

// List tests
test('parseMarkdown handles unordered lists', t => {
	const text = '- Item 1\n- Item 2\n- Item 3';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('•'));
	t.true(result.includes('Item 1'));
	t.true(result.includes('Item 2'));
});

test('parseMarkdown handles ordered lists', t => {
	const text = '1. First\n2. Second\n3. Third';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('1.'));
	t.true(result.includes('2.'));
	t.true(result.includes('3.'));
	t.true(result.includes('First'));
	t.true(result.includes('Second'));
});

test('parseMarkdown handles nested/indented bullet lists', t => {
	const text = `- Top level item
  - Nested item 1
  - Nested item 2
    - Double nested
- Another top level`;
	const result = parseMarkdown(text, mockColors);
	const plainResult = stripAnsi(result);
	t.true(plainResult.includes('  • Nested item 1'));
	t.true(plainResult.includes('    • Double nested'));
});

test('parseMarkdown handles nested numbered lists', t => {
	const text = `1. First level
  1. Nested first
  2. Nested second
2. Back to first level`;
	const result = parseMarkdown(text, mockColors);
	const plainResult = stripAnsi(result);
	t.true(plainResult.includes('  1. Nested first'));
	t.true(plainResult.includes('  2. Nested second'));
});

// HTML entity tests
test('parseMarkdown decodes HTML entities', t => {
	const text = '&lt;div&gt; &amp; &copy;';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('<div>'));
	t.true(result.includes('&'));
	t.true(result.includes('©'));
});

// Table tests
test('parseMarkdown handles tables', t => {
	const text = `| Name | Age |
|------|-----|
| John | 25  |`;
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('Name'));
	t.true(result.includes('John'));
});

test('parseMarkdown renders tables with plain text (no markdown)', t => {
	const text = `| Command | Description |
|---------|-------------|
| \`npm install\` | Install dependencies |
| \`npm start\` | Start the application |`;
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('npm install'));
	t.true(result.includes('npm start'));
	t.false(result.includes('`npm install`'));
});

test('parseMarkdown keeps the last row of a table that ends the text', t => {
	// Replies are trimmed, so the final row has no newline after it. It used
	// to fall outside the rendered table as a raw markdown line.
	const text = `| A | B |
|---|---|
| a1 | b1 |
| a2 | b2 |`;
	const result = stripAnsi(parseMarkdown(text, mockColors));
	t.true(result.includes('a2'));
	t.false(/\|\s*a2\s*\|\s*b2\s*\|/.test(result));
	t.true(result.trimEnd().endsWith('┘'));
});

test('parseMarkdown renders a table without outer pipes', t => {
	// GFM allows `Name | Size` / `--- | ---:` without leading/trailing pipes;
	// the detector used to require them, so the whole table stayed raw text.
	const text = `Name | Size
--- | ---:
a.ts | 12
b.ts | 3400`;
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	const rows = result
		.split('\n')
		.filter(line => line.startsWith('│'))
		.map(line => line.slice(1, -1).split('│').map(cell => cell.trim()));
	t.deepEqual(rows, [
		['Name', 'Size'],
		['a.ts', '12'],
		['b.ts', '3400'],
	]);
});

test('parseMarkdown renders a table indented inside a list item', t => {
	const text = [
		'- item',
		'  | Name | Size |',
		'  | --- | ---: |',
		'  | a.ts | 12 |',
		'  | b.ts | 3400 |',
	].join('\n');
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	t.true(result.includes('• item'));
	const tableLines = result
		.split('\n')
		.filter(line => /[│┌└├]/.test(line));
	t.true(tableLines.length >= 5);
	t.true(tableLines.every(line => line.startsWith('  ')));
	t.true(tableLines.every(line => line.length <= 80));
});

test('parseMarkdown keeps paragraphs around a bare table outside the table', t => {
	const text = ['Intro', 'Name | Size', '--- | ---:', 'a.ts | 12', 'After'].join('\n');
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	t.true(result.includes('Intro'));
	t.true(result.includes('After'));
	const rows = result.split('\n').filter(line => line.startsWith('│'));
	t.is(rows.length, 2);
});

test('parseMarkdown leaves a four-space indented table as text', t => {
	// Four leading spaces are an indented code block in CommonMark, not a table
	const text = [
		'    | Name | Size |',
		'    | --- | --- |',
		'    | a.ts | 12 |',
	].join('\n');
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	t.false(result.includes('┌'));
});

test('parseMarkdown does not treat a standalone dash line as a separator', t => {
	const text = ['Name | Size', '---', 'a.ts | 12'].join('\n');
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	t.false(result.includes('┌'));
});

test('parseMarkdown leaves a table inside an unterminated code fence as text', t => {
	const text = ['```', '| A | B |', '|---|---|', '| a | b |'].join('\n');
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	t.false(result.includes('┌'));
});

test('parseMarkdown leaves a table inside a tilde fence as text', t => {
	const text = ['~~~', '| A | B |', '|---|---|', '| a | b |', '~~~'].join('\n');
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	t.false(result.includes('┌'));
});

test('parseMarkdown keeps an entity-encoded pipe inside a cell', t => {
	const text = [
		'| A | B |',
		'|---|---|',
		'| x | y&#124;z |',
		'| w | v&#x7C;u |',
	].join('\n');
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	const rows = result
		.split('\n')
		.filter(line => line.startsWith('│'))
		.map(line => line.slice(1, -1).split('│').map(cell => cell.trim()));
	t.deepEqual(rows, [
		['A', 'B'],
		['x', 'y|z'],
		['w', 'v|u'],
	]);
	// The restored pipe is planned into the column width: every table line
	// shares the same geometry (borders and rows of equal length).
	const tableLines = result.split('\n').filter(
		line => line.includes('│') || line.includes('─'),
	);
	t.true(tableLines.length > 0);
	const widths = new Set(tableLines.map(line => line.length));
	t.is(widths.size, 1);
});

test('parseMarkdown renders a table after a closed tilde fence', t => {
	const text = ['~~~', 'fenced', '~~~', '| A | B |', '|---|---|', '| a | b |'].join('\n');
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	t.true(result.includes('fenced'));
	t.true(result.includes('┌'));
	t.true(result.includes('a'));
});

test('parseMarkdown renders a table after a closed CRLF fence', t => {
	const text = ['~~~', 'fenced', '~~~', '| A | B |', '|---|---|', '| a | b |'].join('\r\n');
	const result = stripAnsi(parseMarkdown(text, mockColors, 80));
	t.true(result.includes('┌'));
	t.true(result.includes('a'));
});

test('parseMarkdown subtracts the table indent from the default terminal width', t => {
	const text = [
		'  | AAAA | B |',
		'  |---|---|',
		'  | aaaa | b |',
	].join('\n');
	const previousColumns = process.stdout.columns;
	process.stdout.columns = 12;
	try {
		const result = stripAnsi(parseMarkdown(text, mockColors));
		const tableLines = result.split('\n').filter(line => line.includes('│'));
		t.true(tableLines.length > 0);
		t.true(tableLines.every(line => line.length <= 12));
	} finally {
		process.stdout.columns = previousColumns;
	}
});

// Code block tests
test('parseMarkdown handles code blocks with language', t => {
	const text = '```javascript\nconst x = 5;\n```';
	const result = parseMarkdown(text, mockColors);
	const plainResult = stripAnsi(result);
	t.true(plainResult.includes('const x = 5'));
});

test('parseMarkdown handles code blocks without language', t => {
	const text = '```\nPlain code\n```';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('Plain code'));
});

test('parseMarkdown preserves HTML inside code blocks', t => {
	const text = '```html\n<div>Hello<br>World</div>\n&lt;span&gt;test&lt;/span&gt;\n```';
	const result = parseMarkdown(text, mockColors);
	const plainResult = stripAnsi(result);

	t.true(plainResult.includes('<br>'));
	t.true(plainResult.includes('&lt;span&gt;test&lt;/span&gt;'));
});

// Code blocks used to render in cli-highlight's own palette: the parser passed
// `theme: 'default'`, a string where the library expects a token -> formatter
// map, so the option was dropped. Colour must come from the caller's palette.
test('parseMarkdown highlights code blocks with the supplied colors', t => {
	// Two separate things are going on here, both load-bearing.
	//
	// chalk.level = 3 because the runner reports no colour support, so the
	// assertion would otherwise compare two unstyled strings.
	//
	// A distinct palette object because chalk bakes the colour MODEL into a
	// builder when the builder is created: chalk.hex() picks ansi16, ansi256
	// or truecolor from chalk.level at that moment. Whether to emit codes is
	// re-checked per call, but which codes is not. getSyntaxTheme memoises
	// per palette identity, so reusing mockColors here would reuse builders
	// frozen at the runner's default level - emitting [91m where the
	// assertion builds [38;2;... and the two would not match.
	const previousLevel = chalk.level;
	chalk.level = 3;
	try {
		const colors: Colors = {...mockColors, primary: '#ff0000'};
		const result = parseMarkdown('```javascript\nconst x = 5;\n```', colors);
		t.true(result.includes(chalk.hex(colors.primary)('const')));
	} finally {
		chalk.level = previousLevel;
	}
});

// Edge case tests
test('parseMarkdown does not create bullet list from hyphen in middle of line', t => {
	const text = 'This is not - a list';
	const result = parseMarkdown(text, mockColors);
	t.false(result.includes('•'));
	t.true(result.includes('This is not - a list'));
});

test('parseMarkdown does not format asterisks in math expressions', t => {
	const text = 'Calculate 5 * 3 * 2 = 30';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('5 * 3 * 2'));
});

test('parseMarkdown does not format asterisks in file globs', t => {
	const text = 'Match files with *.js or *.tsx patterns';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('*.js'));
	t.true(result.includes('*.tsx'));
});

test('parseMarkdown does not create heading from hash in middle of line', t => {
	const text = 'This # is not a heading';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('This # is not a heading'));
});

test('parseMarkdown preserves asterisks inside code blocks', t => {
	const text = '```javascript\nconst pattern = /\\*\\*/g;\n```';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('/\\*\\*/g') || result.includes('**'));
});

test('parseMarkdown preserves markdown-like syntax inside inline code', t => {
	const text = 'Use `**bold**` and `*italic*` syntax';
	const result = parseMarkdown(text, mockColors);
	// Code content should be preserved (though formatting may be applied by chalk)
	t.false(result.includes('`**bold**`'));
	t.false(result.includes('`*italic*`'));
});

test('parseMarkdown does not format single asterisk surrounded by word chars', t => {
	const text = 'The pointer syntax is char*ptr or int*value';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('char*ptr'));
	t.true(result.includes('int*value'));
});

// BR tag test
test('parseMarkdown converts <br> tags to newlines', t => {
	const text = 'Line one<br>Line two<br/>Line three<BR>Line four';
	const result = parseMarkdown(text, mockColors);
	const lines = result.split('\n');
	t.true(lines.length >= 4);
	t.true(result.includes('Line one'));
	t.true(result.includes('Line two'));
	t.false(result.includes('<br'));
});

// Spacing tests
test('parseMarkdown preserves spacing before bullet lists', t => {
	const text = `I can assist with tasks such as:

- First item
- Second item

Let me know what you'd like to work on.`;
	const result = parseMarkdown(text, mockColors);
	const lines = result.split('\n');
	const suchAsIndex = lines.findIndex(l => l.includes('I can assist'));
	const firstBulletIndex = lines.findIndex(l => l.includes('• First'));
	t.true(
		firstBulletIndex - suchAsIndex >= 2,
		'Should have blank line before list',
	);
});

// Mixed content tests
test('parseMarkdown handles mixed markdown features', t => {
	const text = `# Title

This is **bold** and *italic* text with \`code\`.

- List item 1
- List item 2

| Name | Value |
|------|-------|
| Test | 123   |`;
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('Title'));
	t.true(result.includes('bold'));
	t.true(result.includes('italic'));
	t.true(result.includes('•'));
	t.true(result.includes('Name'));
});

test('parseMarkdown handles plain text without markdown', t => {
	const text = 'This is just plain text without any formatting';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('This is just plain text'));
});

test('parseMarkdown handles empty string', t => {
	const result = parseMarkdown('', mockColors);
	t.is(result, '');
});

// Placeholder restoration test
test('parseMarkdown restores inline code placeholders correctly', t => {
	const text = 'Use `npm install` and `npm start` commands';
	const result = parseMarkdown(text, mockColors);
	t.true(result.includes('npm install'));
	t.true(result.includes('npm start'));
	t.false(result.includes('__INLINE_CODE'));
	t.false(result.includes('_INLINE'));
	t.false(result.includes('CODE_'));
});

test('parseMarkdown preserves literal placeholder tokens alongside real code', t => {
	const text = [
		'Literal __CODE_BLOCK_0__ and __INLINE_CODE_0__.',
		'',
		'```text',
		'const value = "real code";',
		'```',
		'',
		'Also `inline code`.',
	].join('\n');
	const result = parseMarkdown(text, mockColors);

	t.true(result.includes('__CODE_BLOCK_0__'));
	t.true(result.includes('__INLINE_CODE_0__'));
	t.true(result.includes('const value = "real code";'));
	t.true(result.includes('inline code'));
	t.false(result.includes('__NANOCODER_MD_'));
});

test('parseMarkdown avoids marker collisions after HTML entity decoding', t => {
	const text = [
		'&#95;_NANOCODER_MD_0__CODE_BLOCK_0__',
		'',
		'```text',
		'real code',
		'```',
	].join('\n');
	const result = parseMarkdown(text, mockColors);

	t.true(result.includes('__NANOCODER_MD_0__CODE_BLOCK_0__'));
	t.true(result.includes('real code'));
	t.false(result.includes('__NANOCODER_MD_1__'));
});

test('parseMarkdownParts preserves literal placeholder tokens alongside real code', t => {
	const text = [
		'Literal __CODE_BLOCK_0__ and __INLINE_CODE_0__.',
		'',
		'```text',
		'const value = "real code";',
		'```',
		'',
		'Also `inline code`.',
	].join('\n');
	const parts = parseMarkdownParts(text, mockColors);
	const textContent = parts
		.filter(part => part.type === 'text')
		.map(part => part.content)
		.join('');
	const codeContent = parts
		.filter(part => part.type === 'code')
		.map(part => part.content)
		.join('');

	t.true(textContent.includes('__CODE_BLOCK_0__'));
	t.true(textContent.includes('__INLINE_CODE_0__'));
	t.true(textContent.includes('inline code'));
	t.true(codeContent.includes('const value = "real code";'));
	t.false(`${textContent}${codeContent}`.includes('__NANOCODER_MD_'));
});

test('parseMarkdownParts preserves namespaced literal markers after entity decoding', t => {
	const text = [
		'&#95;_NANOCODER_MD_0__CODE_BLOCK_0__ and __NANOCODER_MD_1__INLINE_CODE_0__',
		'',
		'```text',
		'real code',
		'```',
		'',
		'Also `inline code`.',
	].join('\n');
	const parts = parseMarkdownParts(text, mockColors);
	const textContent = parts
		.filter(part => part.type === 'text')
		.map(part => part.content)
		.join('');
	const codeContent = parts
		.filter(part => part.type === 'code')
		.map(part => part.content)
		.join('');

	t.true(textContent.includes('__NANOCODER_MD_0__CODE_BLOCK_0__'));
	t.true(textContent.includes('__NANOCODER_MD_1__INLINE_CODE_0__'));
	t.true(textContent.includes('inline code'));
	t.true(codeContent.includes('real code'));
	t.false(`${textContent}${codeContent}`.includes('__NANOCODER_MD_2__'));
});

test('parseMarkdown leaves spaced multiplication asterisks unchanged', t => {
	const previousLevel = chalk.level;
	chalk.level = 3;
	try {
		const text = 'volume = width * height * depth';
		t.is(parseMarkdown(text, mockColors), text);
	} finally {
		chalk.level = previousLevel;
	}
});

test('parseMarkdown italicizes emphasis adjacent to punctuation', t => {
	const previousLevel = chalk.level;
	chalk.level = 3;
	try {
		const result = parseMarkdown('This is *important*. (*note*) here', mockColors);
		t.true(result.includes(chalk.hex(mockColors.text).italic('important')));
		t.true(result.includes(chalk.hex(mockColors.text).italic('note')));
		t.is(stripAnsi(result), 'This is important. (note) here');

		const listResult = parseMarkdown('- *item*.', mockColors);
		t.true(listResult.includes(chalk.hex(mockColors.text).italic('item')));
		t.is(stripAnsi(listResult), '• item.');
	} finally {
		chalk.level = previousLevel;
	}
});

test('parseMarkdown renders thematic breaks instead of bullet lists', t => {
	for (const divider of ['* * *', '***', '- - -', '---', '___']) {
		const plain = stripAnsi(parseMarkdown(divider, mockColors, 40));
		t.false(plain.includes('•'), divider);
		t.true(plain.includes('─'), divider);
	}
});

test('parseMarkdown preserves intraword asterisks like exponentiation and pointers', t => {
	const previousLevel = chalk.level;
	chalk.level = 3;
	try {
		t.is(parseMarkdown('2**10 and 3**4', mockColors), '2**10 and 3**4');
		t.is(parseMarkdown('char*ptr and int*val', mockColors), 'char*ptr and int*val');
	} finally {
		chalk.level = previousLevel;
	}
});

test('parseMarkdown handles nested emphasis and punctuation-adjacent bold', t => {
	const previousLevel = chalk.level;
	chalk.level = 3;
	try {
		const punctResult = parseMarkdown('**critical**. (**check**)', mockColors);
		t.true(punctResult.includes(chalk.hex(mockColors.text).bold('critical')));
		t.true(punctResult.includes(chalk.hex(mockColors.text).bold('check')));
		t.is(stripAnsi(punctResult), 'critical. (check)');

		const nested = parseMarkdown('**bold with *italic* inside** and ***both***', mockColors);
		t.is(stripAnsi(nested), 'bold with italic inside and both');

		const standaloneStrongItalic = parseMarkdown('***bold italic***', mockColors);
		t.is(stripAnsi(standaloneStrongItalic), 'bold italic');
		t.true(
			standaloneStrongItalic.includes(
				chalk.hex(mockColors.text).italic(chalk.hex(mockColors.text).bold('bold italic')),
			),
		);

		const mixedGlob = parseMarkdown('Match *.tsx or **/*.js and **real**!', mockColors);
		const plainMixed = stripAnsi(mixedGlob);
		t.true(plainMixed.includes('*.tsx'));
		t.true(plainMixed.includes('**/*.js'));
		t.true(mixedGlob.includes(chalk.hex(mockColors.text).bold('real')));

		// Escaped asterisks, unmatched closers, inline code next to *, list emphasis, and CommonMark rule of 3
		t.is(parseMarkdown('literal \\*not italic\\*', mockColors), 'literal \\*not italic\\*');
		t.is(parseMarkdown('foo* bar', mockColors), 'foo* bar');
		const codeItalic = parseMarkdown('*`code`*', mockColors);
		t.true(codeItalic.includes(chalk.italic(chalk.hex(mockColors.tool)('code'))));
		t.is(stripAnsi(codeItalic), 'code');
		const listItalic = parseMarkdown('- *item*', mockColors);
		t.true(listItalic.includes(chalk.hex(mockColors.text).italic('item')));
		t.is(stripAnsi(listItalic), '• item');
		const ruleOfThreeText = parseMarkdown('(*(a)**', mockColors);
		t.is(ruleOfThreeText, '(*(a)**');
	} finally {
		chalk.level = previousLevel;
	}
});

test('parseMarkdown supports emphasis spanning soft line breaks inside a paragraph', t => {
	const previousLevel = chalk.level;
	chalk.level = 3;
	try {
		const multilineBold = parseMarkdown('**bold\nspanning** lines', mockColors);
		t.true(multilineBold.includes(chalk.hex(mockColors.text).bold('bold\nspanning')));
		t.is(stripAnsi(multilineBold), 'bold\nspanning lines');

		const multilineWithCode = parseMarkdown('**bold with\n`code` inside**', mockColors);
		t.is(stripAnsi(multilineWithCode), 'bold with\ncode inside');
		t.false(multilineWithCode.includes('**'));

		const acrossBlankLine = parseMarkdown('**unclosed\n\n**closed**', mockColors);
		t.true(acrossBlankLine.includes('**unclosed'));
		t.true(acrossBlankLine.includes(chalk.hex(mockColors.text).bold('closed')));

		const acrossBlocks = parseMarkdown(
			'**before\n# Heading\n- first *\n- * second\n```js\nconst x = 1;\n```\nafter**',
			mockColors,
		);
		t.true(acrossBlocks.includes('**before'));
		t.true(acrossBlocks.includes('after**'));

		const quotedMultiline = parseMarkdown('> **quoted\n> line**', mockColors);
		t.is(stripAnsi(quotedMultiline), '> quoted\n> line');
		t.false(quotedMultiline.includes('**'));

		const crossQuote = parseMarkdown('**unquoted\n> quoted**', mockColors);
		t.true(crossQuote.includes('**unquoted'));

		const ruleUnderParagraph = parseMarkdown('Paragraph line\n---\nNext line\n***', mockColors);
		const ruleLines = stripAnsi(ruleUnderParagraph).split('\n');
		t.is(ruleLines[0], 'Paragraph line');
		t.true(ruleLines[1]?.includes('─'));
		t.is(ruleLines[2], 'Next line');
		t.true(ruleLines[3]?.includes('─'));
	} finally {
		chalk.level = previousLevel;
	}
});

test('parseMarkdown handles intraword and CJK asterisk emphasis without breaking operators', t => {
	const previousLevel = chalk.level;
	chalk.level = 3;
	try {
		const suffixAttached = parseMarkdown('**bold**text and text**bold**', mockColors);
		t.is(stripAnsi(suffixAttached), 'boldtext and textbold');
		t.is(suffixAttached, `${chalk.hex(mockColors.text).bold('bold')}text and text${chalk.hex(mockColors.text).bold('bold')}`);

		const cjkBold = parseMarkdown('日本語**強調**です', mockColors);
		t.is(cjkBold, `日本語${chalk.hex(mockColors.text).bold('強調')}です`);

		const cjkSpaced = parseMarkdown('日本語**強調 と 説明**です', mockColors);
		t.is(cjkSpaced, `日本語${chalk.hex(mockColors.text).bold('強調 と 説明')}です`);

		t.is(parseMarkdown('a**2 and b**3', mockColors), 'a**2 and b**3');
		const boldContainingPower = parseMarkdown('**value is 2**10**', mockColors);
		t.is(boldContainingPower, chalk.hex(mockColors.text).bold('value is 2**10'));
	} finally {
		chalk.level = previousLevel;
	}
});
