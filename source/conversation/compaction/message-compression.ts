import type {CompressionMode} from '@/types/config';
import type {Message} from '@/types/core';
import type {Tokenizer} from '@/types/tokenization';
import {stripTurnContext} from '@/utils/turn-context';
import {filterModelFacing, isModelFacing} from '../message-visibility';

/**
 * Compression configuration constants
 */
export const COMPRESSION_CONSTANTS = {
	/** Default number of recent messages to keep at full detail */
	DEFAULT_KEEP_RECENT_MESSAGES: 2,
	/** Character threshold for compressing user messages */
	USER_MESSAGE_COMPRESSION_THRESHOLD: 500,
	/** Character threshold for compressing assistant messages with tool_calls */
	ASSISTANT_WITH_TOOLS_THRESHOLD: 300,
	/** Target length for aggressive text truncation */
	AGGRESSIVE_TRUNCATION_LIMIT: 100,
	/** Target length for default text truncation */
	DEFAULT_TRUNCATION_LIMIT: 200,
	/** Target length for aggressive assistant message truncation */
	AGGRESSIVE_ASSISTANT_LIMIT: 150,
	/** Target length for default assistant message truncation */
	DEFAULT_ASSISTANT_LIMIT: 300,
	/** Minimum valid auto-compact threshold percentage */
	MIN_THRESHOLD_PERCENT: 50,
	/** Maximum valid auto-compact threshold percentage */
	MAX_THRESHOLD_PERCENT: 95,
	/** Character threshold for compressing user messages in conservative mode */
	CONSERVATIVE_USER_MESSAGE_THRESHOLD: 1000,
	/** Target length for conservative mode text truncation */
	CONSERVATIVE_TRUNCATION_LIMIT: 500,
} as const;

/**
 * Clamp an auto-compact threshold percentage into the supported range.
 * Every entry point that accepts a threshold (config file, `/compact --threshold`,
 * the settings screen) must go through this so the bounds cannot drift.
 * @param value - Raw threshold percentage
 * @returns The value clamped to MIN_THRESHOLD_PERCENT..MAX_THRESHOLD_PERCENT
 */
export function clampThreshold(value: number): number {
	return Math.max(
		COMPRESSION_CONSTANTS.MIN_THRESHOLD_PERCENT,
		Math.min(COMPRESSION_CONSTANTS.MAX_THRESHOLD_PERCENT, value),
	);
}

/**
 * Whether a threshold percentage falls inside the supported range.
 * @param value - Raw threshold percentage
 * @returns True when the value needs no clamping
 */
export function isThresholdInRange(value: number): boolean {
	return value === clampThreshold(value);
}

export interface CompressionResult {
	compressedMessages: Message[];
	originalTokenCount: number;
	compressedTokenCount: number;
	reductionPercentage: number;
	preservedInfo: {
		keyDecisions: number;
		fileModifications: number;
		toolResults: number;
		recentMessages: number;
	};
}

export interface CompressionOptions {
	mode: CompressionMode;
	keepRecentMessages?: number;
}

/**
 * Compress message history while preserving essential information
 * @param messages - Original messages to compress
 * @param tokenizer - Tokenizer for counting tokens
 * @param options - Compression options
 * @returns Compression result with compressed messages and statistics
 */
export function compressMessages(
	messages: Message[],
	tokenizer: Tokenizer,
	options: CompressionOptions,
): CompressionResult {
	if (messages.length === 0) {
		return {
			compressedMessages: [],
			originalTokenCount: 0,
			compressedTokenCount: 0,
			reductionPercentage: 0,
			preservedInfo: {
				keyDecisions: 0,
				fileModifications: 0,
				toolResults: 0,
				recentMessages: 0,
			},
		};
	}

	const keepRecent =
		options.keepRecentMessages ??
		COMPRESSION_CONSTANTS.DEFAULT_KEEP_RECENT_MESSAGES;
	const originalTokenCount = countTotalTokens(messages, tokenizer);

	// Determine where the recent tail begins by walking backward so that
	// display-only chrome (e.g. trailing cancellation or error notices) doesn't
	// consume the keepRecent quota of genuine conversation turns.
	let splitIndex = messages.length;
	let modelFacingRecentCount = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === 'system') continue;
		if (isModelFacing(msg)) {
			modelFacingRecentCount++;
		}
		splitIndex = i;
		if (modelFacingRecentCount >= keepRecent) {
			break;
		}
	}

	// Separate messages into: system, compressible, and recent (keep full)
	const systemMessages: Message[] = [];
	const compressibleMessages: Message[] = [];
	const recentMessages: Message[] = [];

	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (msg.role === 'system') {
			systemMessages.push(msg);
		} else if (i >= splitIndex) {
			recentMessages.push(msg);
		} else {
			compressibleMessages.push(msg);
		}
	}

	// Compress the compressible messages
	const compressed = compressMessageSegment(compressibleMessages, options.mode);

	// Combine: system + compressed + recent
	const compressedMessages = [
		...systemMessages,
		...compressed,
		...recentMessages,
	];

	const compressedTokenCount = countTotalTokens(compressedMessages, tokenizer);
	const reductionPercentage =
		originalTokenCount > 0
			? ((originalTokenCount - compressedTokenCount) / originalTokenCount) * 100
			: 0;

	// Count preserved information
	const preservedInfo = {
		keyDecisions: countKeyDecisions(compressed),
		fileModifications: countFileModifications(compressed),
		toolResults: countToolResults(compressed),
		recentMessages: recentMessages.filter(isModelFacing).length,
	};

	return {
		compressedMessages,
		originalTokenCount,
		compressedTokenCount,
		reductionPercentage,
		preservedInfo,
	};
}

/**
 * How much each mode reduces, so a later pass can tell whether it would do
 * anything a previous one has not already done.
 */
const MODE_STRENGTH: Record<CompressionMode, number> = {
	conservative: 1,
	default: 2,
	aggressive: 3,
};

/**
 * Whether this pass would reduce `msg` beyond the pass that already compressed
 * it.
 *
 * Compression is not idempotent. A tool result it has already summarised is a
 * short body whose first line is the header the first pass wrote, so
 * `compressToolResultDefault`'s last branch — truncate to the first
 * meaningful line — replaces the summary with an echo of that header and the
 * summarised content is gone. Skipping a message already compressed at this
 * strength keeps it, and keeps it byte-identical, which is also what lets a
 * local backend reuse the prefix across compactions (#1574).
 *
 * A strictly stronger mode is still allowed through: `/compact --mode
 * aggressive` after an automatic default-mode compaction reduces a summarised
 * tool result to its outcome line, which is a real further reduction and not
 * the header echo above.
 */
function needsCompression(msg: Message, mode: CompressionMode): boolean {
	const already = msg.compacted;
	if (!already) return true;
	return MODE_STRENGTH[mode] > MODE_STRENGTH[already];
}

// Compress a segment of messages excluding system and recent
function compressMessageSegment(
	messages: Message[],
	mode: CompressionMode,
): Message[] {
	if (messages.length === 0) {
		return [];
	}

	const compressed: Message[] = [];
	let i = 0;

	while (i < messages.length) {
		const msg = messages[i];

		// Pass display-only messages through untouched so scrollback history is preserved
		if (!isModelFacing(msg)) {
			compressed.push(msg);
			i++;
			continue;
		}

		// A compaction's own summary. Truncating it to a couple of hundred
		// characters would throw away the one message carrying everything the
		// conversation it replaced contained, to save far less than that message
		// already saved. The mechanical path runs as the fallback when the LLM
		// summariser fails, so without this a failed call would destroy the
		// summaries an earlier successful one wrote.
		if (msg.compactionSummary) {
			compressed.push(msg);
			i++;
			continue;
		}

		// Already reduced to at least this strength by an earlier compaction:
		// re-running the pass would destroy the summary rather than shrink it.
		if (!needsCompression(msg, mode)) {
			compressed.push(msg);
			i++;
			continue;
		}

		// Handle tool messages
		if (msg.role === 'tool') {
			const compressedTool = compressToolResult(msg, mode);
			compressed.push(mark(msg, compressedTool, mode));
			i++;
			continue;
		}

		// Handle assistant messages with tool calls
		if (
			msg.role === 'assistant' &&
			msg.tool_calls &&
			msg.tool_calls.length > 0
		) {
			// Keep assistant message with tool calls, but compress content if verbose
			const compressedMsg = compressAssistantMessage(msg, mode);
			compressed.push(mark(msg, compressedMsg, mode));
			i++;
			continue;
		}

		// Handle user messages, summarize if verbose
		if (msg.role === 'user') {
			const compressedUser = compressUserMessage(msg, mode);
			compressed.push(mark(msg, compressedUser, mode));
			i++;
			continue;
		}

		// Handle assistant messages, summarize if verbose
		if (msg.role === 'assistant') {
			const compressedAssistant = compressAssistantMessage(msg, mode);
			compressed.push(mark(msg, compressedAssistant, mode));
			i++;
			continue;
		}

		// Unknown role keep
		compressed.push(msg);
		i++;
	}

	return compressed;
}

/**
 * Record the strength a message was reduced to, so a later pass leaves it
 * alone.
 *
 * Only when the content actually changed. A message the pass had nothing to
 * take from is returned as the very same object — callers rely on that
 * identity, and there is nothing to protect it from either: re-examining a
 * short message finds nothing again, whereas re-examining a *summary* is what
 * destroys it.
 */
function mark(
	original: Message,
	compressed: Message,
	mode: CompressionMode,
): Message {
	if (compressed.content === original.content) return original;
	return {...compressed, compacted: mode};
}

// Compress a tool result message, Keep things like facts,terminal logs, verbose JSON, etc.
function compressToolResult(msg: Message, mode: CompressionMode): Message {
	if (msg.role !== 'tool' || !msg.name) {
		return msg;
	}

	const toolName = msg.name;
	const content = msg.content || '';

	// A framed tool result is the one thing a later approval decision reads.
	// Compressing its body to a generic tool summary would delete the frame and
	// silently clear the mark, so keep the frame and drop the body instead.
	const framed = content.match(
		/^(<external_content\b[^>]*>)\n?([\s\S]*?)\n?<\/external_content>$/,
	);
	if (framed) {
		const bodyLength = framed[2]?.length ?? 0;
		return {
			...msg,
			content: `${framed[1]}\n[external content omitted during compaction: ${bodyLength} characters]\n</external_content>`,
		};
	}

	// Extract error status
	const hasError = checkForError(content);

	// Compress based on mode
	let compressedContent: string;

	if (mode === 'aggressive') {
		// Most aggressive: just outcome
		compressedContent = hasError
			? compressToolError(toolName, content)
			: `Tool: ${toolName}\nResult: success`;
	} else if (mode === 'conservative') {
		// Conservative: keep more detail
		compressedContent = compressToolResultConservative(toolName, content);
	} else {
		// Default: balanced
		compressedContent = compressToolResultDefault(toolName, content);
	}

	return {
		...msg,
		content: compressedContent,
	};
}

// Compress tool result in default mode
function compressToolResultDefault(toolName: string, content: string): string {
	const error = extractErrorInfo(content);
	if (error) {
		return `Tool: ${toolName}\nError: ${error.type}\n${error.details}\nResolved: ${error.resolved ? 'yes' : 'no'}`;
	}

	// Check for success indicators
	if (isSuccess(content)) {
		return `Tool: ${toolName}\nResult: success`;
	}

	// A body that mentions both success and failure is ambiguous: a one-line
	// summary could misrepresent the outcome, and the leading lines alone may
	// not contain the failure (e.g. it is reported at the end of a build log).
	// Keep the first line plus a line that reports the failure so the summary
	// can neither claim success nor drop the failure.
	if (mentionsSuccessAndFailure(content)) {
		return compressMixedToolResult(toolName, content);
	}

	// Extract key information like first line, key metrics, etc.
	const lines = content.split('\n');
	const firstLine = lines[0] || '';
	const keyInfo = extractKeyInfo(content);

	if (keyInfo) {
		return `Tool: ${toolName}\nResult: ${keyInfo}`;
	}

	// Fallback: truncate to first meaningful line
	return `Tool: ${toolName}\nResult: ${firstLine.substring(0, 100)}`;
}

// Summarise a tool result that mentions both success and failure. The first
// line and the first failure line always survive, so a failure reported past
// the leading lines cannot be truncated away while the success line stays.
// Each kept line is capped so a single-line body (e.g. verbose JSON) still
// shrinks like it does in every other compression path.
function compressMixedToolResult(toolName: string, content: string): string {
	const lines = content.split('\n').filter(line => line.trim());
	const kept: string[] = [];
	if (lines.length > 0) {
		kept.push(truncateLine(lines[0]));
	}

	const failureLine = lines.slice(1).find(line => checkForError(line));
	if (failureLine !== undefined && failureLine !== lines[0]) {
		kept.push(truncateLine(failureLine));
	}

	return `Tool: ${toolName}\nResult: ${kept.join('\n')}`;
}

// Cap a single line at the default truncation limit, keeping the ellipsis
// inside that budget.
function truncateLine(
	line: string,
	limit: number = COMPRESSION_CONSTANTS.DEFAULT_TRUNCATION_LIMIT,
): string {
	if (line.length <= limit) {
		return line;
	}
	return `${line.slice(0, limit - 3)}...`;
}

// Compress tool result in conservative mode
function compressToolResultConservative(
	toolName: string,
	content: string,
): string {
	const error = extractErrorInfo(content);
	if (error) {
		return `Tool: ${toolName}\nError: ${error.type}\n${error.details}\nResolved: ${error.resolved ? 'yes' : 'no'}`;
	}

	// Keep first few lines and summary
	const lines = content.split('\n').filter(line => line.trim());
	const importantLines = lines.slice(0, 3);
	const summary = importantLines.join('\n');

	return `Tool: ${toolName}\nResult: ${summary}${lines.length > 3 ? '...' : ''}`;
}

// Compress tool error
function compressToolError(toolName: string, content: string): string {
	const error = extractErrorInfo(content);
	if (error) {
		return `Tool: ${toolName}\nError: ${error.type}\n${error.details}\nResolved: ${error.resolved ? 'yes' : 'no'}`;
	}

	return `Tool: ${toolName}\nError: (error occurred)`;
}

// Extract error information from tool result
function extractErrorInfo(content: string): {
	type: string;
	details: string;
	resolved: boolean;
} | null {
	// Look for common error patterns
	const errorPatterns = [/Error:\s*(\w+)/i, /(\w+Error):/i, /(\w+Exception):/i];

	for (const pattern of errorPatterns) {
		const match = content.match(pattern);
		if (match) {
			const errorType = match[1];
			// Try to extract file and line if present
			const fileMatch = content.match(/File:\s*([^\n]+)/i);
			const lineMatch = content.match(/Line:\s*(\d+)/i);

			let details = errorType;
			if (fileMatch) {
				details += ` in ${fileMatch[1]}`;
				if (lineMatch) {
					details += `:${lineMatch[1]}`;
				}
			}

			// Check if resolved after the error occurred
			const resolutionContext = content.slice(
				content.indexOf(match[0]) + match[0].length,
			);
			const resolved =
				/fixed|resolved|success|working/i.test(resolutionContext) &&
				!/failed|error|broken/i.test(resolutionContext);

			return {
				type: errorType,
				details,
				resolved,
			};
		}
	}

	return null;
}

// Check if content indicates success.
// Every pattern is anchored to the whole (trimmed) body so that a mention of
// success buried inside a larger log — e.g. "Build completed successfully" on
// one line and "failures: 3" on another — is never mistaken for an overall
// success (#1633).
function isSuccess(content: string): boolean {
	const trimmed = content.trim();
	const successPatterns = [
		/^success$/i,
		/^ok$/i,
		/^done$/i,
		/^completed successfully\.?$/i,
		/^no errors\.?$/i,
	];
	return successPatterns.some(pattern => pattern.test(trimmed));
}

// Whether the body refers to both a successful and a failed outcome, which
// makes any single-line summary of the result unsafe
function mentionsSuccessAndFailure(content: string): boolean {
	const successMention = /success|completed successfully|no errors/i;
	return successMention.test(content) && checkForError(content);
}

// Check for error in content. Negated outcome phrasing ("no errors",
// "0 failures", "zero exceptions") describes a passing run, so remove it
// before sniffing for failure words.
function checkForError(content: string): boolean {
	const withoutNegatedOutcomes = content.replace(
		/\b(?:no|0|zero)\s+(?:errors?|failures?|exceptions?)\b/gi,
		'',
	);
	return /error|exception|failed|failure/i.test(withoutNegatedOutcomes);
}

// Extract key information from tool result
function extractKeyInfo(content: string): string | null {
	// Look for key metrics or summary lines
	const lines = content.split('\n').filter(line => line.trim());
	if (lines.length === 0) {
		return null;
	}

	// Prefer short, informative lines
	for (const line of lines.slice(0, 5)) {
		if (line.length < 100 && !line.includes('...') && !line.includes('node:')) {
			return line;
		}
	}

	return null;
}

// Compress user message
function compressUserMessage(msg: Message, mode: CompressionMode): Message {
	if (msg.role !== 'user') {
		return msg;
	}

	// The per-turn context block (#1574) comes off before anything measures or
	// truncates this message. Two reasons: it is stale by the time a turn is
	// old enough to compact — the skills and memories were selected for that
	// request — so summarising it wastes the budget on context the model has
	// already acted upon; and `summarizeText` cuts at a character count, which
	// for any turn carrying recalled memories (budgeted ~240 tokens, well over
	// the 500-char threshold) lands inside the block and leaves an opening tag
	// with no close. That is the one shape a later strip cannot fully reason
	// about, so it is avoided here rather than only tolerated downstream.
	//
	// Compaction is also the point where re-sending these blocks stops being
	// free: it rewrites this stretch of history, so the prefix breaks here
	// anyway and reclaiming the tokens costs nothing extra.
	const content = stripTurnContext(msg.content || '');
	// Returned in place of `msg` on the paths that compress nothing, so a
	// message under the threshold still gives its block back. Identity is kept
	// when there was no block, leaving untouched histories untouched.
	const stripped: Message = content === msg.content ? msg : {...msg, content};

	// Conservative mode: only compress very long messages (>1000 chars)
	if (mode === 'conservative') {
		if (
			content.length > COMPRESSION_CONSTANTS.CONSERVATIVE_USER_MESSAGE_THRESHOLD
		) {
			const summary = summarizeText(
				content,
				COMPRESSION_CONSTANTS.CONSERVATIVE_TRUNCATION_LIMIT,
			);
			return {
				...msg,
				content: summary,
			};
		}
		return stripped;
	}

	// Default/Aggressive: summarize if very long
	if (
		content.length > COMPRESSION_CONSTANTS.USER_MESSAGE_COMPRESSION_THRESHOLD
	) {
		const summary = summarizeText(
			content,
			mode === 'aggressive'
				? COMPRESSION_CONSTANTS.AGGRESSIVE_TRUNCATION_LIMIT
				: COMPRESSION_CONSTANTS.DEFAULT_TRUNCATION_LIMIT,
		);
		return {
			...msg,
			content: summary,
		};
	}

	return stripped;
}

// Compress assistant message
function compressAssistantMessage(
	msg: Message,
	mode: CompressionMode,
): Message {
	if (msg.role !== 'assistant') {
		return msg;
	}

	const content = msg.content || '';

	// Keep tool calls as is
	if (msg.tool_calls && msg.tool_calls.length > 0) {
		// Compress content if verbose, but keep tool calls
		if (
			content.length > COMPRESSION_CONSTANTS.ASSISTANT_WITH_TOOLS_THRESHOLD &&
			mode !== 'conservative'
		) {
			return {
				...msg,
				content: summarizeText(
					content,
					mode === 'aggressive'
						? COMPRESSION_CONSTANTS.AGGRESSIVE_TRUNCATION_LIMIT
						: COMPRESSION_CONSTANTS.DEFAULT_TRUNCATION_LIMIT,
				),
			};
		}
		return msg;
	}

	// Conservative mode: keep as is
	if (mode === 'conservative') {
		return msg;
	}

	// Default/Aggressive: summarize if very long
	if (
		content.length > COMPRESSION_CONSTANTS.USER_MESSAGE_COMPRESSION_THRESHOLD
	) {
		const summary = summarizeText(
			content,
			mode === 'aggressive'
				? COMPRESSION_CONSTANTS.AGGRESSIVE_ASSISTANT_LIMIT
				: COMPRESSION_CONSTANTS.DEFAULT_ASSISTANT_LIMIT,
		);
		return {
			...msg,
			content: summary,
		};
	}

	return msg;
}

// Summarize text to target length
function summarizeText(text: string, targetLength: number): string {
	if (text.length <= targetLength) {
		return text;
	}

	// Try to keep first sentence/paragraph
	const sentences = text.split(/[.!?]\s+/);
	let summary = '';

	for (const sentence of sentences) {
		if ((summary + sentence).length <= targetLength - 3) {
			summary += sentence + '. ';
		} else {
			break;
		}
	}

	if (summary) {
		return summary.trim() + '...';
	}

	// Fallback
	return text.substring(0, targetLength - 3) + '...';
}

// Count total tokens in messages
function countTotalTokens(messages: Message[], tokenizer: Tokenizer): number {
	let total = 0;
	for (const msg of filterModelFacing(messages)) {
		total += tokenizer.countTokens(msg);
	}
	return total;
}

// Count key decisions in compressed messages
function countKeyDecisions(messages: Message[]): number {
	// Look for messages with decision indicators
	let count = 0;
	for (const msg of messages) {
		if (msg.role === 'user' || msg.role === 'assistant') {
			const content = (msg.content || '').toLowerCase();
			if (
				/decided|decision|chose|chosen|will use|using|selected|choose/i.test(
					content,
				)
			) {
				count++;
			}
		}
	}
	return count;
}

// Count file modifications
function countFileModifications(messages: Message[]): number {
	let count = 0;
	for (const msg of messages) {
		if (msg.role === 'tool' && msg.name) {
			const toolName = msg.name.toLowerCase();
			if (
				toolName.includes('write') ||
				toolName.includes('edit') ||
				toolName.includes('create') ||
				toolName.includes('modify')
			) {
				count++;
			}
		}
	}
	return count;
}

// Count tool results
function countToolResults(messages: Message[]): number {
	return messages.filter(msg => msg.role === 'tool').length;
}
