import test from 'ava';
import {
	FILE_MENTION_INLINE_MAX_LINES,
	FILE_MENTION_PREVIEW_LINES,
	MAX_DIRECTORY_ENTRIES,
} from '../constants.js';
import {assemblePrompt} from './prompt-processor.js';
import type {InputState} from '../types/hooks';
import {PlaceholderType} from '../types/hooks';

console.log('\nprompt-processor.spec.ts');

test('assemblePrompt - replaces placeholder with paste content', t => {
	const inputState: InputState = {
		displayValue: 'Hello [Paste #1: 11 chars]',
		placeholderContent: {
			1: {
				type: PlaceholderType.PASTE,
				content: 'Hello World',
				displayText: '[Paste #1: 11 chars]',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.is(result, 'Hello Hello World');
});

test('assemblePrompt - replaces placeholder with file content', t => {
	const inputState: InputState = {
		displayValue: 'File: [File #1: example.txt]',
		placeholderContent: {
			1: {
				type: PlaceholderType.FILE,
				content: 'file content',
				filePath: '/path/to/example.txt',
				displayText: '[File #1: example.txt]',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('=== File: example.txt ==='));
	t.true(result.includes('file content'));
});

test('assemblePrompt - replaces placeholder with directory content', t => {
	const inputState: InputState = {
		displayValue: 'Dir: [@src/components/]',
		placeholderContent: {
			1: {
				type: PlaceholderType.FILE,
				content: 'Directory: src/components/\n\nButton.tsx\nCard.tsx',
				filePath: 'src/components/',
				displayText: '[@src/components/]',
				isDirectory: true,
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('=== Directory: components ==='));
	t.true(result.includes('Directory: src/components/'));
	t.true(result.includes('Button.tsx'));
});

test('assemblePrompt - handles multiple placeholders', t => {
	const inputState: InputState = {
		displayValue: '[Paste #1: 5 chars] and [Paste #2: 12 chars]',
		placeholderContent: {
			1: {
				type: PlaceholderType.PASTE,
				content: 'Hello',
				displayText: '[Paste #1: 5 chars]',
			},
			2: {
				type: PlaceholderType.PASTE,
				content: 'World!',
				displayText: '[Paste #2: 12 chars]',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.is(result, 'Hello and World!');
});

test('assemblePrompt - handles empty placeholder content', t => {
	const inputState: InputState = {
		displayValue: 'Hello [Paste #1: 5 chars]',
		placeholderContent: {
			1: {
				type: PlaceholderType.PASTE,
				content: '',
				displayText: '[Paste #1: 5 chars]',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.is(result, 'Hello ');
});

test('assemblePrompt - inlines a file at the line threshold in full', t => {
	const content = Array.from(
		{length: FILE_MENTION_INLINE_MAX_LINES},
		(_, i) => `line ${i + 1}`,
	).join('\n');
	const inputState: InputState = {
		displayValue: '[@small.ts]',
		placeholderContent: {
			file_1: {
				type: PlaceholderType.FILE,
				content,
				filePath: 'src/small.ts',
				displayText: '[@small.ts]',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('=== File: small.ts ==='));
	t.true(result.includes(content), 'full content is inlined');
	t.false(result.includes('use read_file'), 'no truncation hint for small files');
});

test('assemblePrompt - previews a large file and emits a read_file hint', t => {
	const totalLines = FILE_MENTION_INLINE_MAX_LINES + 100;
	const lines = Array.from({length: totalLines}, (_, i) => `line ${i + 1}`);
	const content = lines.join('\n');
	const inputState: InputState = {
		displayValue: '[@big.ts]',
		placeholderContent: {
			file_1: {
				type: PlaceholderType.FILE,
				content,
				filePath: 'src/big.ts',
				displayText: '[@big.ts]',
			},
		},
	};

	const result = assemblePrompt(inputState);

	// Header advertises the truncation and total line count
	t.true(
		result.includes(
			`=== File: big.ts (${totalLines} lines, showing first ${FILE_MENTION_PREVIEW_LINES}) ===`,
		),
	);
	// Only the preview lines are present; lines past the preview are dropped
	t.true(result.includes(`line ${FILE_MENTION_PREVIEW_LINES}`));
	t.false(
		result.includes(`line ${FILE_MENTION_PREVIEW_LINES + 1}\n`),
		'lines beyond the preview window are not inlined',
	);
	// read_file hint uses the (relative) path the mention referenced
	t.true(
		result.includes(
			`${totalLines - FILE_MENTION_PREVIEW_LINES} more lines, use read_file('src/big.ts')`,
		),
	);
});

test('assemblePrompt - inlines directory listing whole and emits list_directory hint when capped', t => {
	const totalLines = 150;
	const lines = [
		'Directory: src/huge/',
		'',
		...Array.from({length: totalLines - 2}, (_, i) => `file_${i + 1}.ts`),
	];
	const content = lines.join('\n');
	const inputState: InputState = {
		displayValue: '[@src/huge/]',
		placeholderContent: {
			file_1: {
				type: PlaceholderType.FILE,
				content,
				filePath: 'src/huge/',
				displayText: '[@src/huge/]',
				isDirectory: true,
				truncated: true,
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('=== Directory: huge ==='));
	t.true(result.includes('file_1.ts'));
	t.true(result.includes(`file_${totalLines - 2}.ts`));
	t.true(
		result.includes(
			`=== Capped at ${MAX_DIRECTORY_ENTRIES} entries, use list_directory('src/huge') for the full listing ===`,
		),
	);
});

test('assemblePrompt - inlines directory listing whole with standard footer when not capped', t => {
	const content = 'Directory: src/small/\n\nfile_1.ts\nfile_2.ts';
	const inputState: InputState = {
		displayValue: '[@src/small/]',
		placeholderContent: {
			file_1: {
				type: PlaceholderType.FILE,
				content,
				filePath: 'src/small/',
				displayText: '[@src/small/]',
				isDirectory: true,
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('=== Directory: small ==='));
	t.true(result.includes(content));
	t.false(result.includes('list_directory'));
});

test('assemblePrompt - handles file with nested path', t => {
	const inputState: InputState = {
		displayValue: 'Check [File #1: deep/nested/file.ts]',
		placeholderContent: {
			1: {
				type: PlaceholderType.FILE,
				content: 'export const x = 1',
				filePath: 'src/deep/nested/file.ts',
				displayText: '[File #1: deep/nested/file.ts]',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('=== File: file.ts ==='));
	t.true(result.includes('export const x = 1'));
});

test('assemblePrompt - expands two placeholders that render identically', t => {
	const inputState: InputState = {
		displayValue: 'compare [@a.ts] against [@a.ts]',
		placeholderContent: {
			file_1: {
				type: PlaceholderType.FILE,
				content: 'first revision',
				filePath: 'a.ts',
				displayText: '[@a.ts]',
			},
			file_2: {
				type: PlaceholderType.FILE,
				content: 'second revision',
				filePath: 'a.ts',
				displayText: '[@a.ts]',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('first revision'));
	t.true(result.includes('second revision'));
	t.false(result.includes('[@a.ts]'), 'no placeholder is left unexpanded');
});

test('assemblePrompt - expands a mixed paste and file mention input', t => {
	const inputState: InputState = {
		displayValue: 'see [@a.ts] then [Paste #1: 5 chars]',
		placeholderContent: {
			file_1: {
				type: PlaceholderType.FILE,
				content: 'file body',
				filePath: 'a.ts',
				displayText: '[@a.ts]',
			},
			paste_1: {
				type: PlaceholderType.PASTE,
				content: 'Hello',
				displayText: '[Paste #1: 5 chars]',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('file body'));
	t.true(result.endsWith('Hello'));
});

test('assemblePrompt - leaves content that looks like a placeholder alone', t => {
	const inputState: InputState = {
		displayValue: 'echo [Paste #1: 21 chars]',
		placeholderContent: {
			paste_1: {
				type: PlaceholderType.PASTE,
				content: '[Paste #1: 21 chars]',
				displayText: '[Paste #1: 21 chars]',
			},
		},
	};

	t.is(assemblePrompt(inputState), 'echo [Paste #1: 21 chars]');
});

test('assemblePrompt - expands a legacy paste that has no displayText', t => {
	// Prompt history persists InputState as JSON, so an entry written before
	// placeholders carried a displayText can come back from an older session.
	const inputState: InputState = {
		displayValue: 'look [Paste #2: 11 chars] ok',
		placeholderContent: {
			'2': {
				type: PlaceholderType.PASTE,
				content: 'legacy body',
				originalSize: 11,
			} as InputState['placeholderContent'][string],
		},
	};

	t.is(assemblePrompt(inputState), 'look legacy body ok');
});

test('assemblePrompt - replaces placeholder with MCP resource content', t => {
	const inputState: InputState = {
		displayValue: 'Check this [@api-docs]',
		placeholderContent: {
			resource_1: {
				type: PlaceholderType.RESOURCE,
				displayText: '[@api-docs]',
				uri: 'mcp://server/docs/api',
				content: 'API documentation content',
				mimeType: 'text/markdown',
				serverName: 'docs-server',
				resourceName: 'api-docs',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('=== MCP Resource: api-docs (from docs-server) ==='));
	t.true(result.includes('Content-Type: text/markdown'));
	t.true(result.includes('API documentation content'));
});

test('assemblePrompt - handles MCP resource without mimeType', t => {
	const inputState: InputState = {
		displayValue: 'Review [@config]',
		placeholderContent: {
			resource_1: {
				type: PlaceholderType.RESOURCE,
				displayText: '[@config]',
				uri: 'mcp://server/config',
				content: 'Configuration data',
				serverName: 'config-server',
				resourceName: 'config',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('=== MCP Resource: config (from config-server) ==='));
	t.false(result.includes('Content-Type'));
	t.true(result.includes('Configuration data'));
});

test('assemblePrompt - inlines an MCP resource at the line threshold in full', t => {
	const content = Array.from(
		{length: FILE_MENTION_INLINE_MAX_LINES},
		(_, i) => `line ${i + 1}`,
	).join('\n');
	const inputState: InputState = {
		displayValue: '[@small-resource]',
		placeholderContent: {
			resource_1: {
				type: PlaceholderType.RESOURCE,
				displayText: '[@small-resource]',
				uri: 'mcp://server/small-resource',
				content,
				serverName: 'docs-server',
				resourceName: 'small-resource',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(
		result.includes('=== MCP Resource: small-resource (from docs-server) ==='),
	);
	t.true(result.includes(content), 'full content is inlined');
	t.false(result.includes('truncated'), 'no truncation for small resources');
});

test('assemblePrompt - previews a large MCP resource instead of flooding the conversation', t => {
	const totalLines = FILE_MENTION_INLINE_MAX_LINES + 100;
	const lines = Array.from({length: totalLines}, (_, i) => `line ${i + 1}`);
	const content = lines.join('\n');
	const inputState: InputState = {
		displayValue: '[@big-resource]',
		placeholderContent: {
			resource_1: {
				type: PlaceholderType.RESOURCE,
				displayText: '[@big-resource]',
				uri: 'mcp://server/big-resource',
				content,
				serverName: 'docs-server',
				resourceName: 'big-resource',
			},
		},
	};

	const result = assemblePrompt(inputState);

	// Header advertises the truncation and total line count, same as the FILE case.
	t.true(
		result.includes(
			`=== MCP Resource: big-resource (from docs-server, ${totalLines} lines, showing first ${FILE_MENTION_PREVIEW_LINES}) ===`,
		),
	);
	// Only the preview lines are present; lines past the preview are dropped
	t.true(result.includes(`line ${FILE_MENTION_PREVIEW_LINES}`));
	t.false(
		result.includes(`line ${FILE_MENTION_PREVIEW_LINES + 1}\n`),
		'lines beyond the preview window are not inlined',
	);
	t.true(
		result.includes(
			`${totalLines - FILE_MENTION_PREVIEW_LINES} more lines truncated - mcp://server/big-resource is too large to inline in full`,
		),
	);
});

test('assemblePrompt - handles mixed file, paste, and resource placeholders', t => {
	const inputState: InputState = {
		displayValue: 'Compare [@file.ts] with [Paste #1: 5 chars] and [@resource]',
		placeholderContent: {
			file_1: {
				type: PlaceholderType.FILE,
				content: 'file content',
				filePath: 'file.ts',
				displayText: '[@file.ts]',
			},
			paste_1: {
				type: PlaceholderType.PASTE,
				content: 'Hello',
				displayText: '[Paste #1: 5 chars]',
			},
			resource_1: {
				type: PlaceholderType.RESOURCE,
				displayText: '[@resource]',
				uri: 'mcp://server/resource',
				content: 'resource content',
				serverName: 'test-server',
				resourceName: 'resource',
			},
		},
	};

	const result = assemblePrompt(inputState);

	t.true(result.includes('=== File: file.ts ==='));
	t.true(result.includes('file content'));
	t.true(result.includes('Hello'));
	t.true(result.includes('=== MCP Resource: resource (from test-server) ==='));
	t.true(result.includes('resource content'));
});
