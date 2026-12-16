import type {LanguageModel, StopCondition, ToolSet} from 'ai';
import {
	InvalidToolInputError,
	NoSuchToolError,
	stepCountIs,
	streamText,
	ToolCallRepairError,
} from 'ai';
import {MAX_TOOL_STEPS} from '@/constants';
import {getModelAcceptsImages} from '@/models/models-dev-client';

/**
 * Stop the SDK's step loop at an invalid tool call: one to a tool that does
 * not exist, or one whose arguments cannot be parsed (a typo, or a call cut
 * off at the output-token limit).
 *
 * Tools reach the SDK with `execute` stripped, so a valid call already ends
 * the step. An invalid one does not: the SDK answers it with an automatic
 * error result and runs another step, so a model stuck on a bad call looped
 * up to MAX_TOOL_STEPS times inside one chat() call. Those requests were
 * missing from the conversation loop's steps and usage, and its retry limits
 * (`nanocoder.retries.maxRepeatedToolCalls`) only applied after each hidden
 * batch. Ending the step hands the call back so the loop handles it.
 */
export const stopOnInvalidToolCall: StopCondition<ToolSet> = ({steps}) =>
	steps.at(-1)?.toolCalls.some(call => call?.invalid === true) ?? false;

import type {
	AIProviderConfig,
	AISDKCoreTool,
	LLMChatResponse,
	LLMFinishReason,
	Message,
	ModeOverrides,
	StreamCallbacks,
	ToolCall,
} from '@/types/index';
import {
	generateCorrelationId,
	getCorrelationId,
	getLogger,
	withNewCorrelationContext,
} from '@/utils/logging';
import {
	endMetrics,
	formatMemoryUsage,
	startMetrics,
} from '@/utils/logging/performance.js';
import {getSafeMemory} from '@/utils/logging/safe-process.js';
import {
	convertToModelMessages,
	type ToolImageDelivery,
	withCacheBreakpoints,
} from '../converters/message-converter.js';
import {convertAISDKToolCalls} from '../converters/tool-converter.js';
import {extractRootError} from '../error-handling/error-extractor.js';
import {parseAPIError} from '../error-handling/error-parser.js';
import {isImageSupportError} from '../error-handling/image-error-detector.js';
import {isStructuredOutputRejection} from '../error-handling/structured-output-error-detector.js';
import {isToolSupportError} from '../error-handling/tool-error-detector.js';
import {
	buildStructuredToolOutputSchema,
	createStructuredFinalAnswerStreamFilter,
	STRUCTURED_FINAL_ANSWER_GUIDANCE,
	unwrapStructuredFinalAnswer,
} from '../tools/structured-tool-output.js';
import {appendToolDefinitionsToPrompt} from '../tools/system-prompt-assembler.js';
import type {PrefixTracker} from './prefix-tracker.js';
import {rehydrateResponse, scrubOutgoing} from './privacy.js';
import {
	buildProviderOptions,
	forwardsRequestBodyExtras,
	isPromptCachingEnabled,
} from './provider-options.js';
import {createStreamYielder, StreamFramer} from './stream-frames.js';
import {
	createOnStepFinishHandler,
	createPrepareStepHandler,
} from './streaming-handler.js';

type SDKProviderOptions = Parameters<typeof streamText>[0]['providerOptions'];

/**
 * Provider/model pairs that rejected a request for carrying tool images this
 * session. models.dev only knows hosted models, so a local text-only model
 * (most Ollama / llama.cpp ids) gets images sent optimistically; once its
 * server refuses them, every later request in the session omits them instead
 * of failing on the same screenshot sitting in history.
 */
const imageRejectingModels = new Set<string>();

/**
 * Provider/model pairs that rejected native tool definitions this session.
 * Later requests go straight to the XML fallback instead of paying for the
 * same failed request every turn. Keyed like imageRejectingModels.
 */
const toolRejectingModels = new Set<string>();

/**
 * Provider/model pairs that rejected schema-constrained output this session.
 * Later JSON fallback requests omit `response_format` and use prompt-only
 * parsing, so a server without support pays for the rejection once.
 */
const structuredOutputRejectingModels = new Set<string>();

function providerModelKey(
	providerConfig: AIProviderConfig,
	currentModel: string,
): string {
	return `${providerConfig.name}\u0000${currentModel}`;
}

export interface ChatHandlerParams {
	model: LanguageModel;
	currentModel: string;
	providerConfig: AIProviderConfig;
	messages: Message[];
	tools: Record<string, AISDKCoreTool>;
	callbacks: StreamCallbacks;
	signal?: AbortSignal;
	maxRetries: number;
	skipTools?: boolean;
	modeOverrides?: ModeOverrides;
	privacySessionMapRef?: React.MutableRefObject<Record<string, string>>;
	privacyEnabled?: boolean;
	onPrivacyEvent?: (scrubbedDelta: number) => void;
	/** Compares each request with the previous one to log prompt-prefix breaks. */
	prefixTracker?: PrefixTracker;
}

/**
 * Main chat handler - orchestrates the entire chat flow
 */
export async function handleChat(
	params: ChatHandlerParams,
): Promise<LLMChatResponse> {
	const {
		model,
		currentModel,
		providerConfig,
		messages,
		tools,
		callbacks,
		signal,
		maxRetries,
		skipTools = false,
		modeOverrides,
		privacySessionMapRef,
		privacyEnabled,
		onPrivacyEvent,
		prefixTracker,
	} = params;
	const logger = getLogger();
	const errorContext = {
		providerName: providerConfig.name,
		baseUrl: providerConfig.config.baseURL,
		sdkProvider: providerConfig.sdkProvider,
	};
	// Check if already aborted before starting
	if (signal?.aborted) {
		logger.debug('Chat request already aborted');
		throw new Error('Operation was cancelled');
	}

	// Tools disabled by config (provider config, or tune's XML/JSON tool mode)
	// are handled upstream: the caller's system prompt already carries the
	// tool definitions as text. Tools disabled because the model rejected them
	// (now, or earlier this session) are not, so this handler adds the
	// definitions itself.
	const disabledByTune = modeOverrides?.nativeToolsDisabled === true;
	const disabledByConfig =
		disabledByTune ||
		providerConfig.disableTools ||
		(providerConfig.disableToolModels?.includes(currentModel) ?? false);
	const disabledByRejection =
		!disabledByConfig &&
		(skipTools ||
			toolRejectingModels.has(providerModelKey(providerConfig, currentModel)));
	const shouldDisableTools = disabledByConfig || disabledByRejection;
	const sendsNativeTools = !shouldDisableTools && Object.keys(tools).length > 0;
	const fallbackFormat = modeOverrides?.fallbackToolFormat ?? 'xml';

	// The JSON fallback can ask the server to constrain the reply to the
	// `{name, arguments}` envelope. Gated on the provider's opt-in, tune's JSON
	// mode, and a server that has not already rejected the parameter this
	// session. Without tools there is nothing to constrain.
	const structuredOutputSchema =
		disabledByTune &&
		fallbackFormat === 'json' &&
		providerConfig.structuredToolOutput === 'json_schema' &&
		forwardsRequestBodyExtras(providerConfig) &&
		!structuredOutputRejectingModels.has(
			providerModelKey(providerConfig, currentModel),
		)
			? buildStructuredToolOutputSchema(tools)
			: undefined;

	// Start performance tracking
	const metrics = startMetrics();
	const correlationId = getCorrelationId() || generateCorrelationId();

	if (shouldDisableTools) {
		logger.info('Tools disabled for request', {
			model: currentModel,
			reason: disabledByRejection
				? 'model rejected native tools'
				: disabledByTune
					? 'tune tool mode'
					: providerConfig.disableTools
						? 'provider configuration'
						: 'model configuration',
			correlationId,
		});
	}

	logger.info('Chat request starting', {
		model: currentModel,
		messageCount: messages.length,
		toolCount: shouldDisableTools ? 0 : Object.keys(tools).length,
		correlationId,
		provider: providerConfig.name,
	});

	// Accumulate reasoning text outside the try so the catch handler can
	// include it on the empty-response branch — the conversation loop's
	// reasoning-aware nudge depends on this for the GPT-5 case where the
	// SDK throws AI_NoOutputGeneratedError after a reasoning-only stream.
	let accumulatedReasoning = '';
	let accumulatedText = '';

	// Hoisted outside the try so the catch handler can inspect errors the SDK
	// reported via streamText's onError callback. A connectivity failure is
	// surfaced here AND then re-thrown by the SDK as AI_NoOutputGeneratedError
	// with no `cause`; without consulting this array the catch can't tell a
	// network failure apart from a genuine empty model turn.
	const streamingErrors: Error[] = [];
	// Set once the request is built: whether it carried tool images, so a
	// rejection can be retried once with them omitted.
	let sentToolImages = false;

	return await withNewCorrelationContext(async _context => {
		try {
			// Tools arrive with approval policy already resolved by ToolManager.
			// No approval mutation needed here — chat handler is a pure SDK caller.
			const aiTools = sendsNativeTools ? tools : undefined;

			// AI SDK v6 wants the system prompt via the top-level `system` option
			// rather than as a system-role entry in `messages` (it warns otherwise
			// to discourage prompt-injection-prone patterns). Extract it here.
			//
			// When native tools are disabled by config, the XML tool definitions
			// are already in the system prompt (added upstream in useChatHandler).
			// When the model rejected them, nothing upstream knows, so add them
			// here - otherwise the model is told to use XML tool calls it has no
			// definitions for.
			const systemContent = appendToolDefinitionsToPrompt(
				messages
					.filter(m => m.role === 'system')
					.map(m => m.content)
					.join('\n\n'),
				disabledByRejection,
				fallbackFormat,
				tools,
			);
			const nonSystemMessages = messages.filter(m => m.role !== 'system');

			// Scrub prompts if privacy scrubbing is enabled
			let finalSystemContent = systemContent;
			let finalNonSystemMessages = nonSystemMessages;
			if (privacyEnabled && privacySessionMapRef) {
				const scrubbed = await scrubOutgoing(
					systemContent,
					nonSystemMessages,
					privacySessionMapRef.current,
				);
				finalSystemContent = scrubbed.systemContent;
				finalNonSystemMessages = scrubbed.messages;
				if (scrubbed.newPlaceholders > 0 && onPrivacyEvent) {
					onPrivacyEvent(scrubbed.newPlaceholders);
				}
			}

			// The constrained decoder enforces the schema but does not show it
			// to the model, so tell it how to answer without a tool.
			if (structuredOutputSchema) {
				finalSystemContent += STRUCTURED_FINAL_ANSWER_GUIDANCE;
			}

			// Convert messages to AI SDK v5 ModelMessage format
			const promptCaching = isPromptCachingEnabled(providerConfig);
			// `*.chat` is the SDK's Chat Completions model: openai-compatible
			// providers and Copilot's non-GPT-5 route.
			const hasToolImages = finalNonSystemMessages.some(
				m => m.role === 'tool' && !!m.images?.length,
			);
			// Unknown models (null from models.dev) still get images: local
			// vision models are common and have no listing. A refusal is caught
			// below, retried without images and remembered for the session.
			const omitToolImages =
				hasToolImages &&
				(imageRejectingModels.has(
					providerModelKey(providerConfig, currentModel),
				) ||
					(await getModelAcceptsImages(currentModel)) === false);
			sentToolImages = hasToolImages && !omitToolImages;
			const toolImages: ToolImageDelivery = omitToolImages
				? 'omit'
				: typeof model !== 'string' && model.provider.endsWith('.chat')
					? 'user-message'
					: 'inline';
			const convertedMessages = convertToModelMessages(
				finalNonSystemMessages,
				toolImages,
			);
			const modelMessages = promptCaching
				? withCacheBreakpoints(convertedMessages, finalSystemContent)
				: convertedMessages;

			if (prefixTracker) {
				try {
					// Fingerprint the logical prompt (system + tools + converted
					// history), not `modelMessages`: the Anthropic cache breakpoints
					// move to the newest message by design, so including them would
					// report a break on every single turn.
					const divergence = await prefixTracker.record(
						finalSystemContent,
						aiTools,
						convertedMessages,
					);
					logger.debug('Prompt prefix stability', {
						...divergence,
						model: currentModel,
						correlationId,
						provider: providerConfig.name,
					});
				} catch (error) {
					// Diagnostics only: never let fingerprinting fail a request.
					logger.debug('Prompt prefix tracking failed', {
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}

			logger.debug('AI SDK request prepared', {
				messageCount: modelMessages.length,
				hasSystem: systemContent.length > 0,
				hasTools: !!aiTools,
				toolCount: aiTools ? Object.keys(aiTools).length : 0,
			});

			// These tools have `execute` stripped, so the SDK never auto-runs
			// them - it emits the tool call and stops, and our loop decides
			// approval/execution (see resolveToolApproval).
			// stopWhen controls when the tool loop stops (max MAX_TOOL_STEPS steps)

			// Provider-specific request extras (Codex Responses API fields,
			// OpenRouter provider routing / reasoning / transforms / fallback
			// models). buildProviderOptions returns undefined when nothing
			// applies, so the SDK call site doesn't see an empty object. It gets
			// the scrubbed prompt: Codex sends it as `instructions`.
			const providerOptions = buildProviderOptions(
				providerConfig,
				finalSystemContent,
				modeOverrides?.modelParameters,
				currentModel,
				structuredOutputSchema,
			);

			// Resolved out here, not inside the `modelParameters` spread below,
			// because that spread is skipped entirely when nothing has been tuned
			// — which is every headless and CI run, exactly the ones that need a
			// working ceiling. `/tune` wins when set; the provider entry is the
			// baseline.
			//
			// ModelParameters keeps the user-facing name `maxTokens`: it is
			// persisted in tune preferences, so renaming it would silently drop
			// what existing users have configured. The AI SDK name is applied at
			// this boundary instead.
			const resolvedMaxOutputTokens =
				modeOverrides?.modelParameters?.maxTokens ??
				providerConfig.maxOutputTokens;

			// Codex gets the system prompt as `instructions` (see
			// buildProviderOptions); a `system` here would put it in the
			// Responses input a second time.
			const sendsInstructions = providerConfig.sdkProvider === 'chatgpt-codex';

			const result = streamText({
				model,
				...(finalSystemContent && !promptCaching && !sendsInstructions
					? {system: finalSystemContent}
					: {}),
				...(promptCaching ? {allowSystemInMessages: true} : {}),
				messages: modelMessages,
				tools: aiTools,
				abortSignal: signal,
				maxRetries,
				stopWhen: [stepCountIs(MAX_TOOL_STEPS), stopOnInvalidToolCall],
				onStepFinish: createOnStepFinishHandler(callbacks),
				prepareStep: createPrepareStepHandler(),
				onError: ({error}) => {
					// Collect streaming errors so raw SSE events don't leak to stdout.
					// AI SDK delivers plain objects here for some providers (e.g.
					// OpenRouter stream errors), so String() would yield "[object Object]".
					let e: Error;
					if (error instanceof Error) {
						e = error;
					} else if (typeof error === 'string') {
						e = new Error(error);
					} else {
						try {
							e = new Error(JSON.stringify(error));
						} catch {
							e = new Error(String(error));
						}
					}
					streamingErrors.push(e);
					logger.warn('Streaming error received', {
						error: e.message,
						model: currentModel,
						correlationId,
						provider: providerConfig.name,
					});
				},
				headers: providerConfig.config.headers,
				// Cast to the SDK's narrower JSON-only type. The values built by
				// buildProviderOptions are all JSON-serialisable, but TypeScript
				// can't infer that through our looser internal shape.
				providerOptions: providerOptions as SDKProviderOptions,
				// The AI SDK calls this `maxOutputTokens`. It was previously sent
				// as `maxTokens`, the v4 name, which v5+ does not read — and
				// because object spreads bypass excess-property checking it was
				// dropped silently rather than failing to compile, so every run
				// fell back to whatever ceiling the provider inferred from the
				// model id. Keep the key spelled the way the installed SDK spells
				// it.
				...(resolvedMaxOutputTokens != null && {
					maxOutputTokens: resolvedMaxOutputTokens,
				}),
				// Model parameters from /tune — passed directly to AI SDK
				...(modeOverrides?.modelParameters && {
					temperature: modeOverrides.modelParameters.temperature,
					topP: modeOverrides.modelParameters.topP,
					topK: modeOverrides.modelParameters.topK,
					frequencyPenalty: modeOverrides.modelParameters.frequencyPenalty,
					presencePenalty: modeOverrides.modelParameters.presencePenalty,
					...(modeOverrides.modelParameters.stop && {
						stopSequences: modeOverrides.modelParameters.stop,
					}),
				}),
			});

			// Tokens reach the UI in frames rather than one render per token, and
			// the loop reading the stream is time-sliced, so neither rendering
			// nor a backlog of buffered chunks starves input and paints.
			let flushingOnAbort = false;
			// A `{"response": "..."}` reply is the schema's tool-free branch, not
			// text to show. Unwrap it as it streams so the raw JSON wrapper
			// never reaches the TUI or `--plain`; tool envelopes pass through.
			const answerStream = structuredOutputSchema
				? createStructuredFinalAnswerStreamFilter()
				: null;
			const frames = new StreamFramer({
				onText: text => {
					if (!signal?.aborted || flushingOnAbort) {
						const shown = answerStream ? answerStream.push(text) : text;
						if (shown) callbacks.onToken?.(shown);
					}
				},
				onReasoning: text => {
					if (!signal?.aborted || flushingOnAbort)
						callbacks.onReasoningToken?.(text);
				},
			});
			const flushOnAbort = () => {
				flushingOnAbort = true;
				try {
					frames.flush();
					const tail = answerStream?.flush();
					if (tail) callbacks.onToken?.(tail);
				} finally {
					flushingOnAbort = false;
				}
			};
			signal?.addEventListener('abort', flushOnAbort, {once: true});
			const yieldIfDue = createStreamYielder();

			try {
				for await (const chunk of result.fullStream) {
					if (signal?.aborted) break;
					switch (chunk.type) {
						// The delta type is the source of truth for routing (see
						// StreamFramer.push).
						case 'reasoning-delta':
							accumulatedReasoning += chunk.text;
							frames.push('reasoning', chunk.text);
							break;
						case 'text-delta':
							accumulatedText += chunk.text;
							frames.push('text', chunk.text);
							break;

						// Pure flush points: they end a batch so each part reaches the UI
						// as its own chunk, but they never decide where the next one goes.
						case 'reasoning-start':
						case 'text-start':
						case 'reasoning-end':
						case 'text-end':
							frames.flush();
							break;
					}
					await yieldIfDue();
				}
			} finally {
				signal?.removeEventListener('abort', flushOnAbort);
				if (signal?.aborted) {
					frames.discard();
				} else {
					// Preserve buffered output when a stream fails without being
					// cancelled, even if it never sent a matching end marker.
					frames.flush();
					const tail = answerStream?.flush();
					if (tail) callbacks.onToken?.(tail);
				}
			}

			// After streaming completes, collect final results.
			// `result.usage` is the FINAL step's usage (not `totalUsage`, which
			// sums across steps): with stopWhen=stepCountIs(MAX_TOOL_STEPS) a
			// single chat() call may span multiple steps, and the final step's
			// input+output tokens reflect the actual context window occupancy.
			const [
				fullText,
				resolvedToolCalls,
				resolvedSteps,
				reasoning,
				finishReason,
				usage,
			] = await Promise.all([
				result.text,
				result.toolCalls,
				result.steps,
				result.reasoningText,
				result.finishReason,
				result.usage,
			]);

			logger.debug('AI SDK response received', {
				responseLength: fullText.length,
				reasoningLength: reasoning?.length ?? 0,
				hasToolCalls: resolvedToolCalls.length > 0,
				toolCallCount: resolvedToolCalls.length,
				stepCount: resolvedSteps.length,
				finishReason,
			});

			if (finishReason === 'error' && streamingErrors.length > 0) {
				throw streamingErrors[streamingErrors.length - 1];
			}

			// Without execute functions on tools, the SDK doesn't auto-execute anything.
			// All tool calls are returned for us to handle (parallel execution, confirmation, etc.).
			const toolCalls: ToolCall[] =
				resolvedToolCalls.length > 0
					? convertAISDKToolCalls(resolvedToolCalls)
					: [];

			const content = fullText || accumulatedText;

			let finalContent = content;
			let finalReasoning = reasoning;
			let finalToolCalls = toolCalls;

			if (privacyEnabled && privacySessionMapRef) {
				const rehydrated = await rehydrateResponse(
					{
						content: finalContent,
						reasoning: finalReasoning,
						toolCalls: finalToolCalls,
					},
					privacySessionMapRef.current,
				);
				finalContent = rehydrated.content;
				finalReasoning = rehydrated.reasoning;
				finalToolCalls = rehydrated.toolCalls;
			}

			// A reply shaped as `{"response": "..."}` is the schema's
			// tool-free branch, not text the user should see.
			if (structuredOutputSchema) {
				finalContent = unwrapStructuredFinalAnswer(finalContent);
			}

			// Calculate performance metrics
			const finalMetrics = endMetrics(metrics);

			logger.info('Chat request completed successfully', {
				model: currentModel,
				duration: `${finalMetrics.duration.toFixed(2)}ms`,
				responseLength: content.length,
				reasoningLength: reasoning?.length ?? 0,
				toolCallsFound: toolCalls.length,
				memoryDelta: formatMemoryUsage(
					finalMetrics.memoryUsage || getSafeMemory(),
				),
				correlationId,
				provider: providerConfig.name,
			});

			callbacks.onFinish?.();

			return {
				choices: [
					{
						message: {
							role: 'assistant',
							content: finalContent,
							tool_calls:
								finalToolCalls.length > 0 ? finalToolCalls : undefined,
							reasoning: finalReasoning,
						},
					},
				],
				toolsDisabled: shouldDisableTools,
				// Carried out of the client, not just logged: a `length` finish with
				// no tool calls is a response truncated at the output-token limit,
				// and the conversation loop cannot tell that from a model that
				// finished talking unless it can see this.
				finishReason: finishReason as LLMFinishReason,
				usage: {
					inputTokens: usage.inputTokens,
					outputTokens: usage.outputTokens,
					totalTokens: usage.totalTokens,
					cacheReadTokens:
						usage.inputTokenDetails?.cacheReadTokens ?? usage.cachedInputTokens,
					cacheWriteTokens: usage.inputTokenDetails?.cacheWriteTokens,
				},
			};
		} catch (error) {
			// Calculate performance metrics even for errors
			const finalMetrics = endMetrics(metrics);

			// Check if this was a user-initiated cancellation
			if (error instanceof Error && error.name === 'AbortError') {
				logger.info('Chat request cancelled by user', {
					model: currentModel,
					duration: `${finalMetrics.duration.toFixed(2)}ms`,
					correlationId,
					provider: providerConfig.name,
				});
				throw new Error('Operation was cancelled');
			}

			// The model refused the tool screenshots. Checked before the tool
			// support retry because an image rejection can also read like a
			// generic 400. sentToolImages is false on the retry (the model is
			// now in the set), so this runs at most once per request.
			if (sentToolImages && isImageSupportError(error, streamingErrors)) {
				imageRejectingModels.add(
					providerModelKey(providerConfig, currentModel),
				);
				logger.warn('Model rejected image input, retrying without images', {
					model: currentModel,
					error: error instanceof Error ? error.message : error,
					correlationId,
					provider: providerConfig.name,
				});
				return await handleChat(params);
			}

			// The server refused the `response_format` we sent for the JSON
			// fallback. Retry once with the prompt-only path and remember it, so
			// later turns skip the parameter instead of failing again. Checked
			// before the tool-support retry because a response_format rejection
			// can read like a generic 400 with an invalid parameter.
			if (
				structuredOutputSchema &&
				isStructuredOutputRejection(error, streamingErrors)
			) {
				structuredOutputRejectingModels.add(
					providerModelKey(providerConfig, currentModel),
				);
				logger.warn(
					'Server rejected schema-constrained tool output, retrying with prompt-only JSON parsing',
					{
						model: currentModel,
						error: error instanceof Error ? error.message : error,
						correlationId,
						provider: providerConfig.name,
					},
				);
				return await handleChat(params);
			}

			// Check if error indicates tool support issue and we haven't retried.
			// Only a request that actually sent native tools can have been
			// rejected for them.
			if (sendsNativeTools && isToolSupportError(error, streamingErrors)) {
				toolRejectingModels.add(providerModelKey(providerConfig, currentModel));
				logger.warn('Tool support error detected, retrying without tools', {
					model: currentModel,
					error: error instanceof Error ? error.message : error,
					correlationId,
					provider: providerConfig.name,
				});

				// Retry without tools
				return await handleChat({
					...params,
					skipTools: true, // Mark that we're retrying
				});
			}

			// Handle tool-specific errors - NoSuchToolError
			if (error instanceof NoSuchToolError) {
				logger.error('Tool not found', {
					toolName: error.toolName,
					model: currentModel,
					correlationId,
					provider: providerConfig.name,
				});

				// Provide helpful error message with available tools
				const availableTools = Object.keys(tools).join(', ');
				const errorMessage = availableTools
					? `Tool "${error.toolName}" does not exist. Available tools: ${availableTools}`
					: `Tool "${error.toolName}" does not exist and no tools are currently loaded.`;

				throw new Error(errorMessage);
			}

			// Handle tool-specific errors - InvalidToolInputError
			if (error instanceof InvalidToolInputError) {
				logger.error('Invalid tool input', {
					toolName: error.toolName,
					model: currentModel,
					correlationId,
					provider: providerConfig.name,
					validationError: error.message,
				});

				// Provide clear validation error
				throw new Error(
					`Invalid arguments for tool "${error.toolName}": ${error.message}`,
				);
			}

			// Handle tool-specific errors - ToolCallRepairError
			if (error instanceof ToolCallRepairError) {
				logger.error('Tool call repair failed', {
					toolName: error.originalError.toolName,
					model: currentModel,
					correlationId,
					provider: providerConfig.name,
					repairError: error.message,
				});

				// Fall through to general error handling
				// Don't throw here - let the general handler provide context
			}

			// Log the error with performance metrics
			logger.error('Chat request failed', {
				model: currentModel,
				duration: `${finalMetrics.duration.toFixed(2)}ms`,
				error: error instanceof Error ? error.message : error,
				errorName: error instanceof Error ? error.name : 'Unknown',
				errorType: error?.constructor?.name || 'Unknown',
				errorProps:
					error instanceof Error
						? Object.fromEntries(
								Object.getOwnPropertyNames(error)
									.filter(k => k !== 'stack')
									// biome-ignore lint/suspicious/noExplicitAny: dynamic error shape
									.map(k => [k, (error as any)[k]]),
							)
						: undefined,
				correlationId,
				provider: providerConfig.name,
				memoryDelta: formatMemoryUsage(
					finalMetrics.memoryUsage || getSafeMemory(),
				),
			});

			// AI SDK wraps errors in NoOutputGeneratedError with no useful cause
			// Check if it's a cancellation without an underlying API error
			if (
				error instanceof Error &&
				(error.name === 'AI_NoOutputGeneratedError' ||
					error.message.includes('No output generated'))
			) {
				// Check if there's an underlying RetryError with the real cause
				const rootError = extractRootError(error);
				if (rootError === error) {
					// No underlying error - check if user actually cancelled
					if (signal?.aborted) {
						throw new Error('Operation was cancelled');
					}
					// The SDK frequently re-throws transport failures (no internet,
					// DNS/connection errors) as AI_NoOutputGeneratedError WITHOUT a
					// `cause`, so extractRootError can't recover them. But streamText's
					// onError callback already captured the real error here. Surface it
					// instead of returning an empty turn, otherwise the conversation
					// loop mistakes the network failure for context exhaustion and
					// prints a misleading "Context too large" auto-compact message.
					if (streamingErrors.length > 0) {
						const userMessage = parseAPIError(
							streamingErrors[streamingErrors.length - 1],
							errorContext,
						);
						throw new Error(userMessage);
					}
					// Model returned no output without an underlying API error.
					// Hand control back to the conversation loop with an empty
					// response so its empty-turn handling (capped recursion,
					// reasoning-aware nudge) takes over instead of throwing.
					logger.warn(
						'Model produced no output; returning streamed fallback response',
						{
							model: currentModel,
							correlationId,
							provider: providerConfig.name,
							responseLength: accumulatedText.length,
							reasoningLength: accumulatedReasoning.length,
						},
					);
					callbacks.onFinish?.();
					return {
						choices: [
							{
								message: {
									role: 'assistant',
									content: structuredOutputSchema
										? unwrapStructuredFinalAnswer(accumulatedText)
										: accumulatedText,
									reasoning: accumulatedReasoning || undefined,
								},
							},
						],
						toolsDisabled: shouldDisableTools,
					};
				}
				// There's a real error underneath, parse it
				const userMessage = parseAPIError(rootError, errorContext);
				throw new Error(userMessage);
			}

			// Parse any other error (including RetryError and APICallError)
			const userMessage = parseAPIError(error, errorContext);
			throw new Error(userMessage);
		}
	}, correlationId); // End of withNewCorrelationContext
}
