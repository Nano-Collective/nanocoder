import React from 'react';
import type {ConversationStateManager} from '@/app/utils/conversation-state';
import AgentProgress, {MultiAgentProgress} from '@/components/agent-progress';
import BashProgress from '@/components/bash-progress';
import {ErrorMessage} from '@/components/message-box';
import {
	ALWAYS_EXPANDED_TOOLS,
	displayToolResult,
	isToolResultError,
	LIVE_TASK_TOOLS,
	recordExpandableToolResult,
} from '@/components/tool-result-display';
import {getShowAgentBashOutput} from '@/config/preferences';
import {
	runStreamingBashTool,
	type StreamingBashRun,
} from '@/hooks/chat-handler/conversation/streaming-bash-tool';
import type {BashExecutionState} from '@/services/bash-executor';
import {
	clearAllSubagentProgress,
	getSubagentProgress,
	resetSubagentProgressById,
} from '@/services/subagent-events';
import {buildSubagentFailureMessage} from '@/subagents/failure-message';
import {MAX_CONCURRENT_AGENTS} from '@/subagents/subagent-executor';
import type {AgentToolArgs} from '@/tools/agent-tool';
import {startAgentExecution} from '@/tools/agent-tool';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import type {Task} from '@/tools/tasks/types';
import type {ToolManager} from '@/tools/tool-manager';
import type {ToolCall, ToolExecutionContext, ToolResult} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {generateKey} from '@/utils/key-generator';

/**
 * Validates and executes a single tool call.
 * Returns the tool call paired with its result for sequential post-processing.
 */
const executeOne = async (
	toolCall: ToolCall,
	processToolUse: (toolCall: ToolCall) => Promise<ToolResult>,
): Promise<{
	toolCall: ToolCall;
	result: ToolResult;
}> => {
	try {
		const result = await processToolUse(toolCall);
		return {toolCall, result};
	} catch (error) {
		return {
			toolCall,
			result: {
				tool_call_id: toolCall.id,
				role: 'tool' as const,
				name: toolCall.function.name,
				content: `Error: ${formatError(error)}`,
			},
		};
	}
};

/**
 * Execute an execute_bash tool call through the shared streaming runner,
 * mounting a live BashProgress so streamed output shows while the command runs.
 * Returns the captured BashExecutionState so the caller can render a completed
 * BashProgress (expanded mode) instead of the command-only formatter.
 */
const executeBashStreaming = async (
	toolCall: ToolCall,
	toolManager: ToolManager | null,
	setLiveComponent: (component: React.ReactNode) => void,
	signal?: AbortSignal,
	executionContext?: Omit<ToolExecutionContext, 'abortSignal'>,
): Promise<StreamingBashRun> => {
	// This path bypasses processToolUse, so it takes its own timeline
	// checkpoint. Bash is opaque: the scan before and after is the only way to
	// know which files the command touched.
	const {beginTimelineCapture, finishTimelineCapture} = await import(
		'@/acp/acp-timeline'
	);
	const {getSessionTimeline} = await import('@/services/rewind');
	const timeline =
		executionContext?.turnId && executionContext.sessionId
			? getSessionTimeline(
					executionContext.sessionId,
					executionContext.workingDirectory,
				)
			: null;
	const capture =
		timeline && toolManager
			? await beginTimelineCapture(
					{timeline},
					toolManager,
					toolCall,
					executionContext?.timelineMessageIndex ?? 0,
					toolCall.function.name,
					executionContext?.turnId,
				)
			: null;
	try {
		const execution = await runStreamingBashTool(
			toolCall,
			toolManager,
			setLiveComponent,
			'direct-bash',
			signal,
			executionContext?.sessionId,
		);
		return {...execution, toolCall};
	} finally {
		if (timeline) {
			await finishTimelineCapture({timeline}, capture);
		}
	}
};

/** Display + conversation-state options shared by every executed tool. */
export interface ToolDisplayOptions {
	compactDisplay?: boolean;
	onCompactToolCount?: (toolName: string) => void;
	onLiveTaskUpdate?: (tasks?: Task[]) => void;
	nonInteractiveMode?: boolean;
}

/**
 * Execute a single already-approved tool call. execute_bash streams through the
 * live BashProgress when a live area is available; everything else runs through
 * the validated registry handler. The single per-tool execution primitive
 * shared by the auto-execute batch and the (post-approval) confirmation path.
 */
export const executeApprovedTool = (
	toolCall: ToolCall,
	toolManager: ToolManager | null,
	processToolUse: (toolCall: ToolCall) => Promise<ToolResult>,
	setLiveComponent?: (component: React.ReactNode) => void,
	signal?: AbortSignal,
	executionContext?: Omit<ToolExecutionContext, 'abortSignal'>,
): Promise<StreamingBashRun | {toolCall: ToolCall; result: ToolResult}> => {
	if (toolCall.function.name === 'execute_bash' && setLiveComponent) {
		return executeBashStreaming(
			toolCall,
			toolManager,
			setLiveComponent,
			signal,
			executionContext,
		);
	}
	return executeOne(toolCall, processToolUse);
};

/**
 * Render one executed tool's result and fold it into conversation state. The
 * single display primitive shared by both execution paths, so compact-tally,
 * expanded-bash, live-task, and non-interactive rendering behave identically
 * regardless of whether the tool was auto-executed or user-approved.
 */
export const displayExecutedTool = async (
	execution: StreamingBashRun,
	toolManager: ToolManager | null,
	addToChatQueue: (component: React.ReactNode) => void,
	conversationStateManager: React.MutableRefObject<ConversationStateManager>,
	options?: ToolDisplayOptions,
): Promise<void> => {
	const {toolCall, result, bashState} = execution;

	// Show the full bash card (command + status + output) instead of folding it
	// into the compact tally. Needs a completed execution, so validation
	// failures with no bashState still condense.
	const showBashCard =
		getShowAgentBashOutput() &&
		result.name === 'execute_bash' &&
		bashState !== undefined;

	conversationStateManager.current.updateAfterToolExecution(
		toolCall,
		result.content,
	);

	const expandId = recordExpandableToolResult(toolCall, result, bashState);

	if (
		LIVE_TASK_TOOLS.has(result.name) &&
		!result.content.startsWith('Error: ')
	) {
		// Task tools render in the live area (updating in-place)
		const structured = result.structuredContent as
			| {tasks?: unknown}
			| undefined;
		const tasks = Array.isArray(structured?.tasks)
			? (structured.tasks as Task[])
			: undefined;
		options?.onLiveTaskUpdate?.(tasks);
	} else if (
		options?.compactDisplay &&
		!ALWAYS_EXPANDED_TOOLS.has(result.name) &&
		!showBashCard
	) {
		// In compact mode, signal the count callback for live display
		// (skip for tools that should always show expanded output).
		//
		// Non-interactive mode has no live tally renderer, so push
		// per-tool one-liners straight to the static queue to keep
		// tool activity in chronological order.
		//
		// Failures don't fold into the count tally; they render as a
		// condensed red one-liner ("⚒ write_file failed") instead of the
		// full error. The model still receives the full error in
		// conversation history — share displayToolResult's detection, so a
		// command that merely exited non-zero cannot read as a success.
		if (isToolResultError(result)) {
			// Condense failures to a short red one-liner in compact mode.
			await displayToolResult(
				toolCall,
				result,
				toolManager,
				addToChatQueue,
				true,
			);
		} else if (options.nonInteractiveMode) {
			await displayToolResult(
				toolCall,
				result,
				toolManager,
				addToChatQueue,
				true,
			);
		} else {
			options.onCompactToolCount?.(result.name);
		}
	} else if (result.name === 'execute_bash' && bashState) {
		// Expanded mode: render the completed BashProgress (command +
		// status + tokens), matching the confirmation path's completed view.
		addToChatQueue(
			<BashProgress
				key={generateKey(`direct-bash-complete-${toolCall.id}`)}
				executionId={bashState.executionId}
				command={bashState.command}
				completedState={bashState}
				showOutput={showBashCard}
			/>,
		);
	} else {
		// Full display mode
		await displayToolResult(
			toolCall,
			result,
			toolManager,
			addToChatQueue,
			false,
			expandId,
		);
	}
};

/** Classification for grouping tool calls */
type ToolGroup = 'readOnly' | 'agent' | 'other';

/**
 * Classify a tool call for grouping purposes.
 * Read-only tools and agent tools can be parallelized within their groups.
 */
const classifyTool = (
	toolCall: ToolCall,
	toolManager: ToolManager | null,
): ToolGroup => {
	if (toolCall.function.name === 'agent') return 'agent';
	if (toolManager?.isReadOnly(toolCall.function.name)) return 'readOnly';
	return 'other';
};

/**
 * Groups consecutive parallelizable tools for parallel execution.
 * Consecutive read-only tools and consecutive agent tools form parallel groups.
 * Other tools form single-item groups to preserve ordering.
 *
 * Example: [read, read, agent, agent, write, read] →
 *          [[read, read], [agent, agent], [write], [read]]
 */
const groupForParallelExecution = (
	tools: ToolCall[],
	toolManager: ToolManager | null,
): {group: ToolCall[]; type: ToolGroup}[] => {
	const groups: {group: ToolCall[]; type: ToolGroup}[] = [];
	let currentGroup: ToolCall[] = [];
	let currentType: ToolGroup | null = null;

	for (const toolCall of tools) {
		const type = classifyTool(toolCall, toolManager);
		const isParallelizable = type === 'readOnly' || type === 'agent';

		if (isParallelizable && type === currentType) {
			// Continue the current parallelizable group
			currentGroup.push(toolCall);
		} else {
			// Start a new group
			if (currentGroup.length > 0 && currentType !== null) {
				groups.push({group: currentGroup, type: currentType});
			}
			currentGroup = [toolCall];
			currentType = type;
		}
	}

	if (currentGroup.length > 0 && currentType !== null) {
		groups.push({group: currentGroup, type: currentType});
	}

	return groups;
};

/**
 * Renders a failed subagent run for the parent model.
 *
 * The `Error: ` prefix is load-bearing: callers detect a failed agent result
 * by it. The rest is shared with the native agent tool's failure path.
 */
const buildFailedAgentContent = (agentResult: {
	content: string;
	error?: string;
}): string =>
	`Error: ${buildSubagentFailureMessage(agentResult.error, agentResult.content)}`;

/**
 * Execute a batch of agent tool calls in parallel.
 * Returns tool results for all agents.
 */
const executeAgentBatch = async (
	agentToolCalls: ToolCall[],
	toolManager: ToolManager | null,
	addToChatQueue: (component: React.ReactNode) => void,
	compactDisplay?: boolean,
	setLiveComponent?: (component: React.ReactNode) => void,
	onCompactToolCount?: (toolName: string) => void,
	nonInteractiveMode?: boolean,
	signal?: AbortSignal,
	executionContext?: Omit<ToolExecutionContext, 'abortSignal'>,
): Promise<
	Array<{
		toolCall: ToolCall;
		result: ToolResult;
	}>
> => {
	// Enforce concurrency limit — return error results for excess agents
	const excessResults: Array<{toolCall: ToolCall; result: ToolResult}> = [];
	let toExecute = agentToolCalls;
	if (agentToolCalls.length > MAX_CONCURRENT_AGENTS) {
		const excess = agentToolCalls.slice(MAX_CONCURRENT_AGENTS);
		toExecute = agentToolCalls.slice(0, MAX_CONCURRENT_AGENTS);
		for (const toolCall of excess) {
			excessResults.push({
				toolCall,
				result: {
					tool_call_id: toolCall.id,
					role: 'tool' as const,
					name: toolCall.function.name,
					content: `Error: Maximum concurrent agent limit (${MAX_CONCURRENT_AGENTS}) exceeded. Please retry this agent call separately.`,
				},
			});
		}
	}

	// Start all agents
	const agentExecutions = toExecute.map(toolCall => {
		const parsedArgs = parseToolArguments(toolCall.function.arguments);
		// Coerce, don't assert: a weak model can emit these as objects/numbers,
		// and a non-string flowing into the progress UI crashes the renderer.
		const agentName =
			typeof parsedArgs.subagent_type === 'string'
				? parsedArgs.subagent_type
				: 'agent';
		const agentDesc =
			typeof parsedArgs.description === 'string' ? parsedArgs.description : '';

		const {agentId, promise} = startAgentExecution(
			parsedArgs as unknown as AgentToolArgs,
			{...executionContext, abortSignal: signal},
		);
		resetSubagentProgressById(agentId);

		return {toolCall, agentId, agentName, agentDesc, promise};
	});

	// Show live progress
	if (setLiveComponent && agentExecutions.length > 0) {
		const agentInfos = agentExecutions.map(e => ({
			agentId: e.agentId,
			subagentName: e.agentName,
			description: e.agentDesc,
		}));

		if (agentExecutions.length === 1) {
			const e = agentExecutions[0];
			setLiveComponent(
				<AgentProgress
					key={generateKey(`agent-live-direct-${e.toolCall.id}`)}
					subagentName={e.agentName}
					description={e.agentDesc}
					agentId={e.agentId}
					isLive={true}
				/>,
			);
		} else {
			setLiveComponent(
				<MultiAgentProgress
					key={generateKey('multi-agent-live-direct')}
					agents={agentInfos}
					isLive={true}
				/>,
			);
		}
	}

	// Await all results
	const settledResults = await Promise.allSettled(
		agentExecutions.map(e => e.promise),
	);

	// Clear live progress
	setLiveComponent?.(null);

	// Build results
	const results: Array<{toolCall: ToolCall; result: ToolResult}> = [];

	for (let i = 0; i < agentExecutions.length; i++) {
		const e = agentExecutions[i];
		const settled = settledResults[i];

		const agentResult =
			settled.status === 'fulfilled'
				? settled.value
				: {
						content: '',
						success: false,
						error:
							settled.reason instanceof Error
								? settled.reason.message
								: String(settled.reason),
					};

		const progress = getSubagentProgress(e.agentId);

		const result: ToolResult = {
			tool_call_id: e.toolCall.id,
			role: 'tool' as const,
			name: e.toolCall.function.name,
			content: agentResult.success
				? agentResult.content
				: buildFailedAgentContent(agentResult),
			// A subagent that read a page hands back a summary written while
			// looking at it: mark it so the parent's next call is judged with it.
			...(agentResult.success && agentResult.externalSource
				? {externalSource: agentResult.externalSource}
				: {}),
		};

		results.push({toolCall: e.toolCall, result});
		recordExpandableToolResult(e.toolCall, result);

		// Compact: feed into the shared count accumulator so delegated-task
		// summaries group with other tool counts. Errors are still shown in
		// full. Non-compact: render the rich AgentProgress card.
		//
		// Non-interactive mode bypasses the live accumulator (nothing renders
		// it) and pushes a one-liner directly into the static queue so tool
		// activity appears in chronological order in stdout.
		if (compactDisplay) {
			const isError = result.content.startsWith('Error: ');
			if (isError) {
				await displayToolResult(
					e.toolCall,
					result,
					toolManager,
					addToChatQueue,
				);
			} else if (nonInteractiveMode) {
				await displayToolResult(
					e.toolCall,
					result,
					toolManager,
					addToChatQueue,
					true,
				);
			} else {
				onCompactToolCount?.(result.name);
			}
		} else {
			addToChatQueue(
				<AgentProgress
					key={generateKey(`agent-complete-${e.toolCall.id}`)}
					subagentName={e.agentName}
					description={e.agentDesc}
					agentId={e.agentId}
					completedState={{
						toolCallCount: progress.toolCallCount,
						tokenCount: progress.tokenCount,
						success: agentResult.success,
						toolHistory: [...progress.toolHistory],
					}}
				/>,
			);
		}
	}

	clearAllSubagentProgress();

	// Append error results for excess agents that were rejected
	for (const excess of excessResults) {
		results.push(excess);
		addToChatQueue(
			<ErrorMessage
				key={generateKey(`agent-excess-${excess.toolCall.id}`)}
				message={excess.result.content}
				hideBox={true}
			/>,
		);
	}

	return results;
};

/**
 * Executes tools directly without confirmation.
 * Read-only tools and agent tools in consecutive groups are executed in parallel.
 * Other tools are executed sequentially to preserve ordering.
 * Results are displayed in the original input order.
 *
 * Stops before the next tool once `options.signal` is aborted, so an Escape
 * during one tool of an auto-approved batch does not let the rest run.
 *
 * @returns Results for the tools that ran, in input order. When the batch
 * stops early (abort, or `beforeExecute` declining) this is a prefix of the
 * input and the caller must pair the remaining tool calls with results.
 */
export const executeToolsDirectly = async (
	toolsToExecuteDirectly: ToolCall[],
	toolManager: ToolManager | null,
	conversationStateManager: React.MutableRefObject<ConversationStateManager>,
	addToChatQueue: (component: React.ReactNode) => void,
	options?: {
		compactDisplay?: boolean;
		onCompactToolCount?: (toolName: string) => void;
		onLiveTaskUpdate?: (tasks?: Task[]) => void;
		setLiveComponent?: (component: React.ReactNode) => void;
		/**
		 * When true, compact tool results push a one-liner directly to the
		 * static chat queue instead of into the live-tally accumulator
		 * (which nothing renders in run mode). Keeps tool activity in
		 * chronological order for stdout.
		 */
		nonInteractiveMode?: boolean;
		/**
		 * Parent turn's abort signal. Threaded into agent batches so a user
		 * cancel (escape) propagates into running subagents.
		 */
		signal?: AbortSignal;
		executionContext?: Omit<ToolExecutionContext, 'abortSignal'>;
		/** Stop the batch when an execution-time approval decision changes. */
		beforeExecute?: (toolCall: ToolCall) => Promise<boolean>;
		/**
		 * Wrap a sequential tool execution, e.g. to snapshot the workspace
		 * around an opaque tool call. Not applied to parallel groups.
		 */
		aroundTool?: <T>(toolCall: ToolCall, run: () => Promise<T>) => Promise<T>;
	},
): Promise<ToolResult[]> => {
	// Import processToolUse here to avoid circular dependencies
	const {processToolUse} = await import('@/message-handler');
	const processToolWithContext = (toolCall: ToolCall) =>
		processToolUse(toolCall, {
			...options?.executionContext,
			abortSignal: options?.signal,
		});

	// Group consecutive parallelizable tools
	const groups = groupForParallelExecution(toolsToExecuteDirectly, toolManager);

	const directResults: ToolResult[] = [];

	for (const {group, type} of groups) {
		if (options?.signal?.aborted) {
			return directResults;
		}
		for (const toolCall of group) {
			if (options?.beforeExecute && !(await options.beforeExecute(toolCall))) {
				return directResults;
			}
		}
		let executions: Array<{
			toolCall: ToolCall;
			result: ToolResult;
			bashState?: BashExecutionState;
		}>;

		if (type === 'agent' && group.length > 0) {
			// Parallel execution for consecutive agent tools
			// Note: The promise resolves with the raw agent result. We return the
			// ORIGINAL toolCall (with placeholders) to preserve history.
			const agentResults = await executeAgentBatch(
				group,
				toolManager,
				addToChatQueue,
				options?.compactDisplay,
				options?.setLiveComponent,
				options?.onCompactToolCount,
				options?.nonInteractiveMode,
				options?.signal,
				options?.executionContext,
			);

			// Agent results are already displayed by executeAgentBatch
			for (const {toolCall, result} of agentResults) {
				directResults.push(result);
				conversationStateManager.current.updateAfterToolExecution(
					toolCall,
					result.content,
				);
			}
			continue;
		}

		if (type === 'readOnly' && group.length > 1) {
			// Parallel execution for consecutive read-only tools
			executions = await Promise.all(
				group.map(toolCall => executeOne(toolCall, processToolWithContext)),
			);
		} else {
			// Sequential execution for non-parallelizable tools (or single-item groups)
			executions = [];
			for (const toolCall of group) {
				// Escape during the previous tool: don't start the next one.
				if (options?.signal?.aborted) break;
				const runTool = () =>
					executeApprovedTool(
						toolCall,
						toolManager,
						processToolWithContext,
						options?.setLiveComponent,
						options?.signal,
						options?.executionContext,
					);
				executions.push(
					await (options?.aroundTool
						? options.aroundTool(toolCall, runTool)
						: runTool()),
				);
			}
		}

		// Display results in order
		for (const execution of executions) {
			directResults.push(execution.result);
			await displayExecutedTool(
				execution,
				toolManager,
				addToChatQueue,
				conversationStateManager,
				options,
			);
		}
	}

	return directResults;
};
