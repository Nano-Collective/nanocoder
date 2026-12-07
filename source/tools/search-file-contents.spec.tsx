import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, parse as parsePath} from 'node:path';
import test from 'ava';
import {render} from 'ink-testing-library';
import React from 'react';
import {themes} from '../config/themes';
import {ThemeContext} from '../hooks/useTheme';
import {
	resetSessionCwd,
	setProjectRoot,
	setSessionCwd,
} from '../services/session-cwd';
import {stringReplaceTool} from './file-ops/string-replace';
import {readFileTool} from './read-file';
import {clearReadTracker} from './runtime/read-tracker';
import {searchFileContentsTool} from './search-file-contents';

// ============================================================================
// Test Helpers
// ============================================================================

console.log(`\nsearch-file-contents.spec.tsx – ${React.version}`);

// Create a mock theme provider for tests
function TestThemeProvider({children}: {children: React.ReactNode}) {
	const themeContextValue = {
		currentTheme: 'tokyo-night' as const,
		colors: themes['tokyo-night'].colors,
		setCurrentTheme: () => {},
	};

	return (
		<ThemeContext.Provider value={themeContextValue}>
			{children}
		</ThemeContext.Provider>
	);
}

// ============================================================================
// Tests for SearchFileContentsFormatter Component Rendering
// ============================================================================

test('SearchFileContentsFormatter renders with query', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{query: 'handleSubmit', maxResults: 30},
		'Found 12 matches',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /search_file_contents/);
	t.regex(output!, /handleSubmit/);
	t.regex(output!, /12/);
});

test('SearchFileContentsFormatter shows case sensitive indicator', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{query: 'TestClass', caseSensitive: true},
		'Found 5 matches',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Case sensitive:/);
	t.regex(output!, /yes/);
});

test('SearchFileContentsFormatter shows 0 results when no matches', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({query: 'nonexistent'}, 'No matches found');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /0/);
});

test('SearchFileContentsFormatter handles error results gracefully', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({query: 'test'}, 'Error: Something went wrong');
	const {lastFrame} = render(element);

	// Should return empty fragment for errors
	const output = lastFrame();
	t.is(output, '');
});

test('SearchFileContentsFormatter displays query parameter', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{query: 'importantFunction', maxResults: 30},
		'Found 8 matches',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.regex(output!, /Query:/);
	t.regex(output!, /importantFunction/);
});

test('SearchFileContentsFormatter displays match count', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({query: 'const'}, 'Found 42 matches');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.regex(output!, /Matches:/);
	t.regex(output!, /42/);
});

test('SearchFileContentsFormatter renders without crashing', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter({query: 'test'}, 'Found 3 matches');
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	// Should render without errors
	t.truthy(lastFrame());
});

// ============================================================================
// Tests for search_file_contents Tool Handler - Gitignore Integration
// ============================================================================

test.serial('search_file_contents respects .gitignore patterns', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-search-contents-gitignore-temp');

	try {
		// Create test directory structure
		mkdirSync(testDir, {recursive: true});
		mkdirSync(join(testDir, 'src'), {recursive: true});
		mkdirSync(join(testDir, 'ignored-dir'), {recursive: true});

		// Create .gitignore
		writeFileSync(join(testDir, '.gitignore'), 'ignored-dir/\n*.ignore.txt\n');

		// Create test files
		writeFileSync(
			join(testDir, 'src', 'test.ts'),
			'const testValue = "hello";',
		);
		writeFileSync(
			join(testDir, 'ignored-dir', 'ignored.ts'),
			'const testValue = "world";',
		);
		writeFileSync(join(testDir, 'file.ignore.txt'), 'const testValue = true;');
		writeFileSync(join(testDir, 'normal.txt'), 'const testValue = true;');

		const originalCwd = process.cwd();

		try {
			process.chdir(testDir);

			const result = await searchFileContentsTool.tool.execute!(
				{
					query: 'testValue',
					maxResults: 30,
				},
				{toolCallId: 'test', messages: []},
			);

			t.false(
				result.includes('ignored-dir'),
				'Should not include ignored directory',
			);
			t.false(
				result.includes('file.ignore.txt'),
				'Should not include ignored pattern',
			);
			t.true(
				result.includes('src/test.ts') || result.includes('normal.txt'),
				'Should include non-ignored files',
			);
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'search_file_contents uses hardcoded ignores when no .gitignore exists',
	async t => {
		t.timeout(10000);
		const testDir = join(
			process.cwd(),
			'test-search-contents-no-gitignore-temp',
		);

		try {
			// Create test directory without .gitignore
			mkdirSync(testDir, {recursive: true});
			mkdirSync(join(testDir, 'node_modules'), {recursive: true});
			mkdirSync(join(testDir, 'src'), {recursive: true});

			// Create test files
			writeFileSync(
				join(testDir, 'node_modules', 'package.js'),
				'const searchTerm = true;',
			);
			writeFileSync(
				join(testDir, 'src', 'index.js'),
				'const searchTerm = true;',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'searchTerm',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.false(
					result.includes('node_modules'),
					'Should ignore node_modules by default',
				);
				t.true(
					result.includes('src/index.js'),
					'Should include non-ignored files',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents handles multiple .gitignore patterns',
	async t => {
		t.timeout(10000);
		const testDir = join(
			process.cwd(),
			'test-search-contents-multi-ignore-temp',
		);

		try {
			// Create test directory structure
			mkdirSync(testDir, {recursive: true});
			mkdirSync(join(testDir, 'src'), {recursive: true});
			mkdirSync(join(testDir, 'temp'), {recursive: true});
			mkdirSync(join(testDir, 'cache'), {recursive: true});

			// Create .gitignore with multiple patterns
			writeFileSync(
				join(testDir, '.gitignore'),
				'temp/\ncache/\n*.tmp\n*.log\n',
			);

			// Create test files
			writeFileSync(
				join(testDir, 'src', 'app.ts'),
				'const searchQuery = "test";',
			);
			writeFileSync(
				join(testDir, 'temp', 'file.ts'),
				'const searchQuery = "temp";',
			);
			writeFileSync(
				join(testDir, 'cache', 'data.ts'),
				'const searchQuery = "cache";',
			);
			writeFileSync(join(testDir, 'debug.log'), 'searchQuery found');
			writeFileSync(join(testDir, 'temp.tmp'), 'searchQuery here');

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'searchQuery',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('src/app.ts'), 'Should include normal files');
				t.false(result.includes('temp/'), 'Should ignore temp directory');
				t.false(result.includes('cache/'), 'Should ignore cache directory');
				t.false(result.includes('debug.log'), 'Should ignore .log files');
				t.false(result.includes('temp.tmp'), 'Should ignore .tmp files');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Tests for search_file_contents Tool Handler - Search Functionality
// ============================================================================

test.serial(
	'search_file_contents performs case-insensitive search by default',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-case-insensitive-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'const MyVariable = "value";\nconst myvariable = "another";',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'myvariable',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				// Should find both MyVariable and myvariable
				t.true(result.includes('test.ts'), 'Should find matches');
				const matches = result
					.split('\n')
					.filter((line: string) => line.includes(':'));
				t.true(matches.length >= 2, 'Should find both case variations');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents performs case-sensitive search when specified',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-case-sensitive-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'const MyVariable = "value";\nconst myvariable = "another";',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'MyVariable',
						caseSensitive: true,
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				// Should only find MyVariable, not myvariable
				t.true(result.includes('MyVariable'), 'Should find exact case match');
				const lines = result.split('\n');
				const matchLines = lines.filter((line: string) =>
					line.includes('MyVariable'),
				).length;
				t.is(matchLines, 1, 'Should find only one exact match');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents returns file:line format with content',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-format-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'example.ts'),
				'line one\nconst target = "found";\nline three',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'target',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				// Should have file:line format
				t.regex(result, /example\.ts:\d+/, 'Should have file:line format');
				t.true(
					result.includes('const target = "found"'),
					'Should include matching line content',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents returns no matches message for nonexistent query',
	async t => {
		t.timeout(10000);
		// Use a unique string that won't appear in source files
		const uniqueQuery = `zzz${Date.now()}nonexistent${Math.random()}`;
		const result = await searchFileContentsTool.tool.execute!(
			{
				query: uniqueQuery,
				maxResults: 30,
			},
			{toolCallId: 'test', messages: []},
		);

		t.regex(result, /No matches found/);
	},
);

// ============================================================================
// Tests for search_file_contents Tool Configuration
// ============================================================================

test('search_file_contents tool has correct name', t => {
	t.is(searchFileContentsTool.name, 'search_file_contents');
});

test('search_file_contents tool does not require confirmation', t => {
	t.true(searchFileContentsTool.readOnly);
	t.is(searchFileContentsTool.approval, undefined);
});

test('search_file_contents tool has handler function', t => {
	t.is(typeof searchFileContentsTool.tool.execute, 'function');
});

test('search_file_contents tool has formatter function', t => {
	t.is(typeof searchFileContentsTool.formatter, 'function');
});

// ============================================================================
// Tests for maxResults Cap
// ============================================================================

test.serial('search_file_contents enforces max cap of 100 results', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-search-max-cap-temp');

	try {
		// Create a test directory with many matching files
		mkdirSync(testDir, {recursive: true});

		// Create 150 files with the word "searchTarget" to test the cap
		for (let i = 0; i < 150; i++) {
			writeFileSync(
				join(testDir, `file${i}.ts`),
				`const searchTarget${i} = "value";`,
			);
		}

		const originalCwd = process.cwd();

		try {
			process.chdir(testDir);

			// Request more than 100 results but should be capped at 100
			const result = await searchFileContentsTool.tool.execute!(
				{
					query: 'searchTarget',
					maxResults: 500, // Request 500, but should cap at 100
				},
				{toolCallId: 'test', messages: []},
			);

			// Check that the result doesn't exceed 100 matches
			const firstLine = result.split('\n')[0];
			const matchCount = firstLine.match(/Found (\d+)/);

			t.truthy(matchCount, 'Should have match count in result');

			if (matchCount) {
				const count = parseInt(matchCount[1], 10);
				t.true(count <= 100, `Found ${count} matches, should be max 100`);
			}
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'search_file_contents respects maxResults when less than cap',
	async t => {
		t.timeout(10000);
		const result = await searchFileContentsTool.tool.execute!(
			{
				query: 'const',
				maxResults: 5, // Request only 5
			},
			{toolCallId: 'test', messages: []},
		);

		// Should respect the lower limit
		t.truthy(result);
		t.false(result.includes('Error'));
	},
);

// ============================================================================
// Edge Cases and Stress Tests
// ============================================================================

test.serial(
	'search_file_contents handles special regex characters in query',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-special-chars-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'const value = (x) => x + 1;\nconst array = [1, 2, 3];',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				// Test parentheses
				const result1 = await searchFileContentsTool.tool.execute!(
					{
						query: '(x)',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);
				t.true(result1.includes('(x) =>'), 'Should handle parentheses');

				// Test brackets
				const result2 = await searchFileContentsTool.tool.execute!(
					{
						query: '[1, 2, 3]',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);
				t.true(result2.includes('[1, 2, 3]'), 'Should handle brackets');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial('search_file_contents handles multi-line matches', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-search-multiline-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			join(testDir, 'test.ts'),
			'function example() {\n  const searchTerm = "value";\n  return searchTerm;\n}',
		);

		const originalCwd = process.cwd();

		try {
			process.chdir(testDir);

			const result = await searchFileContentsTool.tool.execute!(
				{
					query: 'searchTerm',
					maxResults: 30,
				},
				{toolCallId: 'test', messages: []},
			);

			// Should find both occurrences
			const lines = result
				.split('\n')
				.filter((line: string) => line.includes('searchTerm'));
			t.true(
				lines.length >= 2,
				'Should find multiple occurrences on different lines',
			);
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'search_file_contents handles files with unicode characters',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-unicode-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'const greeting = "Hello 世界 🌍";\nconst emoji = "🚀";',
				'utf-8',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: '世界',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('世界'), 'Should handle Chinese characters');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial('search_file_contents handles very long lines', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-search-long-lines-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		const longLine = 'a'.repeat(5000) + 'searchTarget' + 'b'.repeat(5000);
		writeFileSync(join(testDir, 'test.ts'), longLine);

		const originalCwd = process.cwd();

		try {
			process.chdir(testDir);

			const result = await searchFileContentsTool.tool.execute!(
				{
					query: 'searchTarget',
					maxResults: 30,
				},
				{toolCallId: 'test', messages: []},
			);

			t.true(result.includes('test.ts'), 'Should handle very long lines');
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'search_file_contents truncates very long matching lines to 300 chars',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-truncate-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			// Create a line that's 500 chars total with searchTarget at the start
			const longLine = 'searchTarget' + 'x'.repeat(500);
			writeFileSync(join(testDir, 'test.ts'), longLine);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'searchTarget',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				// The content should be truncated to 300 chars + ellipsis
				t.true(result.includes('test.ts'), 'Should find the file');
				t.true(result.includes('…'), 'Should have ellipsis for truncation');
				// Count x's in result - should be 300 - 12 (searchTarget) = 288
				const contentLine = result.split('\n').find(l => l.includes('searchTarget'));
				t.truthy(contentLine, 'Should have content line');
				// Content follows the `file:line:` prefix in grep-style output;
				// strip it before checking the truncated length.
				const contentMatch = contentLine!.match(/^.+?:\d+:(.*)$/);
				t.truthy(contentMatch, 'Content line should be in file:line:content format');
				const trimmedContent = contentMatch![1];
				t.true(
					trimmedContent.length <= 301, // 300 + ellipsis (1 char)
					`Content should be truncated, got ${trimmedContent.length} chars`,
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial('search_file_contents handles empty files gracefully', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-search-empty-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(join(testDir, 'empty.ts'), '');
		writeFileSync(join(testDir, 'nonempty.ts'), 'const searchTerm = true;');

		const originalCwd = process.cwd();

		try {
			process.chdir(testDir);

			const result = await searchFileContentsTool.tool.execute!(
				{
					query: 'searchTerm',
					maxResults: 30,
				},
				{toolCallId: 'test', messages: []},
			);

			// Empty files shouldn't crash the search
			t.truthy(result);
			t.false(result.includes('Error'));
			t.true(
				result.includes('nonempty.ts'),
				'Should include files with matches',
			);
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'search_file_contents handles files with only whitespace',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-whitespace-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(join(testDir, 'whitespace.ts'), '   \n\n   \n');
			writeFileSync(join(testDir, 'normal.ts'), 'const searchTerm = true;');

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'searchTerm',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.false(
					result.includes('whitespace.ts'),
					'Should not match whitespace-only files',
				);
				t.true(result.includes('normal.ts'), 'Should match normal files');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial('search_file_contents handles deeply nested files', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-search-deep-temp');

	try {
		const deepPath = join(testDir, 'a', 'b', 'c', 'd', 'e', 'f', 'g');
		mkdirSync(deepPath, {recursive: true});
		writeFileSync(join(deepPath, 'deep.ts'), 'const deepSearch = true;');

		const originalCwd = process.cwd();

		try {
			process.chdir(testDir);

			const result = await searchFileContentsTool.tool.execute!(
				{
					query: 'deepSearch',
					maxResults: 30,
				},
				{toolCallId: 'test', messages: []},
			);

			t.true(
				result.includes('deep.ts'),
				'Should find matches in deeply nested files',
			);
			t.true(
				result.includes('deepSearch'),
				'Should include the matching content',
			);
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('search_file_contents handles queries with quotes', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-search-quotes-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			join(testDir, 'test.ts'),
			'const str = "hello";\nconst str2 = \'world\';',
		);

		const originalCwd = process.cwd();

		try {
			process.chdir(testDir);

			// Search for string with double quotes
			const result = await searchFileContentsTool.tool.execute!(
				{
					query: '"hello"',
					maxResults: 30,
				},
				{toolCallId: 'test', messages: []},
			);

			t.true(result.includes('hello'), 'Should handle queries with quotes');
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial(
	'search_file_contents handles binary-like files gracefully',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-binary-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			// Write some binary-ish content
			const buffer = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
			writeFileSync(join(testDir, 'binary.dat'), buffer);
			writeFileSync(join(testDir, 'text.ts'), 'const searchTerm = true;');

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				// Should not crash when encountering binary files
				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'searchTerm',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.truthy(result);
				t.false(result.includes('Error'));
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents correctly excludes all hardcoded ignore patterns',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-hardcoded-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			const ignoreDirs = [
				'node_modules',
				'.git',
				'dist',
				'build',
				'coverage',
				'.next',
				'.nuxt',
				'out',
				'.cache',
			];

			for (const dir of ignoreDirs) {
				mkdirSync(join(testDir, dir), {recursive: true});
				writeFileSync(
					join(testDir, dir, 'file.ts'),
					'const searchTerm = true;',
				);
			}

			mkdirSync(join(testDir, 'src'), {recursive: true});
			writeFileSync(
				join(testDir, 'src', 'file.ts'),
				'const searchTerm = true;',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'searchTerm',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				for (const dir of ignoreDirs) {
					t.false(result.includes(`${dir}/`), `Should exclude ${dir}`);
				}
				t.true(
					result.includes('src/file.ts'),
					'Should include non-ignored files',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Tests for Extended Regex Support
// ============================================================================

test.serial(
	'search_file_contents supports alternation pattern (foo|bar)',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-alternation-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'const tools = "value";\nconst Tools = "other";\nconst unrelated = true;',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'tools|Tools',
						caseSensitive: true,
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('const tools'), 'Should match lowercase tools');
				t.true(
					result.includes('const Tools'),
					'Should match capitalized Tools',
				);
				t.false(
					result.includes('unrelated'),
					'Should not match unrelated content',
				);

				// Verify we got exactly 2 matches
				const matchLine = result.split('\n')[0];
				t.regex(matchLine, /Found 2 match/, 'Should find exactly 2 matches');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents supports optional group pattern (func(tion)?)',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-optional-group-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'func myFunc() {}\nfunction myFunction() {}\nconst other = true;',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'func(tion)?',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('func myFunc'), 'Should match "func"');
				t.true(
					result.includes('function myFunction'),
					'Should match "function"',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents supports one-or-more pattern (lo+ng)',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-one-or-more-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'const long = 1;\nconst loong = 2;\nconst loooong = 3;\nconst lng = 4;',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'lo+ng',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('const long'), 'Should match "long"');
				t.true(result.includes('const loong'), 'Should match "loong"');
				t.true(result.includes('const loooong'), 'Should match "loooong"');
				t.false(result.includes('const lng'), 'Should not match "lng" (no o)');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents supports word boundary patterns (\\bword\\b)',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-word-boundary-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'const test = 1;\nconst testing = 2;\nconst mytest = 3;',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: '\\btest\\b',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(
					result.includes('const test ='),
					'Should match whole word "test"',
				);
				// Note: grep \b behavior may still match within lines containing "test"
				// The key test is that the regex syntax is accepted
				t.truthy(result, 'Should execute without error');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents supports character class patterns (class\\s+\\w+)',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-char-class-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'class MyClass {}\nclass  AnotherClass {}\nconst className = "test";',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'class\\s+\\w+',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(
					result.includes('class MyClass'),
					'Should match "class MyClass"',
				);
				t.true(
					result.includes('class  AnotherClass'),
					'Should match "class  AnotherClass" with multiple spaces',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents supports multiple alternation (TODO|FIXME|HACK)',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-multi-alternation-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'// TODO: fix this\n// FIXME: broken\n// HACK: temporary\n// NOTE: info',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'TODO|FIXME|HACK',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('TODO'), 'Should match TODO');
				t.true(result.includes('FIXME'), 'Should match FIXME');
				t.true(result.includes('HACK'), 'Should match HACK');
				t.false(result.includes('NOTE'), 'Should not match NOTE');

				const matchLine = result.split('\n')[0];
				t.regex(matchLine, /Found 3 match/, 'Should find exactly 3 matches');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Tests for Whitespace in Query
// ============================================================================

test.serial('search_file_contents handles whitespace in query', async t => {
	t.timeout(10000);
	const testDir = join(process.cwd(), 'test-search-whitespace-query-temp');

	try {
		mkdirSync(testDir, {recursive: true});
		writeFileSync(
			join(testDir, 'test.ts'),
			'const value = "hello world";\nconst x =  "test   spaces";',
		);

		const originalCwd = process.cwd();

		try {
			process.chdir(testDir);

			const result = await searchFileContentsTool.tool.execute!(
				{
					query: 'hello world',
					maxResults: 30,
				},
				{toolCallId: 'test', messages: []},
			);

			t.true(
				result.includes('hello world'),
				'Should handle queries with spaces',
			);
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

// ============================================================================
// Tests for include parameter (file type filtering)
// ============================================================================

test.serial(
	'search_file_contents filters by include pattern',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-include-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(join(testDir, 'app.ts'), 'const includeTarget = "ts";');
			writeFileSync(join(testDir, 'app.js'), 'const includeTarget = "js";');
			writeFileSync(join(testDir, 'style.css'), '.includeTarget { color: red; }');

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'includeTarget',
						include: '*.ts',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('app.ts'), 'Should include .ts files');
				t.false(result.includes('app.js'), 'Should exclude .js files');
				t.false(result.includes('style.css'), 'Should exclude .css files');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents supports brace expansion in include',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-include-brace-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(join(testDir, 'app.ts'), 'const braceTarget = "ts";');
			writeFileSync(join(testDir, 'app.tsx'), 'const braceTarget = "tsx";');
			writeFileSync(join(testDir, 'app.js'), 'const braceTarget = "js";');

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'braceTarget',
						include: '*.{ts,tsx}',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('app.ts'), 'Should include .ts files');
				t.true(result.includes('app.tsx'), 'Should include .tsx files');
				t.false(result.includes('app.js'), 'Should exclude .js files');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Tests for path parameter (directory scoping)
// ============================================================================

test.serial(
	'search_file_contents scopes search to specified path',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-path-temp');

		try {
			mkdirSync(join(testDir, 'src'), {recursive: true});
			mkdirSync(join(testDir, 'lib'), {recursive: true});
			writeFileSync(join(testDir, 'src', 'app.ts'), 'const pathTarget = "src";');
			writeFileSync(join(testDir, 'lib', 'util.ts'), 'const pathTarget = "lib";');

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'pathTarget',
						path: 'src',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('app.ts'), 'Should include files in src/');
				t.false(result.includes('util.ts'), 'Should exclude files in lib/');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents rejects invalid path',
	async t => {
		t.timeout(10000);

		const result = await searchFileContentsTool.tool.execute!(
			{
				query: 'test',
				path: '../etc',
				maxResults: 30,
			},
			{toolCallId: 'test', messages: []},
		);

		t.regex(result, /Error:.*Invalid path/, 'Should reject path traversal');
	},
);

test.serial(
	'search_file_contents combines include and path',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-include-path-temp');

		try {
			mkdirSync(join(testDir, 'src'), {recursive: true});
			mkdirSync(join(testDir, 'lib'), {recursive: true});
			writeFileSync(join(testDir, 'src', 'app.ts'), 'const comboTarget = "ts";');
			writeFileSync(join(testDir, 'src', 'app.js'), 'const comboTarget = "js";');
			writeFileSync(join(testDir, 'lib', 'util.ts'), 'const comboTarget = "lib";');

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'comboTarget',
						include: '*.ts',
						path: 'src',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('app.ts'), 'Should include .ts in src/');
				t.false(result.includes('app.js'), 'Should exclude .js in src/');
				t.false(result.includes('util.ts'), 'Should exclude .ts in lib/');
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents searches a path above the session cwd without throwing',
	async t => {
		const root = mkdtempSync(join(tmpdir(), 'nc-search-root-'));
		try {
			mkdirSync(join(root, 'packages', 'a'), {recursive: true});
			mkdirSync(join(root, 'packages', 'b'), {recursive: true});
			writeFileSync(join(root, 'packages', 'a', 'x.ts'), 'aboveCwdTarget\n');
			writeFileSync(join(root, 'packages', 'b', 'y.ts'), 'aboveCwdTarget\n');
			setProjectRoot(root);
			setSessionCwd(join(root, 'packages', 'a')); // like a bash `cd packages/a`

			const result = await searchFileContentsTool.tool.execute!(
				{query: 'aboveCwdTarget', path: root, maxResults: 30},
				{toolCallId: 'test', messages: []},
			);

			t.regex(result, /Found 2 matches/);
			t.true(result.includes('b/y.ts'), 'finds the sibling package');
		} finally {
			resetSessionCwd();
			rmSync(root, {recursive: true, force: true});
		}
	},
);

test.serial(
	"search_file_contents applies the project root's ignore files after a cd into a subdir",
	async t => {
		const root = mkdtempSync(join(tmpdir(), 'nc-search-root-'));
		try {
			mkdirSync(join(root, 'pkg', 'generated'), {recursive: true});
			mkdirSync(join(root, 'pkg', 'fixtures'), {recursive: true});
			writeFileSync(join(root, '.gitignore'), 'generated/\n');
			writeFileSync(join(root, '.nanocoderignore'), 'fixtures/\n');
			writeFileSync(join(root, 'pkg', 'index.ts'), 'rootIgnoreTarget\n');
			writeFileSync(join(root, 'pkg', 'generated', 'big.ts'), 'rootIgnoreTarget\n');
			writeFileSync(join(root, 'pkg', 'fixtures', 'huge.ts'), 'rootIgnoreTarget\n');
			setProjectRoot(root);
			setSessionCwd(join(root, 'pkg'));

			const result = await searchFileContentsTool.tool.execute!(
				{query: 'rootIgnoreTarget', maxResults: 30},
				{toolCallId: 'test', messages: []},
			);

			t.true(result.includes('index.ts'));
			t.false(result.includes('big.ts'), 'root .gitignore applies');
			t.false(result.includes('huge.ts'), 'root .nanocoderignore applies');
		} finally {
			resetSessionCwd();
			rmSync(root, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Tests for include/path formatter display
// ============================================================================

test('SearchFileContentsFormatter shows include parameter', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{query: 'test', include: '*.ts'},
		'Found 5 matches',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Include:/);
	t.regex(output!, /\*\.ts/);
});

test('SearchFileContentsFormatter shows path parameter', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{query: 'test', path: 'src/components'},
		'Found 3 matches',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Path:/);
	t.regex(output!, /src\/components/);
});

// ============================================================================
// Tests for Empty Query Validation
// ============================================================================

test.serial('search_file_contents rejects empty query', async t => {
	t.timeout(10000);

	const result = await searchFileContentsTool.tool.execute!(
		{
			query: '',
			maxResults: 30,
		},
		{toolCallId: 'test', messages: []},
	);

	t.regex(result, /Error:.*empty/, 'Should reject empty query');
});

test.serial('search_file_contents rejects whitespace-only query', async t => {
	t.timeout(10000);

	const result = await searchFileContentsTool.tool.execute!(
		{
			query: '   ',
			maxResults: 30,
		},
		{toolCallId: 'test', messages: []},
	);

	t.regex(result, /Error:.*empty/, 'Should reject whitespace-only query');
});

// ============================================================================
// Tests for Whole Word Matching
// ============================================================================

test.serial(
	'search_file_contents matches whole words only with wholeWord flag',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-wholeword-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'const test = 1;\nconst testing = 2;\nconst mytest = 3;\nconst contest = 4;',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'test',
						wholeWord: true,
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(
					result.includes('const test ='),
					'Should match whole word "test"',
				);
				t.false(
					result.includes('testing'),
					'Should not match "testing"',
				);
				t.false(
					result.includes('mytest'),
					'Should not match "mytest"',
				);
				t.false(
					result.includes('contest'),
					'Should not match "contest"',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents without wholeWord matches partial words',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-no-wholeword-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'const test = 1;\nconst testing = 2;\nconst mytest = 3;',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'test',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('const test ='), 'Should match "test"');
				t.true(
					result.includes('testing'),
					'Should also match "testing" without wholeWord',
				);
				t.true(
					result.includes('mytest'),
					'Should also match "mytest" without wholeWord',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Tests for Context Lines
// ============================================================================

test.serial(
	'search_file_contents returns context lines when contextLines is set',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-context-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'line1\nline2\nline3\nTARGET_MATCH\nline5\nline6\nline7',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'TARGET_MATCH',
						contextLines: 2,
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('test.ts'), 'Should find the file');
				t.true(
					result.includes('TARGET_MATCH'),
					'Should include the match',
				);
				t.true(
					result.includes('line2') || result.includes('line3'),
					'Should include context before',
				);
				t.true(
					result.includes('line5') || result.includes('line6'),
					'Should include context after',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents separates context-free matches with a single newline',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-compact-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			writeFileSync(
				join(testDir, 'test.ts'),
				'TARGET_MATCH one\nfiller\nTARGET_MATCH two\nfiller\nTARGET_MATCH three',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{query: 'TARGET_MATCH', maxResults: 30},
					{toolCallId: 'test', messages: []},
				);

				// Only the header/body split should produce a blank line; the
				// match list itself must not contain any.
				const sections = result.split('\n\n');
				t.is(sections.length, 2, `Expected one blank line, got: ${result}`);
				t.true(
					sections[0].startsWith('Found 3 matches'),
					'Header should report three matches',
				);

				const lines = sections[1].split('\n');
				t.is(lines.length, 3, 'Each match should occupy exactly one line');
				for (const line of lines) {
					t.regex(line, /^test\.ts:\d+:TARGET_MATCH/, 'Expected file:line:content');
				}
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents keeps the context header separator when a context block is one line',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-single-line-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			// A single-line file collapses the context block to one line, so
			// content-sniffing would misread it as an exact match.
			writeFileSync(join(testDir, 'test.ts'), 'const TARGET_MATCH = 1;');

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{query: 'TARGET_MATCH', contextLines: 3, maxResults: 30},
					{toolCallId: 'test', messages: []},
				);

				t.true(
					result.includes('test.ts:1-\n'),
					`Context block should use the "-" header, got: ${result}`,
				);
				t.false(
					result.includes('test.ts:1:1:'),
					'Should not emit the exact-match header with a doubled line number',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents clamps contextLines to max 10',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-context-max-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			// Create file with 25 lines
			const lines = Array.from({length: 25}, (_, i) => `line${i + 1}`);
			lines[12] = 'CONTEXT_CLAMP_MATCH';
			writeFileSync(join(testDir, 'test.ts'), lines.join('\n'));

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				// Request 100 context lines, should be clamped to 10
				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'CONTEXT_CLAMP_MATCH',
						contextLines: 100,
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('test.ts'), 'Should find the file');
				t.true(
					result.includes('CONTEXT_CLAMP_MATCH'),
					'Should include the match',
				);
				// Match is at line 13, with context clamped to 10, earliest context is line 3
				// line1 and line2 should not appear
				// Use regex to avoid false matches with line10, line11, etc.
				t.notRegex(
					result,
					/\bline1\b/,
					'Should not include line1 (beyond clamped context)',
				);
				t.notRegex(
					result,
					/\bline2\b/,
					'Should not include line2 (beyond clamped context)',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents treats negative contextLines as 0',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-context-negative-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			const lines = Array.from({length: 400}, (_, i) => `line${i + 1}`);
			lines[1] = 'NEGATIVE_CONTEXT_MATCH';
			writeFileSync(join(testDir, 'app.ts'), lines.join('\n'));

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);
				clearReadTracker();

				await readFileTool.tool.execute!(
					{path: 'app.ts', start_line: 1, end_line: 5},
					{toolCallId: 'test', messages: []},
				);

				const editLine350 = () =>
					stringReplaceTool.validator!({
						path: 'app.ts',
						old_str: 'line350',
						new_str: 'changed',
					});

				t.false((await editLine350()).valid);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'NEGATIVE_CONTEXT_MATCH',
						contextLines: -1,
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('NEGATIVE_CONTEXT_MATCH'));
				t.false(result.includes('app.ts:2-'));
				t.false((await editLine350()).valid);
			} finally {
				process.chdir(originalCwd);
				clearReadTracker();
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents rounds a fractional contextLines down',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-context-fraction-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			const lines = Array.from({length: 400}, (_, i) => `line${i + 1}`);
			lines[1] = 'FRACTION_CONTEXT_MATCH';
			writeFileSync(join(testDir, 'app.ts'), lines.join('\n'));

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);
				clearReadTracker();

				await readFileTool.tool.execute!(
					{path: 'app.ts', start_line: 1, end_line: 5},
					{toolCallId: 'test', messages: []},
				);

				const editLine350 = () =>
					stringReplaceTool.validator!({
						path: 'app.ts',
						old_str: 'line350',
						new_str: 'changed',
					});

				t.false((await editLine350()).valid);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'FRACTION_CONTEXT_MATCH',
						contextLines: 2.7,
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('FRACTION_CONTEXT_MATCH'));
				t.true(result.includes('4: line4'), '2.7 rounds down to 2 lines');
				t.false(result.includes('5: line5'));
				t.false((await editLine350()).valid);
			} finally {
				process.chdir(originalCwd);
				clearReadTracker();
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents treats a non-numeric contextLines as 0',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-context-nan-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			const lines = Array.from({length: 400}, (_, i) => `line${i + 1}`);
			lines[1] = 'NAN_CONTEXT_MATCH';
			writeFileSync(join(testDir, 'app.ts'), lines.join('\n'));

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);
				clearReadTracker();

				await readFileTool.tool.execute!(
					{path: 'app.ts', start_line: 1, end_line: 5},
					{toolCallId: 'test', messages: []},
				);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'NAN_CONTEXT_MATCH',
						contextLines: 'abc' as unknown as number,
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('app.ts:2:NAN_CONTEXT_MATCH'));
				const edit = await stringReplaceTool.validator!({
					path: 'app.ts',
					old_str: 'line350',
					new_str: 'changed',
				});
				t.false(edit.valid);
			} finally {
				process.chdir(originalCwd);
				clearReadTracker();
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Tests for Binary File Skipping (-I flag)
// ============================================================================

test.serial(
	'search_file_contents skips binary files with -I flag',
	async t => {
		t.timeout(10000);
		const testDir = join(process.cwd(), 'test-search-binary-skip-temp');

		try {
			mkdirSync(testDir, {recursive: true});
			// Write a file with binary content that also contains the search term
			const binaryContent = Buffer.concat([
				Buffer.from('binarySkipTarget'),
				Buffer.from([0x00, 0x01, 0x02, 0xff]),
				Buffer.from('more text'),
			]);
			writeFileSync(join(testDir, 'binary.dat'), binaryContent);
			writeFileSync(
				join(testDir, 'text.ts'),
				'const binarySkipTarget = true;',
			);

			const originalCwd = process.cwd();

			try {
				process.chdir(testDir);

				const result = await searchFileContentsTool.tool.execute!(
					{
						query: 'binarySkipTarget',
						maxResults: 30,
					},
					{toolCallId: 'test', messages: []},
				);

				t.true(result.includes('text.ts'), 'Should find text file');
				t.false(
					result.includes('binary.dat'),
					'Should skip binary file',
				);
			} finally {
				process.chdir(originalCwd);
			}
		} finally {
			rmSync(testDir, {recursive: true, force: true});
		}
	},
);

// ============================================================================
// Tests for Formatter with New Parameters
// ============================================================================

test.serial(
	'search_file_contents clamps to the project root when the session cwd escaped it',
	async t => {
		const root = mkdtempSync(join(tmpdir(), 'nc-proj-'));
		const outside = mkdtempSync(join(tmpdir(), 'nc-outside-'));
		try {
			writeFileSync(join(root, 'inproject.txt'), 'needle_marker here');
			writeFileSync(join(outside, 'secret.txt'), 'needle_marker here');
			setProjectRoot(root);
			setSessionCwd(outside); // like a bash `cd /etc`
			const result = await searchFileContentsTool.tool.execute!(
				{query: 'needle_marker', maxResults: 30},
				{toolCallId: 'test', messages: []},
			);
			t.true(result.includes('inproject.txt'), 'searches the project root');
			t.false(
				result.includes('secret.txt'),
				'does not escape to the session cwd',
			);
		} finally {
			resetSessionCwd();
			rmSync(root, {recursive: true, force: true});
			rmSync(outside, {recursive: true, force: true});
		}
	},
);

test.serial(
	'search_file_contents accepts an absolute path when the project root is a filesystem root',
	async t => {
		// Containers mount the workspace at `/`, so the project root is `/` (or a
		// drive root on Windows). The containment prefix must not become `//`. See #1240.
		const root = parsePath(process.cwd()).root;
		const dir = mkdtempSync(join(tmpdir(), 'nc-fsroot-'));
		try {
			writeFileSync(join(dir, 'found.txt'), 'fsroot_needle here');
			setProjectRoot(root);
			setSessionCwd(dir);
			const result = await searchFileContentsTool.tool.execute!(
				{query: 'fsroot_needle', path: dir, maxResults: 30},
				{toolCallId: 'test', messages: []},
			);
			t.false(
				result.includes('escapes project directory'),
				'a path under the filesystem root is contained',
			);
			t.true(result.includes('found.txt'), 'searches the requested path');
		} finally {
			resetSessionCwd();
			rmSync(dir, {recursive: true, force: true});
		}
	},
);

(process.platform === 'win32' ? test.serial.skip : test.serial)(
	'search_file_contents rejects a path through an in-project symlink that points outside',
	async t => {
		const root = mkdtempSync(join(tmpdir(), 'nc-search-root-'));
		const outside = mkdtempSync(join(tmpdir(), 'nc-search-outside-'));
		try {
			writeFileSync(join(outside, 'secret.txt'), 'symlink_needle secret');
			// Lexically `link` is inside the project, but ripgrep follows a
			// symlink named on its command line, so it would grep `outside`.
			symlinkSync(outside, join(root, 'link'));
			setProjectRoot(root);
			setSessionCwd(root);
			const result = await searchFileContentsTool.tool.execute!(
				{query: 'symlink_needle', path: 'link', maxResults: 30},
				{toolCallId: 'test', messages: []},
			);
			t.regex(result, /escapes project directory/);
			t.false(result.includes('secret.txt'));
		} finally {
			resetSessionCwd();
			rmSync(root, {recursive: true, force: true});
			rmSync(outside, {recursive: true, force: true});
		}
	},
);

test('SearchFileContentsFormatter shows wholeWord indicator', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{query: 'test', wholeWord: true},
		'Found 5 matches',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Whole word:/);
});

test('SearchFileContentsFormatter shows context lines indicator', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{query: 'test', contextLines: 3},
		'Found 5 matches',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.regex(output!, /Context:/);
	t.regex(output!, /±3 lines/);
});

test('SearchFileContentsFormatter hides context when 0', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{query: 'test', contextLines: 0},
		'Found 5 matches',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame();
	t.truthy(output);
	t.notRegex(output!, /Context:/);
});

test('SearchFileContentsFormatter lists the file:line hits', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const element = formatter(
		{query: 'handleSubmit'},
		'Found 2 matches:\n\nsrc/form.ts:3:handleSubmit()\nsrc/app.ts:9:const handleSubmit = 1;',
	);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame()!;
	t.regex(output, /src\/form\.ts:3:handleSubmit\(\)/);
	t.regex(output, /src\/app\.ts:9:const handleSubmit = 1;/);
	t.notRegex(output, /more lines/);
});

test('SearchFileContentsFormatter caps a long hit list like bash output', t => {
	const formatter = searchFileContentsTool.formatter;
	if (!formatter) {
		t.fail('Formatter is not defined');
		return;
	}

	const hits = Array.from(
		{length: 25},
		(_, i) => `src/file${i + 1}.ts:1:match`,
	).join('\n');
	const element = formatter({query: 'match'}, `Found 25 matches:\n\n${hits}`);
	const {lastFrame} = render(<TestThemeProvider>{element}</TestThemeProvider>);

	const output = lastFrame()!;
	t.regex(output, /src\/file20\.ts:1:match/);
	t.notRegex(output, /src\/file21\.ts/);
	t.regex(output, /\+5 more lines/);
});

test.serial('search_file_contents handles negative and fractional maxResults safely', async t => {
	const {mkdtempSync, rmSync, writeFileSync} = await import('node:fs');
	const {tmpdir} = await import('node:os');
	const {join} = await import('node:path');
	const testDir = mkdtempSync(join(tmpdir(), 'nanocoder-search-limit-'));
	try {
		writeFileSync(
			join(testDir, 'sample.ts'),
			'const hit1 = 1;\nconst hit2 = 2;\nconst hit3 = 3;\n',
		);
		const originalCwd = process.cwd();
		process.chdir(testDir);
		try {
			// biome-ignore lint/suspicious/noExplicitAny: Test calling tool execute directly
			const execute = (searchFileContentsTool.tool as any).execute;
			const negResult = await execute(
				{query: 'hit', maxResults: -1},
				{toolCallId: 'test', messages: []},
			);
			t.true(negResult.includes('Found 3 matches'));

			const fracResult = await execute(
				{query: 'hit', maxResults: 2.5},
				{toolCallId: 'test', messages: []},
			);
			t.true(fracResult.includes('(showing first 2)'));
			t.false(fracResult.includes('2.5'));
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});

test.serial('search_file_contents supports literal fixed-string search', async t => {
	const testDir = join(
		tmpdir(),
		`nanocoder-literal-search-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(testDir, {recursive: true});
	try {
		writeFileSync(
			join(testDir, 'code.ts'),
			[
				'const [count, setCount] = useState(0);',
				'const first = items[0];',
				'const plain = items0;',
				'const foo = a.b;',
				'const bar = a_b_c;',
			].join('\n'),
		);
		const originalCwd = process.cwd();
		process.chdir(testDir);
		try {
			// biome-ignore lint/suspicious/noExplicitAny: Test calling tool execute directly
			const execute = (searchFileContentsTool.tool as any).execute;

			// Unclosed paren fails as regex and hints at literal: true
			await t.throwsAsync(
				() =>
					execute(
						{query: 'useState('},
						{toolCallId: 'test', messages: []},
					),
				{message: /literal:\s*true/},
			);

			// With literal: true, useState( matches verbatim
			const hookResult = await execute(
				{query: 'useState(', literal: true},
				{toolCallId: 'test', messages: []},
			);
			t.true(hookResult.includes('Found 1 match'));
			t.true(hookResult.includes('useState(0)'));

			// items[0] with literal: true matches only items[0], not items0
			const bracketResult = await execute(
				{query: 'items[0]', literal: true},
				{toolCallId: 'test', messages: []},
			);
			t.true(bracketResult.includes('Found 1 match'));
			t.true(bracketResult.includes('items[0]'));
			t.false(bracketResult.includes('items0'));

			// literal: true combined with wholeWord: true
			const wordResult = await execute(
				{query: 'a.b', literal: true, wholeWord: true},
				{toolCallId: 'test', messages: []},
			);
			t.true(wordResult.includes('Found 1 match'));
			t.true(wordResult.includes('a.b'));
			t.false(wordResult.includes('a_b_c'));
		} finally {
			process.chdir(originalCwd);
		}
	} finally {
		rmSync(testDir, {recursive: true, force: true});
	}
});
