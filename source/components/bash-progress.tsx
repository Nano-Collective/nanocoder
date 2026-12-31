import {Box, Text} from 'ink';
import {useContext, useEffect, useState} from 'react';

import {describeBashOutcome} from '@/components/bash-outcome';
import ToolMessage, {ToolOutputContext} from '@/components/tool-message';
import {TOOL_OUTPUT_DISPLAY_LINES, TRUNCATION_OUTPUT_LIMIT} from '@/constants';
import {useTheme} from '@/hooks/useTheme';
import {type BashExecutionState, bashExecutor} from '@/services/bash-executor';
import {splitCommandForDisplay} from '@/terminal/shell-command-display';
import {estimateTokens} from '@/utils/token-calculator';

interface BashProgressProps {
	executionId: string;
	command: string;
	/** If provided, renders a static completed state without event subscription */
	completedState?: BashExecutionState;
	/** If true, renders with reduced margins for live display */
	isLive?: boolean;
	/** If true, renders the captured output once the command completes.
	 * Used by user-typed !commands and by agent bash when showAgentBashOutput is on. */
	showOutput?: boolean;
}

export default function BashProgress({
	executionId,
	command,
	completedState,
	isLive = false,
	showOutput = false,
}: BashProgressProps) {
	const {colors} = useTheme();

	// If completedState is provided, use it directly (static mode)
	const [state, setState] = useState<BashExecutionState>(
		completedState ?? {
			executionId,
			command,
			outputPreview: '',
			fullOutput: '',
			stderr: '',
			isComplete: false,
			exitCode: null,
			error: null,
		},
	);

	// Subscribe to bash executor events (only if not in static mode)
	useEffect(() => {
		// Skip event subscription if we have a completed state
		if (completedState) return;

		const handleUpdate = (update: BashExecutionState) => {
			if (update.executionId === executionId) {
				setState(update);
			}
		};

		bashExecutor.on('start', handleUpdate);
		bashExecutor.on('progress', handleUpdate);
		bashExecutor.on('complete', handleUpdate);

		// Get initial state if execution already started
		const initialState = bashExecutor.getState(executionId);
		if (initialState) {
			setState(initialState);
		}

		return () => {
			bashExecutor.off('start', handleUpdate);
			bashExecutor.off('progress', handleUpdate);
			bashExecutor.off('complete', handleUpdate);
		};
	}, [executionId, completedState]);

	// Escape-to-cancel for a running bash command is owned by the single
	// section-level handler in InteractiveApp. execute_bash is the only entry
	// point for bash and it always sets isToolExecuting + an abort controller,
	// so the global handler reliably tears this command down via handleCancel.

	const outcome = describeBashOutcome(state);
	const statusColor = {
		succeeded: colors.success,
		failed: colors.error,
		cancelled: colors.secondary,
	}[outcome.status];
	// A spawn error or timeout is spelled out with the output below.
	const statusLabel =
		outcome.status === 'failed'
			? state.error
				? 'failed'
				: `failed, ${outcome.detail}`
			: outcome.detail;

	// Calculate output stats for completed state (use truncated size to match what LLM receives)
	const totalOutput = state.fullOutput + state.stderr;
	const truncatedOutput =
		totalOutput.length > TRUNCATION_OUTPUT_LIMIT
			? totalOutput.substring(0, TRUNCATION_OUTPUT_LIMIT)
			: totalOutput;
	const estimatedTokens = estimateTokens(truncatedOutput);

	// Completed output for user-typed !commands and opted-in agent bash. Mirrors
	// the error/stderr-first ordering of formatBashResultForLLM, tail-capped so
	// a verbose command can't flood the static transcript (the model still
	// receives the full, separately-truncated output).
	const {expanded} = useContext(ToolOutputContext);
	let displayedOutput = '';
	let hiddenLineCount = 0;
	if (showOutput && state.isComplete) {
		const sections = [
			outcome.status === 'failed' && state.error ? `Error: ${state.error}` : '',
			state.stderr ? `Stderr:\n${state.stderr.trimEnd()}` : '',
			state.fullOutput
				? `${state.stderr ? 'Stdout:\n' : ''}${state.fullOutput.trimEnd()}`
				: '',
		].filter(Boolean);
		const lines = sections.join('\n').split('\n');
		const displayLimit = expanded ? lines.length : TOOL_OUTPUT_DISPLAY_LINES;
		hiddenLineCount = Math.max(0, lines.length - displayLimit);
		displayedOutput = lines.slice(-displayLimit).join('\n');
	}

	const messageContent = (
		<Box flexDirection="column">
			<Text color={colors.tool}>⚒ execute_bash</Text>

			<Box flexDirection="column">
				<Text color={colors.secondary}>Command:</Text>
				{splitCommandForDisplay(command).map((segment, i) => (
					<Text key={i} wrap="wrap" color={colors.primary}>
						{segment}
					</Text>
				))}
			</Box>
			{state.isComplete && (
				<Box>
					<Text color={colors.secondary}>Status: </Text>
					<Text color={statusColor}>● {statusLabel}</Text>
				</Box>
			)}

			{!state.isComplete && state.outputPreview && (
				<Box flexDirection="column">
					<Text color={colors.secondary}>Output: </Text>
					<Text color={colors.text}>{state.outputPreview}</Text>
				</Box>
			)}

			{state.isComplete && displayedOutput && (
				<Box flexDirection="column">
					{hiddenLineCount > 0 && (
						<Text color={colors.secondary}>
							… (+{hiddenLineCount} earlier lines)
						</Text>
					)}
					<Text wrap="wrap" color={colors.text}>
						{displayedOutput}
					</Text>
				</Box>
			)}

			{state.isComplete && (
				<Box>
					<Text color={colors.secondary}>Tokens: </Text>
					<Text color={colors.text}>~{estimatedTokens}</Text>
				</Box>
			)}
		</Box>
	);

	return (
		<ToolMessage message={messageContent} hideBox={true} isLive={isLive} />
	);
}
