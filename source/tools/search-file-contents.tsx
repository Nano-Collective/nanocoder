import {lstat, open, realpath} from 'node:fs/promises';
import path from 'node:path';
import {Box, Text} from 'ink';
import React from 'react';
import ToolMessage from '@/components/tool-message';
import {
	DEFAULT_SEARCH_RESULTS,
	MAX_SEARCH_RESULTS,
	TOOL_OUTPUT_DISPLAY_LINES,
} from '@/constants';
import {ThemeContext} from '@/hooks/useTheme';
import {getContainedSessionCwd, getSessionCwd} from '@/services/session-cwd';
import {
	createWorkingDirectoryFilter,
	getContainingWorkingRoot,
	getNestedWorkingRoots,
	getWorkingDirectories,
	getWorkingRoots,
} from '@/services/working-directories';
import {recordVisibilityReceipt} from '@/tools/runtime/read-tracker';
import type {NanocoderToolExport} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {
	normalizeMaxResults,
	searchProjectContents,
} from '@/utils/fs/file-search';
import {
	isRealPathInside,
	isValidFilePath,
	resolveFilePath,
} from '@/utils/fs/path-validation';
import {estimateTokens} from '@/utils/token-calculator';

const MAX_CONTEXT_LINES = 10;

type DisplayedLine = {
	content: string;
	truncated: boolean;
	trimmed: boolean;
};

function getDisplayedSearchLines(
	match: {line: number; content: string},
	contextLines: number,
): Map<number, DisplayedLine> | undefined {
	const hasContext = contextLines > 0;
	const truncationLimit = hasContext ? 1500 : 300;
	const truncated = match.content.length === truncationLimit + 1;
	const outputLines = hasContext ? match.content.split('\n') : [match.content];
	const displayed = new Map<number, DisplayedLine>();

	for (const [index, outputLine] of outputLines.entries()) {
		let lineNumber = match.line;
		let content = outputLine;
		if (hasContext) {
			const separator = outputLine.indexOf(': ');
			if (separator < 1) return undefined;
			lineNumber = Number(outputLine.slice(0, separator));
			if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return undefined;
			content = outputLine.slice(separator + 2);
		}

		const isTruncatedLine = truncated && index === outputLines.length - 1;
		if (isTruncatedLine) {
			if (!content.endsWith('…')) return undefined;
			content = content.slice(0, -1);
		}
		const previous = displayed.get(lineNumber);
		if (previous !== undefined && previous.content !== content)
			return undefined;
		displayed.set(lineNumber, {
			content,
			truncated: isTruncatedLine,
			trimmed: !hasContext,
		});
	}

	return displayed;
}

function displayedLinesStillMatch(
	displayed: Map<number, DisplayedLine>,
	fileContent: Buffer,
): boolean {
	const lines = fileContent.toString('utf-8').split('\n');
	for (const [lineNumber, expected] of displayed) {
		let actual = lines[lineNumber - 1]?.replace(/\r$/, '');
		if (actual === undefined) return false;
		if (expected.trimmed) actual = actual.trim();
		if (
			expected.truncated
				? !actual.startsWith(expected.content)
				: actual !== expected.content
		) {
			return false;
		}
	}
	return true;
}

interface SearchFileContentsArgs {
	query: string;
	maxResults?: number;
	caseSensitive?: boolean;
	include?: string;
	path?: string;
	wholeWord?: boolean;
	contextLines?: number;
	literal?: boolean;
}

const executeSearchFileContents = async (
	args: SearchFileContentsArgs,
): Promise<string> => {
	// Validate query
	if (!args.query || !args.query.trim()) {
		return 'Error: Search query cannot be empty';
	}

	const cwd = getSessionCwd();
	const maxResults = normalizeMaxResults(
		args.maxResults,
		DEFAULT_SEARCH_RESULTS,
		MAX_SEARCH_RESULTS,
	);
	const caseSensitive = args.caseSensitive || false;

	// Validate and resolve search path if provided. Resolve relative to the
	// session cwd, but bound containment to the project root so an absolute
	// in-project path (e.g. the workspace root) is not rejected once the shell
	// has `cd`-ed into a subdir. Containment must be symlink-aware: ripgrep
	// follows a symlink named on its command line even without --follow, so a
	// lexically in-project `link -> ~` would grep the home directory.
	const root = getWorkingRoots();
	let searchPath: string | undefined;
	if (args.path) {
		if (!isValidFilePath(args.path, root)) {
			return `Error: Invalid path "${args.path}"`;
		}
		try {
			searchPath = resolveFilePath(args.path, cwd, root);
		} catch {
			return `Error: Path escapes project directory: ${args.path}`;
		}
		try {
			searchPath = await realpath(searchPath);
		} catch (error) {
			return `Error: Cannot access path "${args.path}": ${formatError(error)}`;
		}
	}

	// The runtime schema check lets any scalar through, and a value that is not
	// a finite number would record no line range, marking the whole file read.
	const requestedContext = Number(args.contextLines ?? 0);
	const contextLines = Number.isFinite(requestedContext)
		? Math.max(0, Math.min(Math.floor(requestedContext), MAX_CONTEXT_LINES))
		: 0;

	try {
		// Use on-disk paths consistently for searches, ignore rules and exclusions.
		const searchRoot = await realpath(getContainedSessionCwd());
		const sessionCwdReal = await realpath(cwd).catch(() => undefined);
		const matches: {file: string; line: number; content: string}[] = [];
		let truncated = false;
		const seen = new Set<string>();
		const roots = searchPath
			? [
					getContainingWorkingRoot(searchPath),
					...getNestedWorkingRoots(searchPath),
				]
			: [
					searchRoot,
					...getWorkingDirectories()
						.slice(1)
						.map(directory => directory.path),
				];
		for (const workingRoot of roots) {
			const root = await realpath(workingRoot);
			const ownsPath = createWorkingDirectoryFilter(root);
			const result = await searchProjectContents(
				args.query,
				root,
				maxResults + 1,
				caseSensitive,
				args.include,
				searchPath && isRealPathInside(root, searchPath) ? root : searchPath,
				args.wholeWord,
				contextLines,
				undefined,
				undefined,
				getNestedWorkingRoots(root),
				getContainingWorkingRoot(root),
				args.literal,
			);
			truncated ||= result.truncated;
			for (const match of result.matches) {
				const absolute = path.resolve(root, match.file);
				if (!ownsPath(absolute)) continue;
				const key = `${absolute}:${match.line}`;
				if (seen.has(key)) continue;
				seen.add(key);
				if (matches.length === maxResults) {
					truncated = true;
					break;
				}
				matches.push({
					...match,
					file: root === searchRoot ? match.file : absolute,
				});
			}
		}

		if (matches.length === 0) {
			return `No matches found for "${args.query}"`;
		}

		// Record visibility receipts for lines shown in search results
		// Group matches by file to batch the receipt recording
		const matchesByFile = new Map<string, {line: number; content: string}[]>();
		for (const match of matches) {
			// Match the path spelling used by file tools. When cwd was opened
			// through a symlink, `searchRoot` is its real path but edits retain the
			// session's lexical path in read-tracker state.
			const absPath =
				!path.isAbsolute(match.file) && sessionCwdReal === searchRoot
					? path.resolve(cwd, match.file)
					: path.resolve(searchRoot, match.file);
			if (!matchesByFile.has(absPath)) {
				matchesByFile.set(absPath, []);
			}
			matchesByFile.get(absPath)?.push({
				line: match.line,
				content: match.content,
			});
		}

		// Bind each search receipt to the exact bytes whose displayed lines were
		// verified below. Metadata alone cannot safely merge ranges across saves.
		for (const [absPath, fileMatches] of matchesByFile) {
			let handle: Awaited<ReturnType<typeof open>> | undefined;
			try {
				handle = await open(absPath, 'r');
				const before = await handle.stat();
				if (!before.isFile()) continue;
				const fileContent = await handle.readFile();
				const after = await handle.stat();
				const pathStats = await lstat(absPath);
				if (
					before.dev !== after.dev ||
					before.ino !== after.ino ||
					before.mtimeMs !== after.mtimeMs ||
					before.size !== after.size ||
					after.dev !== pathStats.dev ||
					after.ino !== pathStats.ino ||
					after.mtimeMs !== pathStats.mtimeMs ||
					after.size !== pathStats.size
				) {
					continue;
				}

				const displayed = new Map<number, DisplayedLine>();
				let validReceipt = true;
				for (const match of fileMatches) {
					const matchLines = getDisplayedSearchLines(match, contextLines);
					if (!matchLines) {
						validReceipt = false;
						break;
					}
					for (const [lineNumber, line] of matchLines) {
						const previous = displayed.get(lineNumber);
						if (previous && previous.content !== line.content) {
							validReceipt = false;
							break;
						}
						displayed.set(lineNumber, line);
					}
					if (!validReceipt) break;
				}
				if (
					!validReceipt ||
					!displayedLinesStillMatch(displayed, fileContent)
				) {
					continue;
				}

				const lines = Array.from(displayed.keys()).sort((a, b) => a - b);
				if (lines.length === 0) continue;
				// Record each range of consecutive lines
				let rangeStart = lines[0];
				let rangeEnd = lines[0];

				for (let i = 1; i < lines.length; i++) {
					if (lines[i] === rangeEnd + 1) {
						// Consecutive line, extend range
						rangeEnd = lines[i];
					} else {
						// Gap found, record current range and start new one
						recordVisibilityReceipt(
							absPath,
							after,
							rangeStart,
							rangeEnd,
							fileContent,
						);
						rangeStart = lines[i];
						rangeEnd = lines[i];
					}
				}
				// Record the last range
				recordVisibilityReceipt(
					absPath,
					after,
					rangeStart,
					rangeEnd,
					fileContent,
				);
			} catch {
				// If we can't stat the file, skip recording (file may have been deleted)
			} finally {
				await handle?.close().catch(() => {});
			}
		}

		// Format results grep-style. Without context every match is a single
		// line (`file:line:content`) and matches are newline-separated, with no
		// blank line between them.
		//
		// With context, the search returns a multi-line block already prefixed
		// per-line with its own line number, so the header uses `-` instead of
		// `:` (grep's convention for context rather than an exact match) and
		// blocks are blank-line separated so their boundaries stay legible.
		//
		// `contextLines` applies to the whole call, so it decides the layout for
		// every match. Sniffing each match's content for a newline would get
		// this wrong whenever a context block collapses to one line, which
		// happens on single-line files and when truncation drops every newline.
		let output = `Found ${matches.length} match${matches.length === 1 ? '' : 'es'}${truncated ? ` (showing first ${maxResults})` : ''}:\n\n`;

		output += contextLines
			? matches
					.map(match => `${match.file}:${match.line}-\n${match.content}`)
					.join('\n\n')
			: matches
					.map(match => `${match.file}:${match.line}:${match.content}`)
					.join('\n');

		return output.trim();
	} catch (error: unknown) {
		const errorMessage = formatError(error);
		throw new Error(`Content search failed: ${errorMessage}`);
	}
};

const searchFileContentsCoreTool = tool({
	description:
		'Search for text or code inside files. Use this INSTEAD OF bash grep/rg/ag/ack commands. Supports extended regex (e.g., "foo|bar", "func(tion)?") or plain-text literal search with literal=true (recommended for verbatim code with brackets/parens like "useState(" or "items[0]"). Returns file:line with matching content. Use to find: function definitions, variable usage, import statements, TODO comments. Case-insensitive by default (use caseSensitive=true for exact matching). Use include to filter by file type (e.g., "*.ts") and path to scope to a directory (e.g., "src/components"). Use wholeWord=true for exact word boundaries. Use contextLines to see surrounding code.',
	inputSchema: jsonSchema<SearchFileContentsArgs>({
		type: 'object',
		properties: {
			query: {
				type: 'string',
				description:
					'Text or code to search for inside files. Supports extended regex (e.g., "foo|bar" for alternation, "func(tion)?" for optional groups). Examples: "handleSubmit", "import React", "TODO|FIXME", "export (interface|type)" (find type exports), "useState\\(" (find React hooks). Case-insensitive by default.',
			},
			maxResults: {
				type: 'number',
				minimum: 1,
				description:
					'Maximum number of matches to return (default: 30, max: 100)',
			},
			caseSensitive: {
				type: 'boolean',
				description:
					'Whether to perform case-sensitive search (default: false)',
			},
			include: {
				type: 'string',
				description:
					'Glob pattern to filter which files are searched (e.g., "*.ts", "*.{ts,tsx}", "*.spec.ts"). Only files matching this pattern will be searched.',
			},
			path: {
				type: 'string',
				description:
					'Directory to scope the search to (relative path, e.g., "src/components", "source/tools"). Only files within this directory will be searched.',
			},
			wholeWord: {
				type: 'boolean',
				description:
					'Match whole words only, preventing partial matches (default: false). Useful for finding exact variable/function names.',
			},
			contextLines: {
				type: 'integer',
				minimum: 0,
				description:
					'Number of lines to show before and after each match (default: 0, max: 10). Useful for understanding surrounding code context.',
			},
			literal: {
				type: 'boolean',
				description:
					'Treat query as a literal plain-text string instead of a regular expression (default: false). Recommended when searching for verbatim code containing regex metacharacters like (, [, ., or ?.',
			},
		},
		required: ['query'],
	}),
	execute: async (args, _options) => {
		return await executeSearchFileContents(args);
	},
});

interface SearchFileContentsFormatterProps {
	args: {
		query: string;
		maxResults?: number;
		caseSensitive?: boolean;
		include?: string;
		path?: string;
		wholeWord?: boolean;
		contextLines?: number;
	};
	result?: string;
}

const SearchFileContentsFormatter = React.memo(
	({args, result}: SearchFileContentsFormatterProps) => {
		const themeContext = React.useContext(ThemeContext);
		if (!themeContext) {
			throw new Error('ThemeContext not found');
		}
		const {colors} = themeContext;

		// Parse result: a "Found N matches" header, then a blank line, then the
		// grep-style hits the model received.
		let matchCount = 0;
		let hitLines: string[] = [];
		if (result && !result.startsWith('Error:')) {
			const [header, ...body] = result.split('\n\n');
			const matchFound = header?.match(/Found (\d+)/);
			if (matchFound) {
				matchCount = parseInt(matchFound[1], 10);
			}
			if (body.length > 0) {
				hitLines = body.join('\n\n').split('\n');
			}
		}
		const hiddenHitCount = Math.max(
			0,
			hitLines.length - TOOL_OUTPUT_DISPLAY_LINES,
		);

		// Calculate tokens
		const tokens = result ? estimateTokens(result) : 0;

		const messageContent = (
			<Box flexDirection="column">
				<Text color={colors.tool}>⚒ search_file_contents</Text>

				<Box>
					<Text color={colors.secondary}>Query: </Text>
					<Text wrap="truncate-end" color={colors.text}>
						{args.query}
					</Text>
				</Box>

				{args.include && (
					<Box>
						<Text color={colors.secondary}>Include: </Text>
						<Text wrap="truncate-end" color={colors.text}>
							{args.include}
						</Text>
					</Box>
				)}

				{args.path && (
					<Box>
						<Text color={colors.secondary}>Path: </Text>
						<Text wrap="truncate-end" color={colors.text}>
							{args.path}
						</Text>
					</Box>
				)}

				{args.caseSensitive && (
					<Box>
						<Text color={colors.secondary}>Case sensitive: </Text>
						<Text color={colors.text}>yes</Text>
					</Box>
				)}

				{args.wholeWord && (
					<Box>
						<Text color={colors.secondary}>Whole word: </Text>
						<Text color={colors.text}>yes</Text>
					</Box>
				)}

				{args.contextLines !== undefined && args.contextLines > 0 && (
					<Box>
						<Text color={colors.secondary}>Context: </Text>
						<Text color={colors.text}>±{args.contextLines} lines</Text>
					</Box>
				)}

				<Box>
					<Text color={colors.secondary}>Matches: </Text>
					<Text color={colors.text}>{matchCount}</Text>
				</Box>

				{hitLines.length > 0 && (
					<Box flexDirection="column">
						{hitLines.slice(0, TOOL_OUTPUT_DISPLAY_LINES).map((line, index) => (
							<Text key={index} wrap="truncate-end" color={colors.text}>
								{line || ' '}
							</Text>
						))}
						{hiddenHitCount > 0 && (
							<Text color={colors.secondary}>
								… (+{hiddenHitCount} more lines)
							</Text>
						)}
					</Box>
				)}

				{tokens > 0 && (
					<Box>
						<Text color={colors.secondary}>Tokens: </Text>
						<Text color={colors.text}>~{tokens.toLocaleString()}</Text>
					</Box>
				)}
			</Box>
		);

		return <ToolMessage message={messageContent} hideBox={true} />;
	},
);

const searchFileContentsFormatter = (
	args: SearchFileContentsFormatterProps['args'],
	result?: string,
): React.ReactElement => {
	if (result && result.startsWith('Error:')) {
		return <></>;
	}
	return <SearchFileContentsFormatter args={args} result={result} />;
};

export const searchFileContentsTool: NanocoderToolExport = {
	name: 'search_file_contents' as const,
	tool: searchFileContentsCoreTool,
	formatter: searchFileContentsFormatter,
	readOnly: true,
};
