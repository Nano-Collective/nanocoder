import {Box, Text, useInput} from 'ink';
import React, {useEffect, useReducer} from 'react';
import AssistantMessage from '@/components/assistant-message';
import AssistantReasoning from '@/components/assistant-reasoning';
import ChatQueue from '@/components/chat-queue';
import StreamingMessage from '@/components/streaming-message';
import StreamingReasoning from '@/components/streaming-reasoning';
import {formatAgentName, ToolCallLine} from '@/components/tool-call-line';
import {isToolResultError} from '@/components/tool-result-display';
import UserMessage from '@/components/user-message';
import {useTerminalWidth} from '@/hooks/useTerminalWidth';
import {useTheme} from '@/hooks/useTheme';
import {getSubagentSession} from '@/services/subagent-session-store';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';

interface SubagentViewProps {
	agentId: string;
	onDetach: () => void;
	/** Cancels the running turn, which also stops the subagent. */
	onCancel?: () => void;
	reasoningExpanded: boolean;
	altScreenActive?: boolean;
}

export function SubagentView({
	agentId,
	onDetach,
	onCancel,
	reasoningExpanded,
	altScreenActive = false,
}: SubagentViewProps) {
	const {colors} = useTheme();
	const width = useTerminalWidth();
	const [, forceRender] = useReducer((x: number) => x + 1, 0);

	// Poll the mutable session store every 100ms for updates
	useEffect(() => {
		const interval = setInterval(() => forceRender(), 100);
		return () => clearInterval(interval);
	}, []);

	// Esc only goes back to the chat. Ctrl+C stops the turn first; App.tsx
	// leaves Ctrl+C to this view while it is open.
	useInput((input, key) => {
		if (key.escape) {
			onDetach();
		}
		if (key.ctrl && input === 'c') {
			onCancel?.();
			onDetach();
		}
	});

	const session = getSubagentSession(agentId);

	// Automatically detach if session cleans up or completes
	// This happens when subagent finishes running and executor cleans it up.
	useEffect(() => {
		if (!session) {
			onDetach();
		}
	}, [session, onDetach]);

	if (!session) {
		return null;
	}

	const padding = altScreenActive ? 1 : 0;
	const agentName = formatAgentName(session.subagentName);
	const toolCalls = new Map(
		session.messages.flatMap(msg =>
			(msg.tool_calls ?? []).map(call => [call.id, call] as const),
		),
	);

	const chatComponents = session.messages
		.map((msg, index) => {
			if (msg.role === 'user') {
				return (
					<UserMessage
						key={`user-${index}`}
						message={msg.content.replace(/^Task:\s*/, '').trimEnd()}
						label="Task"
					/>
				);
			}
			if (msg.role === 'assistant' && msg.content) {
				return (
					<AssistantMessage
						key={`assistant-${index}`}
						message={msg.content}
						model={agentName}
						showUsageFooter={false}
						hugNext={true}
					/>
				);
			}
			if (msg.role === 'tool') {
				const call = toolCalls.get(msg.tool_call_id ?? '');
				const args = parseToolArguments(call?.function.arguments);
				return (
					<ToolCallLine
						key={`tool-${index}`}
						toolName={msg.name ?? call?.function.name ?? 'tool'}
						args={typeof args === 'object' && args !== null ? args : undefined}
						failed={
							// A saved message holds the text but not the failure flag.
							/^EXIT_CODE: (?!0\b)/.test(msg.content) ||
							isToolResultError({
								tool_call_id: msg.tool_call_id ?? '',
								role: 'tool',
								name: msg.name ?? '',
								content: msg.content,
							})
						}
						width={width}
					/>
				);
			}
			return null;
		})
		.filter(Boolean);

	const liveComponent =
		session.streamingText || session.streamingReasoning ? (
			<React.Fragment>
				{session.streamingReasoning && !session.streamingText && (
					<StreamingReasoning
						reasoning={session.streamingReasoning}
						expand={reasoningExpanded}
					/>
				)}
				{session.streamingReasoning && session.streamingText && (
					<AssistantReasoning
						reasoning={session.streamingReasoning}
						expand={reasoningExpanded}
					/>
				)}
				{session.streamingText && (
					<StreamingMessage message={session.streamingText} model={agentName} />
				)}
			</React.Fragment>
		) : null;

	return (
		<Box flexDirection="column" flexGrow={1} height="100%">
			<Box
				paddingX={padding}
				borderBottomColor={colors.secondary}
				borderStyle="single"
				borderTop={false}
				borderLeft={false}
				borderRight={false}
			>
				<Text color={colors.secondary}>Main Session &gt; </Text>
				<Text color={colors.primary} bold>
					{agentName}
				</Text>
				<Box flexGrow={1} />
				<Text color={colors.secondary}>Press Esc to detach</Text>
			</Box>

			{/* Inline mode prints through <Static>, which this padding cannot reach. */}
			<Box flexGrow={1} flexDirection="column" paddingX={padding}>
				<ChatQueue
					staticComponents={[]}
					queuedComponents={chatComponents}
					// Key the underlying <Static> by agent so cycling to another
					// session remounts it — a reused <Static> only ever appends
					// past its item index, so the new agent's transcript would
					// otherwise never print.
					clearKey={agentId}
					disableStatic={altScreenActive}
					renderLastQueuedComponentLive={false}
				/>
				{liveComponent && <Box flexDirection="column">{liveComponent}</Box>}
			</Box>
		</Box>
	);
}
