/**
 * Git Blame Tool
 *
 * Show who last changed each line of a file, and in which commit.
 */

import {Box, Text} from 'ink';
import React from 'react';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import type {NanocoderToolExport} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {execGitReadOnly, toRepoPath} from './utils';

// ============================================================================
// Types
// ============================================================================

interface GitBlameInput {
	path: string;
	startLine?: number;
	endLine?: number;
	rev?: string;
}

/** One source line as `git blame --line-porcelain` attributes it. */
interface BlameLine {
	hash: string;
	author: string;
	date: string;
	line: number;
	content: string;
}

// ============================================================================
// Parsing
// ============================================================================

const SHORT_HASH_LENGTH = 8;

/** The author's own calendar date, as `git log --date=short` shows it. */
function authorDate(epochSeconds: number, tz: string): string {
	const match = tz.match(/^([+-])(\d{2})(\d{2})$/);
	const offsetMinutes = match
		? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]))
		: 0;
	return new Date((epochSeconds + offsetMinutes * 60) * 1000)
		.toISOString()
		.slice(0, 10);
}

function parseLinePorcelain(output: string): BlameLine[] {
	const records: BlameLine[] = [];
	let hash: string | undefined;
	let line = 0;
	let author = '';
	let time = 0;
	let tz = '';

	const push = (content: string) => {
		if (hash === undefined) return;
		records.push({hash, author, date: authorDate(time, tz), line, content});
		hash = undefined;
	};

	for (const row of output.split('\n')) {
		if (row.startsWith('\t')) {
			push(row.slice(1));
			continue;
		}
		const header = row.match(/^([0-9a-f]{40,64}) \d+ (\d+)/);
		if (header) {
			hash = header[1].slice(0, SHORT_HASH_LENGTH);
			line = Number(header[2]);
		} else if (row.startsWith('author ')) {
			author = row.slice('author '.length);
		} else if (row.startsWith('author-time ')) {
			time = Number(row.slice('author-time '.length));
		} else if (row.startsWith('author-tz ')) {
			tz = row.slice('author-tz '.length);
		}
	}
	// The output is trimmed, which drops the lone tab of an empty last line.
	push('');

	return records;
}

function formatBlameLine(record: BlameLine): string {
	return `${record.hash} (${record.author} ${record.date} ${record.line}) ${record.content}`;
}

// ============================================================================
// Execution
// ============================================================================

const DEFAULT_BLAME_LINES = 200;

function lineNumber(value: unknown): number | undefined {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

const executeGitBlame = async (args: GitBlameInput): Promise<string> => {
	try {
		const rawPath = args.path?.trim();
		if (!rawPath) {
			return 'Error: The "path" parameter is required.';
		}
		const rev = args.rev?.trim();
		// The revision is passed to git as a positional argument, so a value
		// starting with "-" would be parsed as an option (e.g. --output=<file>).
		if (rev?.startsWith('-')) {
			return `Error: Invalid revision: ${rev}`;
		}

		const start = args.startLine === undefined ? 1 : lineNumber(args.startLine);
		if (start === undefined) {
			return `Error: startLine must be a whole number of at least 1, got ${args.startLine}.`;
		}
		const end =
			args.endLine === undefined
				? start + DEFAULT_BLAME_LINES - 1
				: lineNumber(args.endLine);
		if (end === undefined || end < start) {
			return `Error: endLine must be a whole number no smaller than startLine (${start}), got ${args.endLine}.`;
		}

		const resolved = toRepoPath(rawPath);
		if ('error' in resolved) return `Error: ${resolved.error}`;

		const gitArgs = [
			'blame',
			'--line-porcelain',
			'--no-textconv',
			'-L',
			`${start},${end}`,
		];
		if (rev) gitArgs.push(rev);
		gitArgs.push('--', resolved.path);

		const records = parseLinePorcelain(await execGitReadOnly(gitArgs));
		if (records.length === 0) {
			return `No lines to blame in ${rawPath}.`;
		}

		const last = records[records.length - 1].line;
		const lines = [
			`Blame for ${rawPath}, lines ${start}-${last}${rev ? ` at ${rev}` : ''}:`,
			'',
			...records.map(formatBlameLine),
		];
		if (args.endLine === undefined && records.length === DEFAULT_BLAME_LINES) {
			lines.push(
				'',
				`Showing ${DEFAULT_BLAME_LINES} lines. Pass startLine and endLine to see other lines.`,
			);
		}
		return lines.join('\n');
	} catch (error) {
		return `Error: ${formatError(error)}`;
	}
};

// ============================================================================
// Tool Definition
// ============================================================================

const gitBlameCoreTool = tool({
	description: `Show who last changed each line of a file and in which commit (short hash, author, date, line). Returns at most ${DEFAULT_BLAME_LINES} lines unless endLine is given. Read-only.`,
	inputSchema: jsonSchema<GitBlameInput>({
		type: 'object',
		properties: {
			path: {
				type: 'string',
				description: 'File to blame',
			},
			startLine: {
				type: 'number',
				minimum: 1,
				description: 'First line to blame (default: 1)',
			},
			endLine: {
				type: 'number',
				minimum: 1,
				description: `Last line to blame (default: startLine + ${DEFAULT_BLAME_LINES - 1})`,
			},
			rev: {
				type: 'string',
				description:
					'Blame the file as of this commit or branch (default: working tree)',
			},
		},
		required: ['path'],
	}),
	execute: async (args, _options) => {
		return await executeGitBlame(args);
	},
});

// ============================================================================
// Formatter
// ============================================================================

function GitBlameFormatter({
	args,
	result,
}: {
	args: GitBlameInput;
	result?: string;
}): React.ReactElement {
	const boxWidth = useTerminalWidth();
	const {colors} = useTheme();

	const range = result?.match(/^Blame for .+, lines (\d+-\d+)/)?.[1];

	return (
		<Box flexDirection="column" marginBottom={1} width={boxWidth}>
			<Text color={colors.tool}>⚒ git_blame</Text>

			<Box>
				<Text color={colors.secondary}>Path: </Text>
				<Text wrap="truncate-end" color={colors.primary}>
					{args.path}
				</Text>
			</Box>

			{range && (
				<Box>
					<Text color={colors.secondary}>Lines: </Text>
					<Text color={colors.text}>{range}</Text>
				</Box>
			)}

			{args.rev && (
				<Box>
					<Text color={colors.secondary}>Revision: </Text>
					<Text color={colors.text}>{args.rev}</Text>
				</Box>
			)}
		</Box>
	);
}

const formatter = (
	args: GitBlameInput,
	result?: string,
): React.ReactElement => {
	return <GitBlameFormatter args={args} result={result} />;
};

// ============================================================================
// Export
// ============================================================================

export const gitBlameTool: NanocoderToolExport = {
	name: 'git_blame' as const,
	tool: gitBlameCoreTool,
	formatter,
	readOnly: true,
};
