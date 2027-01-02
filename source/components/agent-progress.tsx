import {Box, Text} from 'ink';
import {useEffect, useReducer} from 'react';

import {formatAgentName} from '@/components/tool-call-line';
import ToolMessage from '@/components/tool-message';
import {getGroupedCompactDescription} from '@/components/tool-result-display';
import {useTheme} from '@/hooks/useTheme';
import {
	getSubagentProgress,
	subagentProgress,
} from '@/services/subagent-events';
import {formatCompactTokenCount} from '@/usage/format';

interface AgentProgressProps {
	subagentName: string;
	description: string;
	isLive?: boolean;
	agentId?: string;
	completedState?: {
		toolCallCount: number;
		tokenCount: number;
		success: boolean;
		toolHistory?: string[];
	};
}

/**
 * Count consecutive calls of one tool, so a chatty agent that hammers the same
 * tool stays readable ("Read 3 files").
 */
function groupConsecutive(
	history: string[],
): Array<{name: string; count: number}> {
	const groups: Array<{name: string; count: number}> = [];
	for (const name of history) {
		const last = groups[groups.length - 1];
		if (last && last.name === name) {
			last.count++;
		} else {
			groups.push({name, count: 1});
		}
	}
	return groups;
}

export default function AgentProgress({
	subagentName,
	description,
	isLive = false,
	agentId,
	completedState,
}: AgentProgressProps) {
	const {colors} = useTheme();
	const isComplete = !!completedState;

	const [, forceRender] = useReducer((x: number) => x + 1, 0);

	// Poll the mutable progress state every 100ms
	useEffect(() => {
		if (!isLive || isComplete) return;

		const interval = setInterval(() => {
			forceRender();
		}, 100);

		return () => clearInterval(interval);
	}, [isLive, isComplete]);

	// Read current state from the correct progress source
	const progress = agentId ? getSubagentProgress(agentId) : subagentProgress;
	const toolCallCount = isComplete
		? completedState.toolCallCount
		: progress.toolCallCount;
	const tokenCount = isComplete
		? completedState.tokenCount
		: progress.tokenCount;
	const toolHistory = isComplete
		? (completedState.toolHistory ?? [])
		: progress.toolHistory;
	const allGroups = groupConsecutive(toolHistory);
	const MAX_VISIBLE_GROUPS = 3;
	const toolGroups = allGroups.slice(-MAX_VISIBLE_GROUPS);
	const hiddenEarlierCount = Math.max(0, allGroups.length - toolGroups.length);

	// Defensive: callers should pass a string, but a malformed model tool call
	// can supply a non-string. Coerce so we never render a raw object/array.
	const safeDescription =
		typeof description === 'string' ? description : String(description ?? '');
	const details = [
		toolCallCount > 0
			? `${toolCallCount} tool call${toolCallCount === 1 ? '' : 's'}`
			: '',
		tokenCount > 0 ? `~${formatCompactTokenCount(tokenCount)} tokens` : '',
		!isComplete && agentId ? 'Ctrl+S to view' : '',
	]
		.filter(Boolean)
		.join(' · ');

	const messageContent = (
		<Box flexDirection="column">
			<Text wrap="truncate-end" color={colors.tool}>
				⚒ <Text bold>{formatAgentName(subagentName)}</Text>
				<Text color={colors.text}>
					{' '}
					· {safeDescription.replace(/\s+/g, ' ')}
				</Text>
			</Text>

			<Box flexDirection="column" marginLeft={2}>
				<Text wrap="truncate-end" color={colors.secondary}>
					{completedState && (
						<Text
							color={completedState.success ? colors.success : colors.error}
						>
							{completedState.success ? '✓ Done' : '✗ Failed'}
							{details ? ' · ' : ''}
						</Text>
					)}
					{details}
				</Text>
				{hiddenEarlierCount > 0 && (
					<Text color={colors.secondary}>↳ {hiddenEarlierCount} earlier</Text>
				)}
				{toolGroups.map((g, i) => (
					<Text
						key={`${g.name}-${i}`}
						color={colors.secondary}
						wrap="truncate-end"
					>
						↳ {getGroupedCompactDescription(g.name, g.count)}
					</Text>
				))}
			</Box>
		</Box>
	);

	return <ToolMessage message={messageContent} hideBox={true} />;
}

/**
 * Renders multiple agent progress indicators for parallel execution.
 * Each agent gets its own row with independent progress tracking.
 */
interface MultiAgentProgressProps {
	agents: Array<{
		agentId: string;
		subagentName: string;
		description: string;
	}>;
	isLive?: boolean;
	completedStates?: Map<
		string,
		{
			toolCallCount: number;
			tokenCount: number;
			success: boolean;
		}
	>;
}

export function MultiAgentProgress({
	agents,
	isLive = false,
	completedStates,
}: MultiAgentProgressProps) {
	return (
		<Box flexDirection="column">
			{agents.map(agent => (
				<Box key={agent.agentId} marginBottom={1}>
					<AgentProgress
						subagentName={agent.subagentName}
						description={agent.description}
						isLive={isLive && !completedStates?.has(agent.agentId)}
						agentId={agent.agentId}
						completedState={completedStates?.get(agent.agentId)}
					/>
				</Box>
			))}
		</Box>
	);
}
