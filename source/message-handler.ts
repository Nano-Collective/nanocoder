import {
	beginTimelineCapture,
	finishTimelineCapture,
	type TimelineCaptureContext,
} from '@/acp/acp-timeline';
import {noteAgentsMdAccessForTool} from '@/conversation/agents-md';
import type {CustomCommandLoader} from '@/custom-commands/loader';
import {invalidArgumentsResult} from '@/hooks/chat-handler/utils/tool-filters';
import {maybeAutoCommit} from '@/services/auto-commit';
import {formatWrittenFile} from '@/services/formatters';
import {
	appendPostToolUseOutput,
	runPreToolUseGate,
} from '@/services/lifecycle-hooks';
import {getSessionTimeline} from '@/services/rewind';
import type {TimelineManager} from '@/services/timeline-manager';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import {createCancellationResults} from '@/tools/runtime/tool-cancellation';
import {toolErrorToContent} from '@/tools/runtime/tool-validation';
import {truncateToolResult} from '@/tools/runtime/truncate-tool-result';
import type {ToolManager} from '@/tools/tool-manager';
import type {
	ToolCall,
	ToolExecutionContext,
	ToolHandler,
	ToolResult,
} from '@/types/index';

// This will be set by the ChatSession
let toolRegistryGetter: (() => Record<string, ToolHandler>) | null = null;

// This will be set by the App
let toolManagerGetter: (() => ToolManager | null) | null = null;

// Set by the init paths so slash commands can reach the already-populated
// CustomCommandLoader (the one bundle skills also registered into) instead
// of spinning up a fresh instance that only knows about flat .nanocoder/commands/.
let commandLoaderGetter: (() => CustomCommandLoader | null) | null = null;

export function setToolRegistryGetter(
	getter: () => Record<string, ToolHandler>,
) {
	toolRegistryGetter = getter;
}

export function setToolManagerGetter(getter: () => ToolManager | null) {
	toolManagerGetter = getter;
}

export function getToolManager(): ToolManager | null {
	return toolManagerGetter ? toolManagerGetter() : null;
}

export function setCommandLoaderGetter(
	getter: () => CustomCommandLoader | null,
) {
	commandLoaderGetter = getter;
}

export function getCommandLoader(): CustomCommandLoader | null {
	return commandLoaderGetter ? commandLoaderGetter() : null;
}

export async function processToolUse(
	toolCall: ToolCall,
	options?: ToolExecutionContext,
): Promise<ToolResult> {
	// Unparsable arguments arrive as `{}`. The conversation loops reject these
	// calls before they get here; this keeps any other caller from running the
	// tool with that placeholder.
	if (toolCall.argumentsError !== undefined) {
		return invalidArgumentsResult(toolCall);
	}

	// A cancelled turn must not start another tool. Callers that run a batch
	// check between tools too; this covers any that don't.
	if (options?.abortSignal?.aborted) {
		return {...createCancellationResults([toolCall])[0], isError: true};
	}

	let handlerStarted = false;
	try {
		const toolRegistry =
			options?.toolManager?.getToolRegistry() ?? toolRegistryGetter?.();
		if (!toolRegistry) {
			throw new Error('Tool registry not initialized');
		}

		const handler = toolRegistry[toolCall.function.name];
		if (!handler) {
			throw new Error(`Unknown tool: ${toolCall.function.name}`);
		}

		// Parse arguments - use strict mode to throw error on parse failure
		// Strict mode is required here to catch malformed arguments before tool execution
		const parsedArgs = parseToolArguments<Record<string, unknown>>(
			toolCall.function.arguments,
			{strict: true},
		);
		// Lifecycle gate: a pre-tool-use hook that exits non-zero denies the
		// call outright, and its output goes back to the model as the reason so
		// it can adapt instead of retrying blindly.
		const gate = await runPreToolUseGate(toolCall, parsedArgs);
		if (gate.blocked) {
			return {
				tool_call_id: toolCall.id,
				role: 'tool',
				name: toolCall.function.name,
				content: truncateToolResult(`Error: ${gate.reason}`),
				isError: true,
			};
		}
		if (options?.abortSignal?.aborted) {
			return {...createCancellationResults([toolCall])[0], isError: true};
		}

		handlerStarted = true;

		// Per-tool before-images, only for the interactive loop: it sets turnId
		// so `/rewind` can put back exactly the files a turn touched. ACP wraps
		// its own capture and never sets it here, so the two cannot double up.
		let captureTimeline: TimelineManager | null = null;
		let timelineCapture: TimelineCaptureContext = null;
		if (options?.turnId && options.sessionId) {
			try {
				captureTimeline = getSessionTimeline(
					options.sessionId,
					options.workingDirectory,
				);
				const captureTools = options.toolManager ?? getToolManager();
				if (captureTimeline && captureTools) {
					timelineCapture = await beginTimelineCapture(
						{timeline: captureTimeline},
						captureTools,
						toolCall,
						options.timelineMessageIndex ?? 0,
						toolCall.function.name,
						options.turnId,
					);
				}
			} catch {
				// A checkpoint is best-effort: never stop the tool over it.
			}
		}

		const result = await (async () => {
			try {
				return await handler(parsedArgs, options);
			} finally {
				if (captureTimeline) {
					try {
						await finishTimelineCapture(
							{timeline: captureTimeline},
							timelineCapture,
						);
					} catch {
						// Same: the tool already ran, a capture failure changes nothing.
					}
				}
			}
		})();
		// Image bytes stay off `content` so truncation cannot chew them up
		// and the model receives them as image parts, not a base64 blob.
		const isVisual =
			!!result && typeof result === 'object' && 'images' in result;
		// Handlers may return a plain string or structured output. Only an
		// object carrying `llmContent` is treated as structured; anything else
		// (string, or a legacy undefined) passes through as the content.
		const isStructured =
			!!result &&
			typeof result === 'object' &&
			'llmContent' in result &&
			!isVisual;
		const rawContent = isStructured || isVisual ? result.llmContent : result;
		const truncated =
			typeof rawContent === 'string'
				? truncateToolResult(rawContent)
				: (rawContent as string);
		const failed =
			typeof result === 'object' &&
			result !== null &&
			'isError' in result &&
			result.isError === true;
		// A successful read/edit means the agent now works in that directory:
		// remember any AGENTS.md above it for the next model request.
		if (!failed) {
			noteAgentsMdAccessForTool(toolCall.function.name, parsedArgs);
		}
		// Formatters run on a successful write only, and before post-tool-use
		// so its hooks see the formatted file.
		const content =
			typeof truncated === 'string' && !failed
				? await formatWrittenFile(toolCall.function.name, parsedArgs, truncated)
				: truncated;

		// Only string content is extended; a structured payload passes through
		// untouched.
		const withHooks =
			typeof content === 'string'
				? await appendPostToolUseOutput(
						toolCall.function.name,
						parsedArgs,
						content,
					)
				: content;

		// Commit after post-tool-use hooks, so a formatter hook's rewrite of the
		// file lands in the same commit instead of being left behind.
		const commitNote = failed
			? null
			: await maybeAutoCommit(
					toolCall.function.name,
					parsedArgs,
					options?.client,
				);

		return {
			tool_call_id: toolCall.id,
			role: 'tool',
			name: toolCall.function.name,
			content:
				commitNote && typeof withHooks === 'string'
					? `${withHooks}\n\n${commitNote}`
					: withHooks,
			...(isStructured && result.structured !== undefined
				? {structuredContent: result.structured}
				: {}),
			...(isVisual && result.images.length > 0 ? {images: result.images} : {}),
			// A handler can report failure without throwing (a non-zero shell exit
			// returns normally); surface it so --json and ACP see a failed call.
			...(failed ? {isError: true} : {}),
		};
	} catch (error) {
		if (!handlerStarted && options?.abortSignal?.aborted) {
			return {...createCancellationResults([toolCall])[0], isError: true};
		}
		// Convert exceptions (including an unknown tool, validation failures
		// thrown by the validated handler, and argument-parsing failures above)
		// into content the model can see and correct. `isError: true` lets callers
		// building telemetry/logs (e.g. the `--json` headless report) tell
		// this apart from a normal result without re-parsing `content`.
		//
		// post-tool-use fires here too: the event is "after a tool returns",
		// and a failed call is exactly what an audit-log or notification hook
		// most wants to see. Argument parsing may itself be what threw, so the
		// hook gets a best-effort lenient parse rather than nothing.
		const failedArgs = parseToolArguments<Record<string, unknown>>(
			toolCall.function.arguments,
		);
		return {
			tool_call_id: toolCall.id,
			role: 'tool',
			name: toolCall.function.name,
			content: await appendPostToolUseOutput(
				toolCall.function.name,
				failedArgs,
				truncateToolResult(toolErrorToContent(error)),
			),
			isError: true,
		};
	}
}
