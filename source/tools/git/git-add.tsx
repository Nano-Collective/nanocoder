/**
 * Git Add Tool
 *
 * Stage files for commit.
 */

import {Box, Text} from 'ink';
import React from 'react';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import type {NanocoderToolExport} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {
	execGit,
	execGitReadOnly,
	formatStatusChar,
	getDiffStats,
	parseGitStatus,
} from './utils';

// ============================================================================
// Types
// ============================================================================

interface GitAddInput {
	files?: string[];
	all?: boolean;
	update?: boolean;
}

type GitAddMode =
	| {kind: 'all'}
	| {kind: 'update'}
	| {kind: 'files'; files: string[]}
	| {kind: 'conflict'; options: string[]};

// ============================================================================
// Mode
// ============================================================================

/**
 * The one place that decides what a call stages, so the preview and the
 * execution cannot disagree. Options that select different scopes conflict.
 */
const resolveMode = (args: GitAddInput): GitAddMode => {
	const files = args.files ?? [];
	const options = [
		...(files.length > 0 ? ['files'] : []),
		...(args.all ? ['all'] : []),
		...(args.update ? ['update'] : []),
	];

	if (options.length > 1) return {kind: 'conflict', options};
	if (files.length > 0) return {kind: 'files', files};
	if (args.update) return {kind: 'update'};
	// Default to staging all changes
	return {kind: 'all'};
};

// ============================================================================
// Execution
// ============================================================================

const executeGitAdd = async (args: GitAddInput): Promise<string> => {
	try {
		const gitArgs: string[] = ['add'];

		const mode = resolveMode(args);

		if (mode.kind === 'conflict') {
			return `Error: ${mode.options.join(' and ')} cannot be used together. Nothing was staged. Use only one of files, all or update.`;
		}

		if (mode.kind === 'files') {
			gitArgs.push(...mode.files);
		} else {
			gitArgs.push(mode.kind === 'update' ? '-u' : '-A');
		}

		await execGit(gitArgs);

		// Get the new status to show what was staged
		const statusOutput = await execGitReadOnly(['status', '--porcelain']);
		const {staged} = parseGitStatus(statusOutput);

		// Get diff stats for staged files
		const stats = await getDiffStats(true);
		for (const file of staged) {
			const fileStats = stats.get(file.path);
			if (fileStats) {
				file.additions = fileStats.additions;
				file.deletions = fileStats.deletions;
			}
		}

		if (staged.length === 0) {
			return 'No changes to stage.';
		}

		const totalAdditions = staged.reduce((sum, f) => sum + f.additions, 0);
		const totalDeletions = staged.reduce((sum, f) => sum + f.deletions, 0);

		const lines: string[] = [];
		lines.push(
			`Staged ${staged.length} file(s) (+${totalAdditions}, -${totalDeletions}):`,
		);
		lines.push('');

		for (const file of staged.slice(0, 15)) {
			const char = formatStatusChar(file.status);
			const fileStats =
				file.additions || file.deletions
					? ` (+${file.additions}, -${file.deletions})`
					: '';
			lines.push(`  ${char}  ${file.path}${fileStats}`);
		}

		if (staged.length > 15) {
			lines.push(`  ... and ${staged.length - 15} more files`);
		}

		return lines.join('\n');
	} catch (error) {
		return `Error: ${formatError(error)}`;
	}
};

// ============================================================================
// Tool Definition
// ============================================================================

const gitAddCoreTool = tool({
	description:
		'Stage files for commit. Use files array for specific files, all=true for all changes including untracked, or update=true for only tracked files. Use only one of them per call.',
	inputSchema: jsonSchema<GitAddInput>({
		type: 'object',
		properties: {
			files: {
				type: 'array',
				items: {type: 'string'},
				description: 'Specific files or patterns to stage',
			},
			all: {
				type: 'boolean',
				description: 'Stage all changes including untracked files (-A)',
			},
			update: {
				type: 'boolean',
				description: 'Stage only already tracked files (-u)',
			},
		},
		required: [],
	}),
	execute: async (args, _options) => {
		return await executeGitAdd(args);
	},
});

// ============================================================================
// Formatter
// ============================================================================

function GitAddFormatter({
	args,
	result,
}: {
	args: GitAddInput;
	result?: string;
}): React.ReactElement {
	const boxWidth = useTerminalWidth();
	const {colors} = useTheme();

	// Parse result for display
	let fileCount = 0;
	let additions = 0;
	let deletions = 0;

	if (result) {
		const countMatch = result.match(/Staged (\d+) file/);
		if (countMatch) fileCount = parseInt(countMatch[1], 10);

		const statsMatch = result.match(/\(\+(\d+), -(\d+)\)/);
		if (statsMatch) {
			additions = parseInt(statsMatch[1], 10);
			deletions = parseInt(statsMatch[2], 10);
		}
	}

	// Determine mode
	const resolved = resolveMode(args);
	let mode = 'all';
	if (resolved.kind === 'conflict') {
		mode = `conflicting options (${resolved.options.join(', ')}), nothing will be staged`;
	} else if (resolved.kind === 'files') {
		mode = `${resolved.files.length} specific file(s)`;
	} else if (resolved.kind === 'update') {
		mode = 'tracked files only';
	}

	return (
		<Box flexDirection="column" marginBottom={1} width={boxWidth}>
			<Text color={colors.tool}>⚒ git_add</Text>

			<Box>
				<Text color={colors.secondary}>Mode: </Text>
				<Text color={colors.text}>{mode}</Text>
			</Box>

			{fileCount > 0 && (
				<Box>
					<Text color={colors.secondary}>Staging: </Text>
					<Text color={colors.text}>{fileCount} files </Text>
					<Text color={colors.success}>(+{additions}</Text>
					<Text color={colors.text}>, </Text>
					<Text color={colors.error}>-{deletions}</Text>
					<Text color={colors.text}>)</Text>
				</Box>
			)}

			{result?.includes('No changes') && (
				<Box>
					<Text color={colors.warning}>No changes to stage</Text>
				</Box>
			)}
		</Box>
	);
}

const formatter = (args: GitAddInput, result?: string): React.ReactElement => {
	return <GitAddFormatter args={args} result={result} />;
};

// ============================================================================
// Export
// ============================================================================

export const gitAddTool: NanocoderToolExport = {
	name: 'git_add' as const,
	tool: gitAddCoreTool,
	formatter,
	// STANDARD - requires approval in normal mode, skipped in auto-accept
	approval: (_args, mode) => mode === 'normal',
};
