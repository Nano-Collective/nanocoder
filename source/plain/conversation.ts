import {NO_RESPONSE_MESSAGE, runTurnEngine} from '@/agent-loop/turn-engine';
import {
	createWalkthroughLifecycle,
	observeSuccessfulLifecycleTool,
	takeWalkthroughFallback,
} from '@/artifacts/walkthrough-lifecycle';
import {
	DEFAULT_HEADLESS_MAX_TURNS,
	getAppConfig,
	getRetryLimits,
} from '@/config/index';
import {isUntrustedContentEscalationEnabled} from '@/config/untrusted-content';
import {TOOL_APPROVAL_REQUIRED_KIND} from '@/constants';
import {
	getNestedAgentsMdSection,
	resetAgentsMdTracker,
} from '@/conversation/agents-md';
import {
	modeTurnContext,
	shouldIncludeAgentsMd,
} from '@/conversation/prompt-builder';
import {partitionUnknownToolCalls} from '@/hooks/chat-handler/utils/tool-filters';
import {processToolUse} from '@/message-handler';
import {createPlainStreamFilter} from '@/plain/stream-filter';
import {
	describeStructuredOutputFailure,
	schemaCorrectionMessage,
	validateStructuredOutput,
} from '@/plain/structured-output';
import {color, write, writeError, writeLine, writeStatus} from '@/plain/writer';
import {planTurnContext} from '@/plans/context';
import {
	formatVerificationSummary,
	recordToolOutcome,
	takeEvidenceRejection,
} from '@/services/completion-ledger';
import {
	buildTurnEndFeedback,
	runLifecycleHooks,
} from '@/services/lifecycle-hooks';
import {stripThinkTags} from '@/tool-calling/index';
import {
	type ExternalContentApproval,
	getFileMutationCheckpointWarning,
	resolveToolPermission,
	type ToolPermissionResult,
} from '@/tools/approval-policy';
import {fileMutationPaths} from '@/tools/file-ops/file-mutating-tools';
import {marksExternalContent} from '@/tools/runtime/external-content';
import type {JsonSchemaDocument} from '@/tools/runtime/schema-validate';
import {parseToolArguments} from '@/tools/runtime/tool-args-parser';
import type {ToolManager} from '@/tools/tool-manager';
import {getTuneToolMode, type TuneConfig} from '@/types/config';
import type {
	DevelopmentMode,
	LLMChatResponse,
	LLMClient,
	Message,
	ToolCall,
	ToolResult,
} from '@/types/core';
import {formatError} from '@/utils/error-formatter';
import {getRestrictedScope} from '@/utils/restricted-scope';

export interface ToolCallLog {
	name: string;
	arguments: Record<string, unknown>;
	result: string | null;
	error: string | null;
}

export interface RunPlainConversationOptions {
	client: LLMClient;
	toolManager: ToolManager;
	systemMessage: Message;
	initialMessages: Message[];
	developmentMode: DevelopmentMode;
	nonInteractiveAlwaysAllow: string[];
	abortSignal: AbortSignal;
	tune?: TuneConfig;
	model?: string;
	outputFormat?: 'text' | 'json';
	sessionId?: string;
	workingDirectory?: string;
	/**
	 * Validate the final content-only answer against this JSON Schema. Invalid
	 * answers are sent back to the model with their errors and retried within
	 * the `maxMalformedRetries` budget; a run that never validates ends as an
	 * `error` outcome instead of a success.
	 */
	jsonSchema?: JsonSchemaDocument;
	/** Optional progress hook for frontends that own their own output protocol. */
	onProgress?: (event: PlainConversationProgress) => void;
	/**
	 * Force a walkthrough after approved-plan work. Off by default: the plain
	 * shell's artifact directory is ephemeral, so a forced walkthrough there
	 * would cost a model turn and then be deleted unread.
	 */
	enforceWalkthrough?: boolean;
}

export type PlainConversationProgress =
	| {type: 'model'; step: number}
	| {type: 'tool'; name: string};

export interface PlainConversationUsage {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	cacheReadTokens?: number;
	cacheWriteTokens?: number;
}

// `steps` counts model round-trips, including retried turns. It is not
// `toolCalls.length`: one step can issue zero or several tool calls.
export type PlainConversationOutcome =
	| {
			kind: 'success';
			finalText: string;
			/** The validated document, when `jsonSchema` was supplied. */
			structured?: unknown;
			reasoning: string | null;
			toolCalls: ToolCallLog[];
			steps: number;
			usage?: PlainConversationUsage;
			messages?: Message[];
	  }
	| {
			kind: 'tool-approval-required';
			toolNames: string[];
			/**
			 * Whether `--mode auto-accept` would have run every blocked call
			 * without asking. Always false when the run is already in auto-accept.
			 */
			autoAcceptWouldRun: boolean;
			finalText: string;
			reasoning: string | null;
			toolCalls: ToolCallLog[];
			steps: number;
			usage?: PlainConversationUsage;
			messages?: Message[];
	  }
	| {
			kind: 'error';
			message: string;
			finalText: string;
			reasoning: string | null;
			toolCalls: ToolCallLog[];
			steps: number;
			usage?: PlainConversationUsage;
			messages?: Message[];
	  };

// What a run that stopped on a call needing approval reports, on top of the
// fields every outcome carries.
interface ApprovalRequired {
	toolNames: string[];
	autoAcceptWouldRun: boolean;
}

/**
 * Headless conversation loop. Streams assistant text to stdout, runs tools
 * via processToolUse, and runs the shared turn engine until the model produces a content-only
 * response or hits a tool that needs human approval (which exits early in
 * plain mode â€” there's no interactive prompt).
 *
 * The turn ceiling guards against a wedged model looping unbounded in an
 * unattended run. It defaults to DEFAULT_HEADLESS_MAX_TURNS and is overridable
 * via the NANOCODER_MAX_TURNS env var or `nanocoder.headless.maxTurns` config.
 *
 * Within that ceiling the `nanocoder.retries` limits also apply, mirroring the
 * interactive loop: consecutive identical tool calls, consecutive empty turns,
 * and malformed tool-call retries each hard-stop with a clear error once their
 * cap is hit (there is no user to ask in a plain run).
 */
export async function runPlainConversation(
	options: RunPlainConversationOptions,
): Promise<PlainConversationOutcome> {
	const {client, initialMessages, model} = options;

	// Initial messages may include a resumed session's history. Only the last
	// user message is the prompt submitted by this run.
	try {
		const {recordUserPrompt} = await import('@/stats/record');
		const provider = client.getProviderConfig().name;
		const modelName = model ?? client.getCurrentModel();
		if (initialMessages.some(msg => msg.role === 'user'))
			recordUserPrompt(provider, modelName);
	} catch {
		// Stats must never fail the plain loop.
	}

	try {
		return await runPlainConversationBody(options, initialMessages, model);
	} finally {
		// Debounced stats writes use an unref'd timer â€” flush before exit so
		// --plain / headless runs don't lose the ledger.
		try {
			const {finalizeStatsForExit} = await import('@/stats/record');
			await finalizeStatsForExit();
		} catch {
			// Stats must never fail the plain loop.
		}
	}
}

async function runPlainConversationBody(
	options: RunPlainConversationOptions,
	initialMessages: Message[],
	model: string | undefined,
): Promise<PlainConversationOutcome> {
	const {
		client,
		toolManager,
		systemMessage,
		developmentMode,
		nonInteractiveAlwaysAllow,
		abortSignal,
		tune,
		outputFormat = 'text',
		sessionId,
		workingDirectory = process.cwd(),
		jsonSchema,
		enforceWalkthrough = false,
	} = options;

	// A run limited to some paths is unattended work inside a larger job, so a
	// call it cannot approve is refused and the model carries on without it.
	const refuseUnapproved = getRestrictedScope() !== undefined;

	const isJson = outputFormat === 'json';
	// With a schema, stdout belongs to the validated document. Status lines
	// still go to stderr, but streamed tokens and reasoning must not.
	const streamToStdout = !isJson && jsonSchema === undefined;

	// Each plain run is its own conversation; don't carry nested rules found by
	// a previous run in the same process.
	resetAgentsMdTracker();

	let messages = initialMessages;
	const walkthroughLifecycle = createWalkthroughLifecycle(initialMessages);
	let accumulatedFinalText = '';
	let finalTextBeforeWalkthroughNudge: string | undefined;
	let accumulatedReasoning = '';
	const toolCallsLog: ToolCallLog[] = [];

	let hasReportedUsage = false;
	let accumulatedInputTokens = 0;
	let accumulatedOutputTokens = 0;
	let accumulatedTotalTokens = 0;
	let accumulatedCacheReadTokens = 0;
	let accumulatedCacheWriteTokens = 0;

	const getUsage = (): PlainConversationUsage | undefined => {
		if (!hasReportedUsage) return undefined;
		return {
			inputTokens: accumulatedInputTokens,
			outputTokens: accumulatedOutputTokens,
			totalTokens: accumulatedTotalTokens,
			...(accumulatedCacheReadTokens > 0
				? {cacheReadTokens: accumulatedCacheReadTokens}
				: {}),
			...(accumulatedCacheWriteTokens > 0
				? {cacheWriteTokens: accumulatedCacheWriteTokens}
				: {}),
		};
	};

	// The client always returns a `usage` object, but every field inside it is
	// optional â€” providers that report nothing leave all three undefined, and
	// OpenAI-compatible local servers commonly report input/output without a
	// total. Only count a turn as reporting usage when at least one field is a
	// finite number, so the block stays absent (rather than an all-zero block
	// indistinguishable from a genuine zero) for providers with no telemetry.
	const recordUsage = async (result: LLMChatResponse) => {
		const turnUsage = result?.usage;
		// NaN or Infinity is a broken report, not a count: treated as missing,
		// as the TUI, ACP and subagent loops do, so one bad field cannot turn
		// the whole run's totals into NaN.
		const finite = (value: number | undefined): number | null =>
			Number.isFinite(value) ? (value as number) : null;
		const inputTokens = finite(turnUsage?.inputTokens);
		const outputTokens = finite(turnUsage?.outputTokens);
		const totalTokens = finite(turnUsage?.totalTokens);
		const cacheReadTokens = finite(turnUsage?.cacheReadTokens);
		const cacheWriteTokens = finite(turnUsage?.cacheWriteTokens);

		if (
			inputTokens === null &&
			outputTokens === null &&
			totalTokens === null &&
			cacheReadTokens === null &&
			cacheWriteTokens === null
		) {
			return;
		}
		hasReportedUsage = true;
		accumulatedInputTokens += inputTokens ?? 0;
		accumulatedOutputTokens += outputTokens ?? 0;
		accumulatedCacheReadTokens += cacheReadTokens ?? 0;
		accumulatedCacheWriteTokens += cacheWriteTokens ?? 0;
		// Fall back to input+output so a missing total never reads as zero spend.
		const turnTotal = totalTokens ?? (inputTokens ?? 0) + (outputTokens ?? 0);
		accumulatedTotalTokens += turnTotal;
		// Lifetime /stats (headless / --plain paths) with estimated cost.
		try {
			const {recordApiCallForStats} = await import('@/stats/record');
			await recordApiCallForStats({
				provider: client.getProviderConfig().name,
				model: options.model ?? client.getCurrentModel(),
				inputTokens: inputTokens ?? undefined,
				outputTokens: outputTokens ?? undefined,
				totalTokens: turnTotal,
				cacheReadTokens: cacheReadTokens ?? undefined,
				cacheWriteTokens: cacheWriteTokens ?? undefined,
				baseURL: client.getProviderConfig().config.baseURL,
				pricingOverride:
					client.getProviderConfig().pricing?.[
						options.model ?? client.getCurrentModel()
					],
			});
		} catch {
			// Stats must never fail the plain loop.
		}
	};

	const maxTurns =
		getAppConfig().headless?.maxTurns ?? DEFAULT_HEADLESS_MAX_TURNS;

	// Agent-loop retry limits (`nanocoder.retries`): the same caps the
	// interactive loop applies. There is nobody to ask in a plain run, so
	// hitting any of them hard-stops with a clear error instead of pausing.
	const retryLimits = getRetryLimits();
	const {maxEmptyTurns, maxMalformedRetries, maxTruncatedTurns} = retryLimits;

	// Schema validation has its own streak, counted in model retries. It uses
	// the malformed-output budget: both are "the model ignored the requested
	// format" failures, and a separate cap would only add configuration.
	let schemaRetryCount = 0;
	let schemaFailure: string | undefined;
	let structuredValue: unknown;

	// Snapshot taken before each model call. Streamed text lands in the
	// accumulators as it arrives, before we know whether the turn is usable. A
	// turn rejected as malformed is discarded and retried, so it rolls back to
	// this. Otherwise the rejected tool-call blob stays glued to the front of
	// the finalText a later successful turn returns (visible to --json
	// consumers).
	let finalTextBeforeTurn = '';
	let reasoningBeforeTurn = '';
	let modelStep = 0;

	// The system-prompt override can name a file on disk; resolve the gate once
	// per run instead of on every request.
	const includeAgentsMd = shouldIncludeAgentsMd(
		tune,
		model,
		getAppConfig().systemPrompt,
	);

	// `turn-end` scope is one prompt: files from every tool round-trip count,
	// and the retry counter bounds how often a failing hook can reopen it.
	const turnFilesChanged = new Set<string>();
	let turnEndRetryCount = 0;
	// `onFinalAnswer` cannot return an error outcome, so a hook that exhausts
	// the cap records its message here for the result switch below.
	let turnEndGiveUpMessage: string | undefined;
	let offeredToolNames: string[] = [];

	const result = await runTurnEngine<ApprovalRequired>({
		client,
		signal: abortSignal,
		maxTurns,
		retryLimits,
		sessionId,
		policy: {
			// As in the TUI: a tool-capable model that falls back to tool calls
			// written as text gets them run, or retried when malformed.
			textToolCalls: 'whenever-no-native',
			// Reasoning streamed as plain text is not part of the answer.
			stripThinkTags: true,
		},
		adapter: {
			history: {
				get: () => messages,
				set: next => {
					messages = next;
				},
			},
			getSystemMessage: () => systemMessage,
			getTurnContextSections: () => {
				if (!includeAgentsMd) return [];
				const section = getNestedAgentsMdSection();
				return section ? [section] : [];
			},
			prepareTurn: () => {
				const availableNames = toolManager.getAvailableToolNames(
					tune,
					developmentMode,
					undefined,
					model,
				);
				offeredToolNames = availableNames;
				return {
					tools: toolManager.getFilteredTools(availableNames),
					availableNames,
					modeOverrides: {
						nonInteractiveMode: true,
						nonInteractiveAlwaysAllow,
						nativeToolsDisabled: getTuneToolMode(tune) !== 'native',
						modelParameters: tune?.enabled ? tune.modelParameters : undefined,
					},
				};
			},
			beginModelCall: () => {
				modelStep += 1;
				options.onProgress?.({type: 'model', step: modelStep});
				let streamedReasoning = '';
				let reasoningPrinted = false;
				let contentStarted = false;
				const visible = createPlainStreamFilter(offeredToolNames);
				const printContent = (text: string) => {
					if (!streamToStdout || text === '') return;
					if (reasoningPrinted && !contentStarted) {
						writeLine();
					}
					contentStarted = true;
					write(text);
				};
				finalTextBeforeTurn = accumulatedFinalText;
				reasoningBeforeTurn = accumulatedReasoning;
				return {
					callbacks: {
						onReasoningToken: (token: string) => {
							streamedReasoning += token;
							accumulatedReasoning += token;
							if (streamToStdout) {
								if (!reasoningPrinted) {
									reasoningPrinted = true;
									write(color('gray', '> '));
								}
								write(color('gray', token));
							}
						},
						onToken: (token: string) => {
							accumulatedFinalText += token;
							printContent(visible.push(token));
						},
					},
					reasoning: () => streamedReasoning || undefined,
					end: () => {
						printContent(visible.flush());
						// Per turn, so an unclosed tag cannot swallow a later answer.
						accumulatedFinalText =
							finalTextBeforeTurn +
							stripThinkTags(
								accumulatedFinalText.slice(finalTextBeforeTurn.length),
							);
						if (streamToStdout && (reasoningPrinted || contentStarted)) {
							writeLine();
						}
					},
				};
			},
			onModelResponse: recordUsage,
			partitionToolCalls: (toolCalls, prepared) =>
				partitionUnknownToolCalls(
					toolCalls,
					toolManager,
					prepared.availableNames,
				),
			onRejectedToolCalls: ({rejectedToolCalls, errorResults}) => {
				// errorResults is paired 1:1 with rejectedToolCalls, in order.
				for (const [index, toolCall] of rejectedToolCalls.entries()) {
					toolCallsLog.push({
						name: toolCall.function.name,
						arguments: toolCall.function.arguments || {},
						result: null,
						error: errorResults[index].content,
					});
				}
			},
			compactOptions: () => ({
				onNotify: isJson
					? undefined
					: message => writeStatus(message.split('\n')[0] ?? message),
			}),
			// A plain run cannot change mode, but compaction still strips the
			// block the prompt put there, so it is restated here too (#1574).
			postCompactionContext: async () => [
				modeTurnContext(
					developmentMode,
					tune,
					toolManager.getAvailableToolNames(
						tune,
						developmentMode,
						undefined,
						model,
					),
					model,
				),
				await planTurnContext(),
			],
			onMalformedRetry: ({error, attempt}) => {
				accumulatedFinalText = finalTextBeforeTurn;
				accumulatedReasoning = reasoningBeforeTurn;
				if (!isJson) {
					writeError(
						`Malformed tool call: ${error}, asking the model to retry (${attempt}/${maxMalformedRetries}).`,
					);
				}
			},
			onEmptyRetry: attempt => {
				if (!isJson) {
					// Count attempts, not nudges, so the denominator matches the
					// "no output after N attempts" stop message.
					writeStatus(
						`empty response â€” retry ${attempt}/${maxEmptyTurns + 1}`,
					);
				}
			},
			onTruncatedRetry: attempt => {
				if (!isJson) {
					writeStatus(
						`response truncated at the output limit â€” continuing ${attempt}/${maxTruncatedTurns}`,
					);
				}
			},
			onTruncatedGiveUp: message => {
				if (!isJson) {
					writeStatus(message);
				}
			},
			onFinalAnswer: async ({content, finalTurn, prepared}) => {
				// Only nudge when the walkthrough will actually outlive the run.
				// `nanocoder --plain` deletes its ephemeral artifact directory on
				// exit and reports nothing about the walkthrough, so forcing one
				// there buys an extra model round trip for a file nobody reads.
				const walkthroughFallback =
					finalTurn || !enforceWalkthrough
						? null
						: takeWalkthroughFallback(
								walkthroughLifecycle,
								prepared.availableNames.includes('write_walkthrough'),
							);
				if (walkthroughFallback) {
					finalTextBeforeWalkthroughNudge ??= accumulatedFinalText;
					return {kind: 'continue', messages: [walkthroughFallback]};
				}

				// With `nanocoder.verify.required` set, a run that edited files
				// cannot end until the required commands have exited 0 since the
				// last edit.
				const evidenceRejection = finalTurn
					? null
					: takeEvidenceRejection(walkthroughLifecycle.ledger);
				if (evidenceRejection) {
					if (!isJson) {
						writeStatus(
							'edits are not verified yet - asking for the required checks',
						);
					}
					finalTextBeforeWalkthroughNudge ??= accumulatedFinalText;
					return {kind: 'continue', messages: [evidenceRejection]};
				}
				if (jsonSchema) {
					const validation = await validateStructuredOutput(
						content,
						jsonSchema,
					);
					if (validation.ok) {
						structuredValue = validation.value;
					} else {
						const problem = describeStructuredOutputFailure(validation);
						// The last allowed turn has no room for another model call;
						// give up with the validation errors instead of letting the
						// engine replace them with a generic max-turns message.
						if (finalTurn || schemaRetryCount >= maxMalformedRetries) {
							schemaFailure = `Final answer did not validate against the JSON Schema after ${schemaRetryCount + 1} attempt${schemaRetryCount === 0 ? '' : 's'}: ${problem}`;
							return {kind: 'finish'};
						}

						// A rejected answer is not part of the result returned to the
						// caller. The engine keeps it in model history for correction;
						// the plain outcome's accumulated text must roll back like the
						// malformed-tool retry path does.
						accumulatedFinalText = finalTextBeforeTurn;
						accumulatedReasoning = reasoningBeforeTurn;
						schemaRetryCount += 1;
						if (!isJson) {
							writeError(
								`JSON schema validation failed: ${problem}, asking the model to retry (${schemaRetryCount}/${maxMalformedRetries}).`,
							);
						}
						return {
							kind: 'continue',
							messages: [
								{role: 'user', content: schemaCorrectionMessage(problem)},
							],
						};
					}
				}

				// Only fire once the prompt is genuinely over: the nudge/schema
				// branches above return `continue` and will reach onFinalAnswer
				// again. Schema validation (when present) has already passed.
				const turnEnd = await runLifecycleHooks(
					'turn-end',
					{
						messageCount: messages.length,
						filesChanged: [...turnFilesChanged],
					},
					abortSignal,
				);
				if (abortSignal.aborted) return {kind: 'finish'};
				if (turnEnd.output && !isJson) {
					writeStatus(turnEnd.output);
				}
				if (turnEnd.failures.length === 0) return {kind: 'finish'};
				if (!isJson) {
					for (const failure of turnEnd.failures) {
						writeError(
							`turn-end hook exited ${failure.exitCode}${failure.output ? `:\n${failure.output}` : '.'}`,
						);
					}
				}
				// The last allowed turn has no room for another model call; report
				// the hook failure instead of continuing into a generic max-turns
				// error.
				if (finalTurn || turnEndRetryCount >= maxMalformedRetries) {
					turnEndGiveUpMessage = `The turn-end hook failed ${turnEndRetryCount + 1} time${turnEndRetryCount === 0 ? '' : 's'} in a row and the model could not resolve it â€” stopping (nanocoder.retries.maxMalformedRetries = ${maxMalformedRetries}).`;
					return {kind: 'finish'};
				}
				turnEndRetryCount++;
				return {
					kind: 'continue',
					messages: [
						{
							role: 'user',
							content: `A turn-end hook reported a problem after your last message. Address it, then give your final answer.\n\n${buildTurnEndFeedback(
								turnEnd.failures,
							)}`,
						},
					],
					resetRetryGuards: true,
				};
			},
			executeTools: async (toolCalls, context) => {
				const externalContent: ExternalContentApproval = {
					inContext: context.externalContent.inContext,
					escalate: isUntrustedContentEscalationEnabled(),
				};
				const toolsNeedingApproval: ToolCall[] = [];
				const deniedToolResults = new Map<string, ToolResult>();
				for (const toolCall of toolCalls) {
					// Approval (including the yolo bypass and command permissions)
					// is resolved centrally.
					const permission = await evaluateToolPermission(
						toolCall,
						toolManager,
						nonInteractiveAlwaysAllow,
						developmentMode,
						externalContent,
					);
					if (permission.decision === 'deny') {
						deniedToolResults.set(
							toolCall.id,
							deniedToolResult(toolCall, permission),
						);
					} else if (permission.decision === 'ask') {
						if (!isJson && developmentMode === 'architect') {
							const warning = getFileMutationCheckpointWarning(
								toolCall.function.name,
								toolCall.function.arguments,
							);
							if (warning) writeError(warning);
						}
						toolsNeedingApproval.push(toolCall);
					}
				}

				// Plain mode has no interactive prompt, so a call that needs
				// approval ends the run before anything executes.
				if (toolsNeedingApproval.length > 0 && !refuseUnapproved) {
					return {
						kind: 'stop',
						payload: {
							toolNames: toolsNeedingApproval.map(tc => tc.function.name),
							autoAcceptWouldRun: await evaluateAutoAcceptWouldRun(
								toolsNeedingApproval,
								toolManager,
								nonInteractiveAlwaysAllow,
								developmentMode,
								externalContent,
							),
						},
					};
				}

				const toolResults: ToolResult[] = [];
				let executedCalls = 0;
				const refuse = (toolCall: ToolCall) => {
					const content = `âœ— ${toolCall.function.name} needs approval, which this run cannot give. Finish the task without it.`;
					toolResults.push({
						tool_call_id: toolCall.id,
						role: 'tool',
						name: toolCall.function.name,
						content,
						isError: true,
					});
					toolCallsLog.push({
						name: toolCall.function.name,
						arguments: toolCall.function.arguments || {},
						result: null,
						error: content,
					});
				};
				for (const toolCall of toolCalls) {
					// A denied call is a refusal, not a reason to stop: its error
					// goes back to the model alongside the results of any allowed
					// calls, so it can pick another command. Every tool call still
					// gets exactly one result.
					let denied = deniedToolResults.get(toolCall.id);
					// Approval can depend on the disk (a file_op move onto an
					// existing destination), so a call that ran earlier in this
					// batch can change it; re-check before running the rest. The
					// re-check goes through the same resolver so a deny rule still
					// applies to the later calls in a batch.
					// An earlier call in this batch can also have brought outside
					// text in, which the batch-start mark does not know about.
					const batchExternalContent = {
						...externalContent,
						inContext:
							externalContent.inContext ||
							toolResults.some(result =>
								marksExternalContent(result.externalSource),
							),
					};
					if (!denied && executedCalls > 0) {
						const permission = await evaluateToolPermission(
							toolCall,
							toolManager,
							nonInteractiveAlwaysAllow,
							developmentMode,
							batchExternalContent,
						);
						if (permission.decision === 'deny') {
							denied = deniedToolResult(toolCall, permission);
						} else if (permission.decision === 'ask') {
							if (refuseUnapproved) {
								refuse(toolCall);
								continue;
							}
							return {
								kind: 'stop',
								payload: {
									toolNames: [toolCall.function.name],
									autoAcceptWouldRun: await evaluateAutoAcceptWouldRun(
										[toolCall],
										toolManager,
										nonInteractiveAlwaysAllow,
										developmentMode,
										batchExternalContent,
									),
								},
								results: toolResults,
							};
						}
					}
					if (!denied && toolsNeedingApproval.includes(toolCall)) {
						refuse(toolCall);
						continue;
					}
					if (denied) {
						toolResults.push(denied);
						toolCallsLog.push({
							name: toolCall.function.name,
							arguments: toolCall.function.arguments || {},
							result: null,
							error: String(denied.content),
						});
						if (!isJson) {
							writeError(String(denied.content));
						}
						continue;
					}
					executedCalls++;
					options.onProgress?.({
						type: 'tool',
						name: toolCall.function.name,
					});
					if (!isJson) {
						writeStatus(`tool: ${toolCall.function.name}`);
					}

					const toolResult = await processToolUse(toolCall, {
						abortSignal,
						sessionId,
						workingDirectory,
						externalContentTouched: context.externalContent.inContext,
					});
					toolResults.push(toolResult);
					recordToolOutcome(walkthroughLifecycle.ledger, toolCall, toolResult);
					if (!toolResult.isError) {
						observeSuccessfulLifecycleTool(walkthroughLifecycle, toolCall);
						for (const path of fileMutationPaths(
							toolCall.function.name,
							parseToolArguments<Record<string, unknown>>(
								toolCall.function.arguments,
							),
						)) {
							turnFilesChanged.add(path);
						}
					}

					const contentStr = toolResult.content
						? typeof toolResult.content === 'string'
							? toolResult.content
							: JSON.stringify(toolResult.content)
						: null;

					// processToolUse signals failure via `isError`, not a separate
					// `.error` field â€” the failure message itself still lives in
					// `content` (it has to, since that's what gets sent back to the
					// model as the tool message). `isError` just tells us how to
					// bucket it for the JSON telemetry report.
					toolCallsLog.push({
						name: toolCall.function.name,
						arguments: toolCall.function.arguments || {},
						result: toolResult.isError ? null : contentStr,
						error: toolResult.isError ? contentStr : null,
					});
				}
				return {kind: 'continue', results: toolResults};
			},
		},
	});

	// The report fields every outcome carries.
	const snapshot = () => ({
		messages,
		finalText: accumulatedFinalText,
		reasoning: accumulatedReasoning || null,
		toolCalls: toolCallsLog,
		steps: result.modelCalls,
		usage: getUsage(),
	});

	// No writeError for `error` outcomes: the caller prints every one's
	// message once (source/plain/shell.ts), and --json reports it instead.
	const error = (message: string): PlainConversationOutcome => ({
		kind: 'error',
		message,
		...snapshot(),
	});

	switch (result.kind) {
		case 'completed': {
			// The schema loop records the failure and finishes the engine, so
			// the run still reports its tool calls and step count as an error.
			if (schemaFailure) {
				return error(schemaFailure);
			}
			// A failing turn-end hook that used up the continuation cap ends the
			// run with an error rather than a successful answer.
			if (turnEndGiveUpMessage) return error(turnEndGiveUpMessage);
			const verification = formatVerificationSummary(
				walkthroughLifecycle.ledger,
			);
			if (verification) {
				if (!isJson && !jsonSchema) {
					// The answer was already streamed to stdout; the proof
					// follows it.
					writeLine();
					writeLine(verification);
				} else if (!isJson) {
					// With a schema, stdout is the JSON document alone; keep
					// the proof visible on stderr instead.
					writeStatus(verification);
				}
			}

			const answer = finalTextBeforeWalkthroughNudge ?? accumulatedFinalText;
			const finalText =
				jsonSchema && structuredValue !== undefined
					? JSON.stringify(structuredValue, null, 2)
					: verification
						? `${answer}\n\n${verification}`
						: answer;
			return {
				kind: 'success',
				...snapshot(),
				finalText,
				...(structuredValue !== undefined ? {structured: structuredValue} : {}),
			};
		}
		case 'adapter-stop':
			return {
				kind: TOOL_APPROVAL_REQUIRED_KIND,
				...result.payload,
				...snapshot(),
			};
		case 'aborted':
			return error('Aborted');
		case 'model-error':
			// An HTTP error or dropped connection. Returned as an outcome so the
			// caller still prints its report (with the tool calls that already
			// ran) and exits through graceful shutdown.
			return error(formatError(result.error));
		case 'no-response':
		case 'no-system-message':
			return error(NO_RESPONSE_MESSAGE);
		case 'guard-stop':
			return error(result.message);
		case 'max-turns':
			// Defensive: the final turn forces a tool-free answer, so the engine
			// normally finishes inside the loop. Reaching here means even that
			// produced no usable result.
			return error(
				`Conversation exceeded ${result.maxTurns} turns without a final answer`,
			);
	}
}

function deniedToolResult(
	toolCall: ToolCall,
	permission: ToolPermissionResult,
): ToolResult {
	return {
		tool_call_id: toolCall.id,
		role: 'tool',
		name: toolCall.function.name,
		content: `Error: ${permission.reason ?? 'Denied by nanocoder.permissions.'}`,
		isError: true,
	};
}

async function evaluateToolPermission(
	toolCall: ToolCall,
	toolManager: ToolManager,
	nonInteractiveAlwaysAllow: string[],
	mode: DevelopmentMode,
	externalContent?: ExternalContentApproval,
): Promise<ToolPermissionResult> {
	const toolEntry = toolManager.getToolEntry(toolCall.function.name);
	return resolveToolPermission(
		toolCall.function.name,
		toolEntry,
		toolCall.function.arguments,
		{
			mode,
			alwaysAllow: nonInteractiveAlwaysAllow,
			permissions: getAppConfig().permissions,
			externalContent,
		},
	);
}

// Decided per call rather than per tool name because auto-accept still asks
// for some calls of tools it otherwise waives (a file_op delete, for one), so
// the name alone can't say whether suggesting it would change the result.
async function evaluateAutoAcceptWouldRun(
	blockedToolCalls: ToolCall[],
	toolManager: ToolManager,
	nonInteractiveAlwaysAllow: string[],
	mode: DevelopmentMode,
	externalContent?: ExternalContentApproval,
): Promise<boolean> {
	if (mode === 'auto-accept') return false;
	for (const toolCall of blockedToolCalls) {
		const permission = await evaluateToolPermission(
			toolCall,
			toolManager,
			nonInteractiveAlwaysAllow,
			'auto-accept',
			externalContent,
		);
		if (permission.decision !== 'allow') return false;
	}
	return true;
}
