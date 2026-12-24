/**
 * Git Show Tool
 *
 * Show a commit's metadata, message and patch, or a file at a revision.
 */

import {Box, Text} from 'ink';
import React from 'react';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import type {NanocoderToolExport} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {normalizeMaxResults} from '@/utils/fs/file-search';
import {execGitReadOnly, toRepoPath, truncateDiff} from './utils';

// ============================================================================
// Types
// ============================================================================

interface GitShowInput {
	rev: string;
	path?: string;
	fileAtRevision?: boolean;
	stat?: boolean;
	maxLines?: number;
}

// ============================================================================
// Execution
// ============================================================================

const DEFAULT_GIT_SHOW_LINES = 500;
const MAX_GIT_SHOW_LINES = 2000;

function buildGitShowArgs(
	args: GitShowInput,
	rev: string,
	path: string | undefined,
): string[] {
	if (args.fileAtRevision) {
		// `./` makes the path relative to the directory git runs in (the
		// project root) instead of the top of the repository.
		return ['show', '--no-textconv', '--end-of-options', `${rev}:./${path}`];
	}

	const gitArgs = ['show', '--no-ext-diff', '--no-textconv'];
	if (args.stat) gitArgs.push('--stat');
	gitArgs.push('--end-of-options', rev, '--');
	if (path) gitArgs.push(path);
	return gitArgs;
}

function narrowingNote(args: GitShowInput, totalLines: number): string {
	const shown = `Output truncated (${totalLines} lines).`;
	if (args.fileAtRevision) {
		return `${shown} Pass a larger maxLines (up to ${MAX_GIT_SHOW_LINES}) to see more of the file.`;
	}
	return `${shown} Pass stat: true to list the changed files, path to limit the patch to one file, or a larger maxLines (up to ${MAX_GIT_SHOW_LINES}).`;
}

const executeGitShow = async (args: GitShowInput): Promise<string> => {
	try {
		const rev = args.rev?.trim();
		if (!rev) {
			return 'Error: The "rev" parameter is required.';
		}
		// The revision is passed to git as a positional argument, so a value
		// starting with "-" would be parsed as an option (e.g. --output=<file>).
		if (rev.startsWith('-')) {
			return `Error: Invalid revision: ${rev}`;
		}

		const rawPath = args.path?.trim();
		if (args.fileAtRevision && !rawPath) {
			return 'Error: The "fileAtRevision" option requires a "path" parameter.';
		}

		let path: string | undefined;
		if (rawPath) {
			const resolved = toRepoPath(rawPath);
			if ('error' in resolved) return `Error: ${resolved.error}`;
			path = resolved.path;
		}

		const output = await execGitReadOnly(buildGitShowArgs(args, rev, path));
		const maxLines = normalizeMaxResults(
			args.maxLines,
			DEFAULT_GIT_SHOW_LINES,
			MAX_GIT_SHOW_LINES,
		);
		const {content, truncated, totalLines} = truncateDiff(output, maxLines);
		if (!truncated) return output;

		return `${content}\n\n${narrowingNote(args, totalLines)}`;
	} catch (error) {
		return `Error: ${formatError(error)}`;
	}
};

// ============================================================================
// Tool Definition
// ============================================================================

const gitShowCoreTool = tool({
	description:
		"Show a commit's metadata, message and patch, or a file's content at a revision. Read-only.",
	inputSchema: jsonSchema<GitShowInput>({
		type: 'object',
		properties: {
			rev: {
				type: 'string',
				description:
					'Commit, branch or tag to show (e.g., "HEAD", "a1b2c3d", "main~2")',
			},
			path: {
				type: 'string',
				description:
					'Limit the patch to this file, or with fileAtRevision the file to return',
			},
			fileAtRevision: {
				type: 'boolean',
				description:
					'Return the content of path at rev instead of the commit (requires path, default: false)',
			},
			stat: {
				type: 'boolean',
				description: 'Show only the changed-files summary, no patch',
			},
			maxLines: {
				type: 'number',
				minimum: 1,
				description: `Maximum lines of output (default: ${DEFAULT_GIT_SHOW_LINES}, max: ${MAX_GIT_SHOW_LINES})`,
			},
		},
		required: ['rev'],
	}),
	execute: async (args, _options) => {
		return await executeGitShow(args);
	},
});

// ============================================================================
// Formatter
// ============================================================================

function GitShowFormatter({
	args,
	result,
}: {
	args: GitShowInput;
	result?: string;
}): React.ReactElement {
	const boxWidth = useTerminalWidth();
	const {colors} = useTheme();

	let mode = 'commit';
	if (args.fileAtRevision) mode = 'file at revision';
	else if (args.stat) mode = 'stat only';

	const truncated = result?.includes('Output truncated (') ?? false;

	return (
		<Box flexDirection="column" marginBottom={1} width={boxWidth}>
			<Text color={colors.tool}>⚒ git_show</Text>

			<Box>
				<Text color={colors.secondary}>Revision: </Text>
				<Text color={colors.primary}>{args.rev}</Text>
			</Box>

			{args.path && (
				<Box>
					<Text color={colors.secondary}>Path: </Text>
					<Text wrap="truncate-end" color={colors.text}>
						{args.path}
					</Text>
				</Box>
			)}

			<Box>
				<Text color={colors.secondary}>Mode: </Text>
				<Text color={colors.text}>{mode}</Text>
			</Box>

			{truncated && (
				<Box>
					<Text color={colors.warning}>Output truncated</Text>
				</Box>
			)}
		</Box>
	);
}

const formatter = (args: GitShowInput, result?: string): React.ReactElement => {
	return <GitShowFormatter args={args} result={result} />;
};

// ============================================================================
// Export
// ============================================================================

export const gitShowTool: NanocoderToolExport = {
	name: 'git_show' as const,
	tool: gitShowCoreTool,
	formatter,
	readOnly: true,
};
