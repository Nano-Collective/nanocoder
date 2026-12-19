import React from 'react';
import BashProgress from '@/components/bash-progress';
import {type BashExecutionState} from '@/services/bash-executor';
import {
	appendPostToolUseOutput,
	runPreToolUseGate,
} from '@/services/lifecycle-hooks';
import {
	formatBackgroundStart,
	isRunInBackground,
	startBackgroundJob,
} from '@/tools/bash-jobs';
import {
	bashRunFailed,
	distillBashResultForLLM,
	executeBashCommand,
	resolveBashTimeoutMs,
} from '@/tools/execute-bash';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import {formatValidationError} from '@/tools/runtime/tool-validation';
import type {ToolManager} from '@/tools/tool-manager';
import type {ToolCall, ToolResult} from '@/types/core';
import {generateKey} from '@/utils/key-generator';

export interface StreamingBashRun {
	toolCall: ToolCall;
	result: ToolResult;
	/**
	 * Present only on a successful run. Absent when validation failed (the
	 * caller should render the error result via the normal formatter rather
	 * than a completed BashProgress card).
	 */
	bashState?: BashExecutionState;
}

/**
 * Run an `execute_bash` tool call through the streaming executor: validate the
 * args (the streaming executor bypasses the validated registry handler, so the
 * per-tool validator must run here), mount a live `BashProgress` so output shows
 * while the command runs, await completion, then clear the live component.
 *
 * Used by the unified tool-execution routine in `tool-executor` for both
 * auto-executed and user-approved bash calls, so the live bash rendering
 * behaves identically regardless of how the tool was approved. Callers own how
 * the completed state is displayed (inline vs. deferred tally).
 */
export async function runStreamingBashTool(
	toolCall: ToolCall,
	toolManager: ToolManager | null,
	setLiveComponent: (component: React.ReactNode) => void,
	keyPrefix: string,
	signal?: AbortSignal,
	sessionId?: string,
): Promise<StreamingBashRun> {
	// This path bypasses processToolUse (and therefore its hook gate), so the
	// lifecycle gate has to run here too — otherwise a policy hook on
	// execute_bash would be silently skipped for the interactive TUI, which is
	// exactly where it matters most. The conversation loop already gates before
	// prompting for approval; runPreToolUseGate is idempotent per tool call, so
	// this is a backstop for callers that reach here directly, not a second run
	// of the hook. It runs before validation so the validator checks the
	// arguments a json-io hook rewrote, not the model's.
	const gate = await runPreToolUseGate(
		toolCall,
		parseToolArguments(toolCall.function.arguments),
	);
	const refusal = gate.blocked
		? `Error: ${gate.reason}`
		: gate.askApproval
			? 'Error: A pre-tool-use hook asked for approval, and this tool call has no approval prompt.'
			: undefined;
	if (refusal) {
		setLiveComponent(null);
		return {
			toolCall,
			result: {
				tool_call_id: toolCall.id,
				role: 'tool' as const,
				name: toolCall.function.name,
				content: refusal,
				isError: true,
			},
		};
	}

	const parsedArgs = parseToolArguments(toolCall.function.arguments);

	const validator = toolManager?.getToolValidator(toolCall.function.name);
	const validation = validator
		? await validator(parsedArgs)
		: ({valid: true} as const);
	if (!validation.valid) {
		setLiveComponent(null);
		return {
			toolCall,
			result: {
				tool_call_id: toolCall.id,
				role: 'tool' as const,
				name: toolCall.function.name,
				// A failed call still returns a result, so post-tool-use sees it —
				// matching processToolUse, where a validation throw lands in the
				// catch and fires the hook there.
				content: await appendPostToolUseOutput(
					toolCall.function.name,
					parsedArgs,
					formatValidationError(validation.error, validation.details),
				),
				isError: true,
			},
		};
	}

	const commandStr = parsedArgs.command as string;

	// A background job returns as soon as it has a job id and its first output.
	// It is not tied to this turn's AbortSignal, and no live BashProgress is
	// mounted: the process is expected to outlive the tool call.
	if (isRunInBackground(parsedArgs.run_in_background)) {
		const {job, error} = await startBackgroundJob(commandStr, {sessionId});
		setLiveComponent(null);
		const content = error
			? error
			: job
				? formatBackgroundStart(job)
				: `Error: background job could not be started.`;
		return {
			toolCall,
			result: {
				tool_call_id: toolCall.id,
				role: 'tool' as const,
				name: toolCall.function.name,
				content: await appendPostToolUseOutput(
					toolCall.function.name,
					parsedArgs,
					content,
				),
				isError: !!error || !job,
			},
		};
	}

	// The interactive path runs the command itself, so the per-call limit has
	// to be forwarded here too - otherwise timeout_seconds would be honoured in
	// headless and ACP runs but silently ignored in the TUI.
	const timeoutMs = resolveBashTimeoutMs(
		parsedArgs.timeout_seconds as number | undefined,
	);
	const {executionId, promise} = executeBashCommand(commandStr, {
		timeoutMs,
		signal,
	});
	setLiveComponent(
		<BashProgress
			key={generateKey(`${keyPrefix}-${toolCall.id}`)}
			executionId={executionId}
			command={commandStr}
			isLive={true}
		/>,
	);

	const bashState = await promise;
	setLiveComponent(null);

	const llmContent = await distillBashResultForLLM(bashState, {
		rerun: async narrowCommand => {
			if (signal?.aborted) return null;
			const rerun = executeBashCommand(narrowCommand, {timeoutMs, signal});
			setLiveComponent(
				<BashProgress
					key={generateKey(`${keyPrefix}-${toolCall.id}-rerun`)}
					executionId={rerun.executionId}
					command={narrowCommand}
					isLive={true}
				/>,
			);
			try {
				return await rerun.promise;
			} finally {
				setLiveComponent(null);
			}
		},
	});

	const content = await appendPostToolUseOutput(
		toolCall.function.name,
		parsedArgs,
		llmContent,
	);

	return {
		toolCall,
		result: {
			tool_call_id: toolCall.id,
			role: 'tool' as const,
			name: toolCall.function.name,
			content,
			isError: bashRunFailed(bashState),
		},
		bashState,
	};
}
