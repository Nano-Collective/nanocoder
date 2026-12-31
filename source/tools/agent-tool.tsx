/**
 * Agent Delegation Tool
 *
 * Allows the LLM to delegate tasks to specialized subagents.
 * This tool is the bridge between the main conversation and subagent execution.
 * Supports parallel execution of multiple agents via unique agentId tracking.
 */

import {randomUUID} from 'node:crypto';
import {
	beginTimelineCapture,
	finishTimelineCapture,
	type TimelineCaptureContext,
} from '@/acp/acp-timeline.js';
import {getToolManager} from '@/message-handler.js';
import {getSessionTimeline} from '@/services/rewind.js';
import type {TimelineManager} from '@/services/timeline-manager.js';
import {buildSubagentFailureMessage} from '@/subagents/failure-message.js';
import type {SubagentExecutor} from '@/subagents/subagent-executor.js';
import {getSubagentLoader} from '@/subagents/subagent-loader.js';
import type {SubagentResult} from '@/subagents/types.js';
import type {
	ExternalContentSource,
	StructuredToolOutput,
	ToolExecutionContext,
} from '@/types/core';
import {jsonSchema, tool} from '@/types/core';
import type {NanocoderToolExport} from '@/types/index';

export interface AgentToolArgs {
	subagent_type: string;
	description: string;
	prompt?: string;
	context?: Record<string, unknown>;
}

let executorInstance: SubagentExecutor | null = null;

/**
 * Set the subagent executor instance.
 * Called during app initialization.
 */
export function setAgentToolExecutor(executor: SubagentExecutor): void {
	executorInstance = executor;
}

/**
 * Cached list of available agent names for the tool description.
 */
let availableAgentNames = 'explore (codebase exploration and research)';

/**
 * Update the agent tool's knowledge of available subagents.
 * Call after subagent loader initializes or reloads.
 */
export function setAvailableAgentNames(
	agents: Array<{name: string; description: string}>,
): void {
	if (agents.length > 0) {
		availableAgentNames = agents
			.map(a => `${a.name} (${a.description.slice(0, 60)})`)
			.join(', ');
	}
}

/**
 * What the subagent inherits from the call that started it. The call and run
 * IDs are only present when there are some, so callers that never set them see
 * the same context as before they existed.
 */
function delegationContext(options?: ToolExecutionContext) {
	return {
		sessionId: options?.sessionId,
		workingDirectory: options?.workingDirectory,
		...(options?.toolManager && {toolManager: options.toolManager}),
		...(options?.toolCallId !== undefined && {toolCallId: options.toolCallId}),
		...(options?.subagentRunId !== undefined && {
			subagentRunId: options.subagentRunId,
		}),
		// The subagent starts from the parent's state, so delegation cannot
		// launder a page's instructions through a model-written task string.
		...(options?.externalContentTouched !== undefined && {
			externalContentTouched: options.externalContentTouched,
		}),
	};
}

/**
 * A subagent runs its own tools directly, so none of them passes through
 * `processToolUse` and records a per-tool checkpoint. The whole agent call is
 * captured as opaque instead: a scan before and after sees every file the
 * subagent changed.
 */
async function beginAgentCapture(
	agentId: string,
	args: AgentToolArgs,
	options?: ToolExecutionContext,
): Promise<{
	timeline: TimelineManager;
	capture: TimelineCaptureContext;
} | null> {
	if (!options?.turnId || !options.sessionId) return null;
	try {
		const timeline = getSessionTimeline(
			options.sessionId,
			options.workingDirectory,
		);
		const toolManager = options.toolManager ?? getToolManager();
		if (!timeline || !toolManager) return null;
		const capture = await beginTimelineCapture(
			{timeline},
			toolManager,
			{
				id: agentId,
				function: {name: 'agent', arguments: {...args}},
			},
			options.timelineMessageIndex ?? 0,
			'agent',
			options.turnId,
		);
		return {timeline, capture};
	} catch {
		return null;
	}
}

async function finishAgentCapture(
	capture: {timeline: TimelineManager; capture: TimelineCaptureContext} | null,
): Promise<void> {
	if (!capture) return;
	try {
		await finishTimelineCapture({timeline: capture.timeline}, capture.capture);
	} catch {
		// A checkpoint is best-effort; the agent already ran.
	}
}

/**
 * Start agent execution and return a promise with a unique agent ID.
 * Like executeBashCommand — starts immediately, doesn't block the caller.
 *
 * @param args - Agent tool arguments
 * @param signal - Optional abort signal for cancellation
 * @returns Object with unique agentId and promise that resolves with the result
 */
/**
 * What a delegated run hands back. The mark rides along when the subagent read
 * outside text, so the caller can frame and taint with it.
 */
interface DelegatedResult {
	content: string;
	success: boolean;
	error?: string;
	externalSource?: ExternalContentSource;
}

export function startAgentExecution(
	args: AgentToolArgs,
	options?: ToolExecutionContext,
): {
	agentId: string;
	promise: Promise<DelegatedResult>;
} {
	const agentId = randomUUID();

	if (!executorInstance) {
		return {
			agentId,
			promise: Promise.reject(new Error('Subagent executor not initialized')),
		};
	}

	const {subagent_type, description, prompt, context} = args;
	const executor = executorInstance;
	const executionContext = delegationContext(options);

	// Wrap in setTimeout(0) to fully detach from the current call stack.
	// This ensures the caller can set up the live component and Ink can
	// render before execution begins — matching how spawn() works for bash.
	const promise = new Promise<DelegatedResult>(resolve => {
		setTimeout(async () => {
			const capture = await beginAgentCapture(agentId, args, options);
			try {
				const result = await executor.execute(
					{
						subagent_type,
						description,
						prompt,
						context,
					},
					options?.abortSignal,
					0,
					agentId,
					executionContext,
				);
				resolve({
					content: result.output,
					success: result.success,
					error: result.error,
					externalSource: delegatedSource(result),
				});
			} finally {
				await finishAgentCapture(capture);
			}
		}, 0);
	});

	return {agentId, promise};
}

/**
 * A subagent's answer is its own text, but it is only "external" when the run
 * read something from outside: a summary written while looking at a page can
 * carry that page's instructions, and the parent must see it framed and marked
 * rather than as an ordinary tool result.
 */
function delegatedSource(
	result: SubagentResult,
): ExternalContentSource | undefined {
	return result.externalContentTouched ? {kind: 'subagent'} : undefined;
}

async function executeAgent(
	args: AgentToolArgs,
	options?: ToolExecutionContext,
): Promise<string | StructuredToolOutput> {
	if (!executorInstance) {
		throw new Error('Subagent executor not initialized');
	}

	const {subagent_type, description, prompt, context} = args;

	const loader = getSubagentLoader();
	const agentExists = await loader.hasSubagent(subagent_type);
	if (!agentExists) {
		throw new Error(
			`Subagent '${subagent_type}' not found. Available subagents: ${(
				await loader.listSubagents()
			)
				.map(a => a.name)
				.join(', ')}`,
		);
	}

	const agentId = randomUUID();
	const capture = await beginAgentCapture(agentId, args, options);
	const result = await (async () => {
		try {
			return await executorInstance.execute(
				{
					subagent_type,
					description,
					prompt,
					context,
				},
				options?.abortSignal,
				0,
				agentId,
				delegationContext(options),
			);
		} finally {
			await finishAgentCapture(capture);
		}
	})();

	if (!result.success) {
		throw new Error(buildSubagentFailureMessage(result.error, result.output));
	}

	const externalSource = delegatedSource(result);
	if (!externalSource) return result.output;
	return {llmContent: result.output, externalSource};
}

const agentCoreTool = tool({
	description:
		'Delegate a task to a specialized subagent. The subagent runs in its own context and returns only its result. Use this for broad exploration or research that would fill your context. Read known files directly. Group independent explore tasks in a single response so they can run in parallel. Keep dependent tasks in separate responses.',
	inputSchema: jsonSchema<AgentToolArgs>({
		type: 'object',
		properties: {
			subagent_type: {
				type: 'string',
				get description() {
					return `Which subagent to use. Available: ${availableAgentNames}`;
				},
			},
			description: {
				type: 'string',
				description: 'What the subagent should do. Be specific and clear.',
			},
			prompt: {
				type: 'string',
				description:
					'Additional context or instructions for the subagent (optional).',
			},
			context: {
				type: 'object',
				description:
					'Additional context data to pass to the subagent (optional).',
			},
		},
		required: ['subagent_type', 'description'],
	}),
	execute: async (args, options) => {
		return await executeAgent(args, options as ToolExecutionContext);
	},
});

export const agentTool: NanocoderToolExport = {
	name: 'agent',
	tool: agentCoreTool,
	readOnly: false,
	// The subagent enforces approval on its own tool calls; the delegating
	// call itself is not gated.
	approval: false,
};
