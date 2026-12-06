/**
 * Git Log Tool
 *
 * View commit history with various filters.
 */

import {Box, Text} from 'ink';
import React from 'react';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import type {NanocoderToolExport} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {normalizeMaxResults} from '@/utils/fs/file-search';
import {getCommits, getCurrentBranch} from './utils';

// ============================================================================
// Types
// ============================================================================

interface GitLogInput {
	count?: number;
	file?: string;
	follow?: boolean;
	author?: string;
	since?: string;
	grep?: string;
	branch?: string;
}

// ============================================================================
// Execution
// ============================================================================

const DEFAULT_GIT_LOG_COUNT = 10;
const MAX_GIT_LOG_COUNT = 50;

const executeGitLog = async (args: GitLogInput): Promise<string> => {
	try {
		// The branch is passed to git as a positional argument, so a value
		// starting with "-" would be parsed as an option (e.g. --output=<file>).
		if (args.branch?.startsWith('-')) {
			return `Error: Invalid branch name: ${args.branch}`;
		}

		if (args.follow && !args.file?.trim()) {
			return 'Error: The "follow" option requires a "file" parameter.';
		}

		// A negative count reaches git as `-n -1`, which means "no limit".
		const count = normalizeMaxResults(
			args.count,
			DEFAULT_GIT_LOG_COUNT,
			MAX_GIT_LOG_COUNT,
		);
		const branch = args.branch || (await getCurrentBranch());

		let commits: Awaited<ReturnType<typeof getCommits>>;
		try {
			commits = await getCommits({
				count,
				branch: args.branch,
				file: args.file,
				follow: args.follow,
				author: args.author,
				since: args.since,
				grep: args.grep,
			});
		} catch (error) {
			// git rejected the arguments (unknown revision, bad range, invalid
			// pattern). Report its message so the model can correct the call,
			// the way git_diff already does, instead of reading "No commits found".
			return `Error: ${formatError(error)}`;
		}

		if (commits.length === 0) {
			const filters: string[] = [];
			if (args.branch) filters.push(`branch: ${args.branch}`);
			if (args.author) filters.push(`author: ${args.author}`);
			if (args.since) filters.push(`since: ${args.since}`);
			if (args.grep) filters.push(`grep: ${args.grep}`);
			if (args.file) filters.push(`file: ${args.file}`);
			if (args.follow) filters.push('follow: true');

			if (filters.length > 0) {
				return `No commits found matching filters: ${filters.join(', ')}`;
			}
			return 'No commits found.';
		}

		const lines: string[] = [];
		lines.push(`Showing ${commits.length} commit(s) on ${branch}:`);
		lines.push('');

		for (const commit of commits) {
			lines.push(
				`${commit.shortHash} ${commit.subject} (${commit.relativeDate})`,
			);
			lines.push(`  Author: ${commit.author} <${commit.email}>`);
		}

		return lines.join('\n');
	} catch (error) {
		return `Error: ${formatError(error)}`;
	}
};

// ============================================================================
// Tool Definition
// ============================================================================

const gitLogCoreTool = tool({
	description:
		'View git commit history. Supports filtering by count, file (with optional rename following), author, date, and commit message search.',
	inputSchema: jsonSchema<GitLogInput>({
		type: 'object',
		properties: {
			count: {
				type: 'number',
				minimum: 1,
				description: 'Number of commits to show (default: 10, max: 50)',
			},
			file: {
				type: 'string',
				description: 'Show history for a specific file',
			},
			follow: {
				type: 'boolean',
				description:
					'Continue listing file history beyond renames (requires file, default: false)',
			},
			author: {
				type: 'string',
				description: 'Filter by author name or email',
			},
			since: {
				type: 'string',
				description:
					'Show commits after date (e.g., "2024-01-01", "1 week ago")',
			},
			grep: {
				type: 'string',
				description: 'Search commit messages for a pattern',
			},
			branch: {
				type: 'string',
				description: 'Show commits on a specific branch (default: current)',
			},
		},
		required: [],
	}),
	execute: async (args, _options) => {
		return await executeGitLog(args);
	},
});

// ============================================================================
// Formatter
// ============================================================================

function GitLogFormatter({
	args,
	result,
}: {
	args: GitLogInput;
	result?: string;
}): React.ReactElement {
	const boxWidth = useTerminalWidth();
	const {colors} = useTheme();

	// Parse result for display
	let commitCount = 0;
	let branch = '';
	let dateRange = '';

	if (result) {
		const countMatch = result.match(/Showing (\d+) commit/);
		if (countMatch) commitCount = parseInt(countMatch[1], 10);

		const branchMatch = result.match(/on (.+):/);
		if (branchMatch) branch = branchMatch[1];

		// Extract date range from commits (looking for relative dates like "2 hours ago")
		const dateMatches = result.match(/\((\d+\s+\w+\s+ago|today|yesterday)\)/gi);
		if (dateMatches && dateMatches.length > 0) {
			const first = dateMatches[0].replace(/[()]/g, '');
			const last = dateMatches[dateMatches.length - 1].replace(/[()]/g, '');
			if (first !== last) {
				dateRange = `${last} → ${first}`;
			} else {
				dateRange = first;
			}
		}
	}

	// Build filter description
	const filters: string[] = [];
	if (args.author) filters.push(`author: ${args.author}`);
	if (args.since) filters.push(`since: ${args.since}`);
	if (args.grep) filters.push(`grep: "${args.grep}"`);
	if (args.file) filters.push(`file: ${args.file}`);
	if (args.follow) filters.push('follow: true');

	return (
		<Box flexDirection="column" marginBottom={1} width={boxWidth}>
			<Text color={colors.tool}>⚒ git_log</Text>

			{branch && (
				<Box>
					<Text color={colors.secondary}>Branch: </Text>
					<Text color={colors.primary}>{branch}</Text>
				</Box>
			)}

			{commitCount > 0 && (
				<Box>
					<Text color={colors.secondary}>Showing: </Text>
					<Text color={colors.text}>{commitCount} commits</Text>
				</Box>
			)}

			{dateRange && (
				<Box>
					<Text color={colors.secondary}>Range: </Text>
					<Text color={colors.text}>{dateRange}</Text>
				</Box>
			)}

			{filters.length > 0 && (
				<Box>
					<Text color={colors.secondary}>Filters: </Text>
					<Text wrap="truncate-end" color={colors.text}>
						{filters.join(', ')}
					</Text>
				</Box>
			)}

			{commitCount === 0 && result && (
				<Box>
					<Text color={colors.warning}>No commits found</Text>
				</Box>
			)}
		</Box>
	);
}

const formatter = (args: GitLogInput, result?: string): React.ReactElement => {
	return <GitLogFormatter args={args} result={result} />;
};

// ============================================================================
// Export
// ============================================================================

export const gitLogTool: NanocoderToolExport = {
	name: 'git_log' as const,
	tool: gitLogCoreTool,
	formatter,
	readOnly: true,
};
