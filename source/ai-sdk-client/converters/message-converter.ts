import type {
	AssistantContent,
	ImagePart,
	ModelMessage,
	TextPart,
	ToolCallPart,
	UserContent,
} from 'ai';
import {filterModelFacing} from '@/conversation/message-visibility';
import {createCancellationResults} from '@/tools/runtime/tool-cancellation';
import {truncateToolResult} from '@/tools/runtime/truncate-tool-result';
import type {ImageAttachment, Message, ToolCall} from '@/types/index';
import {getLogger} from '@/utils/logging';
import type {TestableMessage} from '../types.js';

function assistantContentHasPayload(
	content: TestableMessage['content'],
): boolean {
	if (typeof content === 'string') {
		return content.trim().length > 0;
	}
	if (!Array.isArray(content)) {
		return false;
	}
	// convertToModelMessages always emits assistant content as an array, and
	// fills a fully empty turn with `{type: 'text', text: ''}`. A non-empty
	// array is therefore not enough: empty or whitespace-only text parts are
	// still rejected by providers, while tool-call / reasoning / file parts
	// are real payload.
	return content.some(part => {
		if (!part || typeof part !== 'object') {
			return true;
		}
		const typed = part as {type?: unknown; text?: unknown};
		if (typed.type === 'text') {
			return typeof typed.text === 'string' && typed.text.trim().length > 0;
		}
		return true;
	});
}

/**
 * Checks if an assistant message is empty (no content and no tool calls).
 * Empty assistant messages cause API errors:
 * "400 Bad Request: Assistant message must have either content or tool_calls, but not none."
 *
 * Exported for testing purposes.
 */
export function isEmptyAssistantMessage(message: TestableMessage): boolean {
	if (message.role !== 'assistant') {
		return false;
	}
	const hasContent = assistantContentHasPayload(message.content);
	// Tool calls are in a separate property for AI SDK messages
	const hasToolCalls =
		'toolCalls' in message &&
		Array.isArray(message.toolCalls) &&
		message.toolCalls.length > 0;
	return !hasContent && !hasToolCalls;
}

/**
 * Drop tool-result messages whose tool_call_id matches no tool_call in a
 * preceding assistant message. Orphaned tool results arise when history
 * compaction summarises an assistant(tool_calls) turn but keeps its tool
 * results verbatim; OpenAI-compatible providers reject the dangling result
 * (or return an empty completion). This is a defensive net for any path that
 * can orphan a result — the primary fix lives in the compaction slicer.
 *
 * Exported for testing.
 */
export function dropOrphanedToolResults(messages: Message[]): Message[] {
	const openToolCallIds = new Set<string>();
	const result: Message[] = [];
	for (const msg of messages) {
		if (msg.role === 'tool') {
			if (msg.tool_call_id && openToolCallIds.has(msg.tool_call_id)) {
				result.push(msg);
				openToolCallIds.delete(msg.tool_call_id);
			}
			continue;
		}
		if (msg.role === 'assistant' && msg.tool_calls) {
			for (const toolCall of msg.tool_calls) {
				if (toolCall.id) openToolCallIds.add(toolCall.id);
			}
		}
		result.push(msg);
	}
	return result;
}

/**
 * Pair assistant `tool_calls` that have no matching tool result with a
 * cancellation result. Sessions quit while a confirmation prompt is open can
 * end with unanswered calls; providers reject the next request until each call
 * has a result. Exported for testing and for resume/save repair.
 */
export function pairUnansweredToolCalls(messages: Message[]): Message[] {
	const result: Message[] = [];
	let pending: ToolCall[] = [];
	const answered = new Set<string>();

	const flushPending = () => {
		const unanswered = pending.filter(
			toolCall => toolCall.id && !answered.has(toolCall.id),
		);
		if (unanswered.length > 0) {
			for (const toolResult of createCancellationResults(unanswered)) {
				result.push({
					role: 'tool',
					content: toolResult.content,
					tool_call_id: toolResult.tool_call_id,
					name: toolResult.name,
				});
			}
		}
		pending = [];
		answered.clear();
	};

	for (const message of messages) {
		if (message.role === 'assistant' && message.tool_calls?.length) {
			flushPending();
			result.push(message);
			pending = message.tool_calls;
			continue;
		}
		if (message.role === 'tool' && pending.length > 0) {
			result.push(message);
			if (message.tool_call_id) {
				answered.add(message.tool_call_id);
			}
			continue;
		}
		flushPending();
		result.push(message);
	}
	flushPending();
	return result;
}

const CACHE_BREAKPOINT = Object.freeze({
	anthropic: Object.freeze({cacheControl: Object.freeze({type: 'ephemeral'})}),
});

// Heuristic stand-in for Anthropic's token-based minimum cacheable prompt
// length (1024 tokens on Sonnet/Opus, 2048 on Haiku): ~4 chars a token, so
// 4096 chars clears the Sonnet/Opus bar. Below the real minimum Anthropic
// ignores the breakpoint rather than erroring, so a Haiku prompt between the
// two thresholds is marked but simply not cached. Note the count below covers
// system + messages but not tool schemas, which sit inside the prefix the
// system breakpoint caches — so this errs conservative on tool-heavy turns.
const MIN_CACHEABLE_CHARS = 4096;

function messageChars(message: ModelMessage): number {
	if (typeof message.content === 'string') {
		return message.content.length;
	}
	if (!Array.isArray(message.content)) {
		return 0;
	}
	return message.content.reduce((sum, part) => {
		if (part.type === 'text') {
			return sum + part.text.length;
		}
		return sum + JSON.stringify(part).length;
	}, 0);
}

function markCacheBreakpoint(message: ModelMessage): ModelMessage {
	// Merge rather than assign: nothing sets per-message providerOptions today,
	// but clobbering them would silently drop whatever does next.
	return {
		...message,
		providerOptions: {...message.providerOptions, ...CACHE_BREAKPOINT},
	} as ModelMessage;
}

export function withCacheBreakpoints(
	messages: ModelMessage[],
	systemContent: string,
): ModelMessage[] {
	const system: ModelMessage[] = systemContent
		? [{role: 'system', content: systemContent}]
		: [];
	const totalChars =
		systemContent.length +
		messages.reduce((sum, message) => sum + messageChars(message), 0);
	if (totalChars < MIN_CACHEABLE_CHARS) {
		return [...system, ...messages];
	}
	const marked = system.map(markCacheBreakpoint);
	const lastIndex = messages.length - 1;
	messages.forEach((message, index) => {
		marked.push(index === lastIndex ? markCacheBreakpoint(message) : message);
	});
	return marked;
}

/**
 * Where tool-result images go.
 * - inline: inside the tool result (Anthropic, Google, OpenAI Responses).
 * - user-message: Chat Completions only allows text in a tool message, and
 *   the SDK would stringify the base64 into it. Send the images in a user
 *   message after the run of tool results instead.
 * - omit: the model takes no image input.
 */
export type ToolImageDelivery = 'inline' | 'user-message' | 'omit';

function placeToolImages(
	messages: Message[],
	delivery: ToolImageDelivery,
): Message[] {
	if (delivery === 'inline') {
		return messages;
	}
	const placed: Message[] = [];
	let pending: ImageAttachment[] = [];
	messages.forEach((msg, index) => {
		if (msg.role === 'tool' && msg.images && msg.images.length > 0) {
			const {images, externalFrameClose, ...text} = msg;
			const close = externalFrameClose ? `\n${externalFrameClose}` : '';
			if (delivery === 'omit') {
				placed.push({
					...text,
					content: `${text.content}\n[Image not sent: this model does not accept image input.]${close}`,
				});
			} else {
				placed.push({...text, content: `${text.content}${close}`});
				pending.push(...images);
			}
		} else {
			placed.push(msg);
		}
		// Every tool result has to follow its assistant turn directly, so the
		// image message waits until the run of tool results ends.
		if (pending.length > 0 && messages[index + 1]?.role !== 'tool') {
			placed.push({
				role: 'user',
				content: 'Images from the tool results above.',
				images: pending,
			});
			pending = [];
		}
	});
	return placed;
}

/**
 * Convert our Message format to AI SDK v6 ModelMessage format
 *
 * Tool messages: Converted to AI SDK tool-result format with proper structure.
 * Display-only messages are filtered first (harness chrome the model must not
 * see as its own output), then orphaned tool results are dropped (see
 * dropOrphanedToolResults).
 *
 * Order matters: filtering first means pairing is computed over exactly the
 * set the provider receives. The corollary is that a display-only message
 * carrying tool_calls would take its answering tool results down with it —
 * that combination is a bug, so warn loudly rather than fail silently.
 */
export function convertToModelMessages(
	messages: Message[],
	toolImages: ToolImageDelivery = 'inline',
): ModelMessage[] {
	const modelFacing = filterModelFacing(messages);
	if (modelFacing.length !== messages.length) {
		for (const msg of messages) {
			if (msg.displayOnly && msg.tool_calls && msg.tool_calls.length > 0) {
				getLogger().warn(
					'Display-only message carries tool_calls; its tool results will be dropped from the payload',
					{
						role: msg.role,
						toolCallIds: msg.tool_calls.map(tc => tc.id),
					},
				);
			}
		}
	}
	const paired = placeToolImages(
		dropOrphanedToolResults(pairUnansweredToolCalls(modelFacing)),
		toolImages,
	);
	return paired.map((msg): ModelMessage => {
		if (msg.role === 'tool') {
			// Convert to AI SDK tool-result format.
			// output is text, json, or content. content is the SDK's multimodal
			// tool result: text parts plus image-data. Anthropic, Google, and
			// OpenAI Responses each map image-data onto their own image block.
			if (msg.images && msg.images.length > 0) {
				return {
					role: 'tool',
					content: [
						{
							type: 'tool-result',
							toolCallId: msg.tool_call_id || '',
							toolName: msg.name || '',
							output: {
								type: 'content',
								value: [
									{type: 'text', text: truncateToolResult(msg.content)},
									...msg.images.map(image => ({
										type: 'image-data' as const,
										data: image.data,
										mediaType: image.mediaType,
									})),
									...(msg.externalFrameClose
										? [{type: 'text' as const, text: msg.externalFrameClose}]
										: []),
								],
							},
						},
					],
				};
			}
			let output;
			if (msg.structuredContent === undefined) {
				output = {
					type: 'text',
					value: truncateToolResult(msg.content),
				} as const;
			} else {
				const serializedStructuredContent = JSON.stringify(
					msg.structuredContent,
				);
				const boundedStructuredContent = truncateToolResult(
					serializedStructuredContent,
				);
				output =
					boundedStructuredContent === serializedStructuredContent
						? ({type: 'json', value: msg.structuredContent} as const)
						: ({type: 'text', value: boundedStructuredContent} as const);
			}
			return {
				role: 'tool',
				content: [
					{
						type: 'tool-result',
						toolCallId: msg.tool_call_id || '',
						toolName: msg.name || '',
						output,
					},
				],
			};
		}

		if (msg.role === 'system') {
			return {
				role: 'system',
				content: msg.content,
			};
		}

		if (msg.role === 'user') {
			// Multimodal turn: emit the text alongside one image part per
			// attachment. Image bytes travel as a data URL, which the Anthropic,
			// Google, and OpenAI-compatible providers all accept.
			if (msg.images && msg.images.length > 0) {
				const content: UserContent = [];
				if (msg.content) {
					content.push({type: 'text', text: msg.content} as TextPart);
				}
				for (const image of msg.images) {
					content.push({
						type: 'image',
						image: `data:${image.mediaType};base64,${image.data}`,
						mediaType: image.mediaType,
					} as ImagePart);
				}
				return {
					role: 'user',
					content,
				};
			}

			return {
				role: 'user',
				content: msg.content,
			};
		}

		if (msg.role === 'assistant') {
			// Build content array
			const content: AssistantContent = [];

			// Add text content if present
			if (msg.content) {
				content.push({
					type: 'text',
					text: msg.content,
				} as TextPart);
			}

			// Add tool calls if present (for auto-executed messages)
			if (msg.tool_calls && msg.tool_calls.length > 0) {
				for (const toolCall of msg.tool_calls) {
					content.push({
						type: 'tool-call',
						toolCallId: toolCall.id,
						toolName: toolCall.function.name,
						input: toolCall.function.arguments,
					} as ToolCallPart);
				}
			}

			// If no content at all, add empty text to avoid empty message
			if (content.length === 0) {
				content.push({
					type: 'text',
					text: '',
				} as TextPart);
			}

			return {
				role: 'assistant',
				content,
			};
		}

		// Fallback - should never happen
		return {
			role: 'user',
			content: msg.content,
		};
	});
}
